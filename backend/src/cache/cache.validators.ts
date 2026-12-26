import { DocumentStatus, ProjectStatus } from '@prisma/client';

export interface CachedProject {
	id: string;
	workspaceId: string;
	name: string;
	description: string | null;
	status: ProjectStatus;
	createdById: string;
	createdAt: string;
	updatedAt: string;
	createdBy: { name: string };
	_count: { documents: number };
}

export interface CachedDocument {
	id: string;
	projectId: string;
	title: string;
	status: DocumentStatus;
	updatedAt: string;
	author: { name: string };
	score: number;
}

// Only JSON objects with the expected number of fields may cross the HTTP boundary.
function isRecord(value: unknown, size: number): value is Record<string, unknown> {
	return (
		typeof value === 'object' &&
		value !== null &&
		!Array.isArray(value) &&
		Object.keys(value).length === size
	);
}

function isId(value: unknown) {
	return typeof value === 'string' && value.length > 0;
}

function isTimestamp(value: unknown) {
	if (typeof value !== 'string') return false;
	const date = new Date(value);
	return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function isNameOnly(value: unknown) {
	return isRecord(value, 1) && typeof value.name === 'string';
}

export function isCachedProjects(value: unknown, workspaceId: string): value is CachedProject[] {
	return (
		Array.isArray(value) &&
		value.every(
			(item: unknown) =>
				isRecord(item, 10) &&
				isId(item.id) &&
				item.workspaceId === workspaceId &&
				typeof item.name === 'string' &&
				(item.description === null || typeof item.description === 'string') &&
				(item.status === ProjectStatus.ACTIVE || item.status === ProjectStatus.ARCHIVED) &&
				isId(item.createdById) &&
				isTimestamp(item.createdAt) &&
				isTimestamp(item.updatedAt) &&
				isNameOnly(item.createdBy) &&
				isRecord(item._count, 1) &&
				typeof item._count.documents === 'number' &&
				Number.isSafeInteger(item._count.documents) &&
				item._count.documents >= 0,
		)
	);
}

export function isCachedSearch(value: unknown, limit: number): value is CachedDocument[] {
	return (
		Array.isArray(value) &&
		value.length <= limit &&
		value.every(
			(item: unknown) =>
				isRecord(item, 7) &&
				isId(item.id) &&
				isId(item.projectId) &&
				typeof item.title === 'string' &&
				(item.status === DocumentStatus.DRAFT ||
					item.status === DocumentStatus.ACTIVE ||
					item.status === DocumentStatus.ARCHIVED) &&
				isTimestamp(item.updatedAt) &&
				isNameOnly(item.author) &&
				typeof item.score === 'number' &&
				item.score >= 0 &&
				item.score <= 1,
		)
	);
}
