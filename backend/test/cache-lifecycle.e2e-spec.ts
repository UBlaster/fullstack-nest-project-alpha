import Redis from 'ioredis';
import { CacheService } from '../src/cache/cache.service';

const config = { enabled: true, projectsTtlSeconds: 60, searchTtlSeconds: 30, lockTtlMs: 5000 };

describe('Redis connection lifecycle', () => {
	function setup() {
		const redis = new Redis({ lazyConnect: true });
		redis.status = 'ready';
		const quit = jest.spyOn(redis, 'quit').mockResolvedValue('OK');
		const disconnect = jest.spyOn(redis, 'disconnect').mockImplementation(() => {});
		const cache = new CacheService(redis, config);
		return { redis, quit, disconnect, cache };
	}

	beforeEach(() => {
		jest.useFakeTimers({ doNotFake: ['nextTick'] });
	});

	afterEach(() => {
		jest.useRealTimers();
		jest.restoreAllMocks();
	});

	it('waits for end after the QUIT reply and releases the timer and listeners', async () => {
		const { cache, redis, disconnect } = setup();
		const closed = jest.fn();
		const shutdown = cache.onModuleDestroy().then(closed);
		await jest.advanceTimersByTimeAsync(100);
		expect(closed).not.toHaveBeenCalled();
		redis.emit('end');
		await shutdown;
		expect(closed).toHaveBeenCalledTimes(1);
		expect(disconnect).not.toHaveBeenCalled();
		expect(redis.listenerCount('error')).toBe(0);
		expect(redis.listenerCount('end')).toBe(0);
		expect(jest.getTimerCount()).toBe(0);
	});

	it('captures an end emitted inside quit', async () => {
		const { cache, redis, quit, disconnect } = setup();
		quit.mockImplementationOnce(async () => {
			redis.emit('end');
			return 'OK' as const;
		});
		await cache.onModuleDestroy();
		expect(disconnect).not.toHaveBeenCalled();
		expect(jest.getTimerCount()).toBe(0);
	});

	it.each(['hung QUIT', 'late reply without end'])('uses one deadline for %s', async (scenario) => {
		const { cache, redis, quit, disconnect } = setup();
		quit.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					if (scenario === 'late reply without end') setTimeout(() => resolve('OK'), 450);
				}),
		);

		const shutdown = cache.onModuleDestroy();
		await jest.advanceTimersByTimeAsync(499);
		expect(disconnect).not.toHaveBeenCalled();
		await jest.advanceTimersByTimeAsync(1);
		await shutdown;
		expect(disconnect).toHaveBeenCalledTimes(1);
		expect(redis.listenerCount('end')).toBe(0);
		expect(redis.listenerCount('error')).toBe(0);
		expect(jest.getTimerCount()).toBe(0);
	});

	it('waits out a previous socket timeout before opening another connection', async () => {
		const { redis, cache } = setup();
		redis.options.socketTimeout = 1000;
		const connect = jest.spyOn(redis, 'connect').mockResolvedValue(undefined);
		jest.spyOn(redis, 'get').mockResolvedValue('2');
		redis.status = 'end';
		redis.emit('end');
		await jest.advanceTimersByTimeAsync(999);
		expect(await cache.getWorkspaceVersion('workspace')).toBeNull();
		expect(connect).not.toHaveBeenCalled();
		await jest.advanceTimersByTimeAsync(1);
		expect(await cache.getWorkspaceVersion('workspace')).toBe('2');
		expect(connect).toHaveBeenCalledTimes(1);
		await cache.onModuleDestroy();
		expect(redis.listenerCount('end')).toBe(0);
	});

	it('disconnects a non-ready client without issuing QUIT or reconnecting', async () => {
		const { cache, redis, quit, disconnect } = setup();
		redis.status = 'connecting';
		await cache.onModuleDestroy();
		expect(quit).not.toHaveBeenCalled();
		expect(disconnect).toHaveBeenCalledTimes(1);
		const connect = jest.spyOn(redis, 'connect');
		expect(await cache.getWorkspaceVersion('workspace')).toBeNull();
		expect(connect).not.toHaveBeenCalled();
	});
});
