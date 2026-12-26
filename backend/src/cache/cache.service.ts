import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { SpanKind } from '@opentelemetry/api';
import { meter, secondsHistogram, withSpan } from '../observability/telemetry';
import { CACHE_CONFIG, CacheConfig, REDIS_CLIENT, SearchCacheParams } from './cache.tokens';

const releaseLockScript = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0`;

type CacheRead<T> = { available: boolean; hit: false } | { available: true; hit: true; value: T };

type CacheValidator<T> = (value: unknown) => value is T;

const connectionCooldownMs = 1000;
const shutdownTimeoutMs = 500;
const redisDuration = meter.createHistogram('redis.duration', secondsHistogram);
const redisErrors = meter.createCounter('redis.errors');
const cacheLookups = meter.createCounter('cache.lookups');

function keyNamespace(key: string) {
	if (key.endsWith(':projects')) return 'projects';
	if (key.includes(':search:')) return 'search';
	return 'metadata';
}

export function ttlWithJitter(baseTtlSeconds: number, random: () => number = Math.random) {
	const base = Math.max(1, Math.trunc(baseTtlSeconds));
	const maximumJitter = Math.floor(base * 0.1);
	const offset = Math.floor(random() * (maximumJitter * 2 + 1)) - maximumJitter;
	return Math.max(1, base + offset);
}

@Injectable()
export class CacheService implements OnModuleDestroy {
	private readonly logger = new Logger(CacheService.name);
	private connectionPromise: Promise<boolean> | null = null;
	private unavailableUntil = 0;
	private stopping = false;
	private readonly lastFailureLogAt = new Map<string, number>();

	constructor(
		@Inject(REDIS_CLIENT) private readonly redis: Redis | null,
		@Inject(CACHE_CONFIG) private readonly config: CacheConfig,
	) {
		this.redis?.on('error', this.handleClientError);
		this.redis?.on('end', this.handleClientEnd);
	}

	get projectsTtlSeconds() {
		return this.config.projectsTtlSeconds;
	}

	get searchTtlSeconds() {
		return this.config.searchTtlSeconds;
	}

	workspaceVersionKey(workspaceId: string) {
		return `wsdocs:v1:workspace:${workspaceId}:version`;
	}

	projectsKey(workspaceId: string, version: string) {
		return `wsdocs:v1:workspace:${workspaceId}:v${version}:projects`;
	}

	searchKey(workspaceId: string, version: string, params: SearchCacheParams) {
		const canonicalParams = JSON.stringify({
			q: params.q.trim(),
			limit: params.limit,
			offset: params.offset,
		});
		const hash = createHash('sha256').update(canonicalParams).digest('hex');
		return `wsdocs:v1:workspace:${workspaceId}:v${version}:search:${hash}`;
	}

	async getWorkspaceVersion(workspaceId: string) {
		if (!this.config.enabled || !this.redis) return null;
		if (!(await this.ensureConnected())) return null;
		try {
			return (
				(await this.command('get', 'version', (redis) =>
					redis.get(this.workspaceVersionKey(workspaceId)),
				)) ?? '0'
			);
		} catch (error) {
			this.logFailure('version read', error);
			return null;
		}
	}

	async invalidateWorkspace(workspaceId: string) {
		if (!this.config.enabled || !this.redis) return;
		if (!(await this.ensureConnected())) return;
		try {
			await this.command('incr', 'version', (redis) =>
				redis.incr(this.workspaceVersionKey(workspaceId)),
			);
		} catch (error) {
			this.logFailure('workspace invalidation', error);
		}
	}

	async remember<T>(
		key: string,
		ttlSeconds: number,
		load: () => Promise<T>,
		isValid: CacheValidator<T>,
	): Promise<T> {
		if (!this.config.enabled || !this.redis) return load();

		const firstRead = await this.read(key, isValid);
		const result = !firstRead.available ? 'unavailable' : firstRead.hit ? 'hit' : 'miss';
		cacheLookups.add(1, { namespace: keyNamespace(key), result });
		if (firstRead.hit) return firstRead.value;
		if (!firstRead.available) return load();

		const lockKey = `${key}:lock`;
		const token = randomUUID();
		let acquired: string | null;
		try {
			acquired = await this.command('set', 'lock', (redis) =>
				redis.set(lockKey, token, 'PX', this.config.lockTtlMs, 'NX'),
			);
		} catch (error) {
			this.logFailure('lock acquisition', error);
			return load();
		}

		if (acquired === 'OK') {
			try {
				const secondRead = await this.read(key, isValid);
				if (secondRead.hit) return secondRead.value;

				const value = await load();
				await this.write(key, value, ttlSeconds);
				return value;
			} finally {
				await this.releaseLock(lockKey, token);
			}
		}

		for (let attempt = 0; attempt < 3; attempt += 1) {
			await delay(75 * (attempt + 1));
			const retry = await this.read(key, isValid);
			if (retry.hit) return retry.value;
			if (!retry.available) return load();
		}

		return load();
	}

	async onModuleDestroy() {
		this.stopping = true;
		const redis = this.redis;
		if (!redis) return;

		try {
			if (redis.status === 'end') return;
			if (redis.status === 'ready') {
				await this.quitWithTimeout(redis);
			} else {
				redis.disconnect();
			}
		} finally {
			redis.off('error', this.handleClientError);
			redis.off('end', this.handleClientEnd);
		}
	}

	private async read<T>(key: string, isValid: CacheValidator<T>): Promise<CacheRead<T>> {
		if (!(await this.ensureConnected())) return { available: false, hit: false };

		let raw: string | null | undefined;
		try {
			raw = await this.command('get', keyNamespace(key), (redis) => redis.get(key));
		} catch (error) {
			this.logFailure('GET', error);
			return { available: false, hit: false };
		}

		if (raw === null || raw === undefined) return { available: true, hit: false };

		try {
			const value: unknown = JSON.parse(raw);
			if (isValid(value)) return { available: true, hit: true, value };
		} catch (error) {
			this.logFailure('JSON parse', error);
		}

		await this.deleteCorruptedKey(key);
		return { available: true, hit: false };
	}

	private async write<T>(key: string, value: T, ttlSeconds: number) {
		if (!(await this.ensureConnected())) return;
		const ttl = ttlWithJitter(ttlSeconds);
		try {
			await this.command('set', keyNamespace(key), (redis) =>
				redis.set(key, JSON.stringify(value), 'EX', ttl),
			);
		} catch (error) {
			this.logFailure('write', error);
		}
	}

	private async releaseLock(lockKey: string, token: string) {
		if (this.redis?.status !== 'ready') return;
		try {
			await this.command('eval', 'lock', (redis) =>
				redis.eval(releaseLockScript, 1, lockKey, token),
			);
		} catch (error) {
			this.logFailure('lock release', error);
		}
	}

	private command<T>(
		operation: 'get' | 'incr' | 'set' | 'eval' | 'del' | 'connect',
		namespace: 'version' | 'lock' | 'projects' | 'search' | 'metadata' | 'connection',
		run: (client: Redis) => Promise<T>,
	): Promise<T> {
		const labels = { operation, namespace };
		return withSpan(
			`redis.${operation}`,
			async () => {
				const start = performance.now();
				try {
					if (!this.redis) throw new Error('Redis unavailable');
					return await run(this.redis);
				} catch (error) {
					redisErrors.add(1, labels);
					throw error;
				} finally {
					redisDuration.record((performance.now() - start) / 1000, labels);
				}
			},
			{ kind: SpanKind.CLIENT, attributes: labels },
		);
	}

	private logFailure(operation: string, _error: unknown) {
		const now = Date.now();
		const lastLoggedAt = this.lastFailureLogAt.get(operation) ?? 0;
		if (now - lastLoggedAt < connectionCooldownMs) return;
		this.lastFailureLogAt.set(operation, now);

		this.logger.warn(`Cache ${operation} failed`);
	}

	private readonly handleClientEnd = () => {
		// A socket timeout from an interrupted command must expire before we reconnect.
		const socketTimeout = this.redis?.options.socketTimeout ?? 0;
		this.unavailableUntil = Date.now() + Math.max(connectionCooldownMs, socketTimeout);
	};

	private readonly handleClientError = (error: unknown) => {
		this.logFailure('client connection', error);
	};

	private async deleteCorruptedKey(key: string) {
		try {
			await this.command('del', keyNamespace(key), (redis) => redis.del(key));
		} catch (error) {
			this.logFailure('corrupted key cleanup', error);
		}
	}

	private async quitWithTimeout(redis: Redis) {
		// QUIT can resolve before the socket closes. Subscribe before sending it.
		let onEnd!: () => void;
		const ended = new Promise<void>((resolve) => {
			onEnd = resolve;
			redis.once('end', onEnd);
		});
		let timer: NodeJS.Timeout | undefined;
		const deadline = new Promise<'timeout'>((resolve) => {
			timer = setTimeout(() => resolve('timeout'), shutdownTimeoutMs);
		});

		try {
			try {
				const result = await Promise.race([Promise.all([redis.quit(), ended]), deadline]);
				if (result !== 'timeout') return;
				this.logFailure('graceful shutdown', new Error('Redis shutdown timed out'));
			} catch (error) {
				this.logFailure('graceful shutdown', error);
			}

			redis.disconnect();
			// A failed QUIT can leave time to observe the forced close, too.
			await Promise.race([ended, deadline]);
		} finally {
			clearTimeout(timer);
			redis.off('end', onEnd);
		}
	}

	private async ensureConnected() {
		if (this.stopping || !this.redis) return false;
		if (this.redis.status === 'ready') return true;
		if (Date.now() < this.unavailableUntil) return false;
		if (this.connectionPromise) return this.connectionPromise;

		this.connectionPromise = this.command('connect', 'connection', (redis) => redis.connect())
			.then(() => true)
			.catch((error: unknown) => {
				this.unavailableUntil = Date.now() + connectionCooldownMs;
				this.redis?.disconnect();
				this.logFailure('connection', error);
				return false;
			})
			.finally(() => {
				this.connectionPromise = null;
			});
		return this.connectionPromise;
	}
}
