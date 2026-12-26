import { BadRequestException, Injectable } from '@nestjs/common';
import { ProjectStatus } from '@prisma/client';
import { AccessPolicyService } from '../access/access-policy.service';
import { CacheService } from '../cache/cache.service';
import { isCachedProjects } from '../cache/cache.validators';
import { toDocumentResponse } from '../documents/document-response.mapper';
import { documentResponseSelect } from '../documents/document-response.select';
import { PrismaService } from '../prisma/prisma.service';
import { CreateProjectDto } from './dto/create-project.dto';
import { UpdateProjectDto } from './dto/update-project.dto';

@Injectable()
export class ProjectsService {
	constructor(
		private readonly prisma: PrismaService,
		private readonly accessPolicy: AccessPolicyService,
		private readonly cache: CacheService,
	) {}

	list(userId: string) {
		return this.prisma.project.findMany({
			where: { workspace: { members: { some: { userId } } } },
			include: {
				_count: { select: { documents: true } },
				createdBy: { select: { name: true } },
			},
			orderBy: { updatedAt: 'desc' },
		});
	}

	async listByWorkspace(userId: string, workspaceId: string) {
		await this.accessPolicy.requireWorkspace(userId, workspaceId, 'view', 'project');
		const load = async () => {
			const projects = await this.prisma.project.findMany({
				where: { workspaceId },
				include: {
					_count: { select: { documents: true } },
					createdBy: { select: { name: true } },
				},
				orderBy: { updatedAt: 'desc' },
			});
			return projects.map((project) => ({
				...project,
				createdAt: project.createdAt.toISOString(),
				updatedAt: project.updatedAt.toISOString(),
			}));
		};
		const version = await this.cache.getWorkspaceVersion(workspaceId);
		if (version === null) return load();
		const key = this.cache.projectsKey(workspaceId, version);
		return this.cache.remember(key, this.cache.projectsTtlSeconds, load, (value) =>
			isCachedProjects(value, workspaceId),
		);
	}

	async get(userId: string, projectId: string) {
		const project = await this.accessPolicy.requireProject(userId, projectId, 'view');
		const result = await this.prisma.project.findUnique({
			where: { id: project.id },
			include: {
				documents: {
					select: {
						...documentResponseSelect,
						author: { select: { name: true } },
					},
					orderBy: { updatedAt: 'desc' },
				},
			},
		});
		if (!result) return null;
		return {
			id: result.id,
			workspaceId: result.workspaceId,
			name: result.name,
			description: result.description,
			status: result.status,
			createdById: result.createdById,
			createdAt: result.createdAt,
			updatedAt: result.updatedAt,
			documents: result.documents.map((document) => ({
				...toDocumentResponse(document),
				author: document.author,
			})),
		};
	}

	async create(userId: string, workspaceId: string, dto: CreateProjectDto) {
		await this.accessPolicy.requireWorkspace(userId, workspaceId, 'create', 'project');
		const project = await this.prisma.project.create({
			data: {
				name: dto.name,
				description: dto.description,
				workspaceId,
				createdById: userId,
			},
		});
		await this.cache.invalidateWorkspace(workspaceId);
		return project;
	}

	async update(userId: string, projectId: string, dto: UpdateProjectDto) {
		const context = await this.accessPolicy.requireProject(userId, projectId, 'update');

		if (dto.name === undefined && dto.description === undefined) {
			throw new BadRequestException('At least one field is required');
		}

		const project = await this.prisma.project.update({
			where: { id: projectId },
			data: {
				name: dto.name,
				description: dto.description,
			},
		});
		await this.cache.invalidateWorkspace(context.workspaceId);
		return project;
	}

	async archive(userId: string, projectId: string) {
		const context = await this.accessPolicy.requireProject(userId, projectId, 'archive');
		const project = await this.prisma.project.update({
			where: { id: projectId },
			data: { status: ProjectStatus.ARCHIVED },
		});
		await this.cache.invalidateWorkspace(context.workspaceId);
		return project;
	}

	async remove(userId: string, projectId: string) {
		const context = await this.accessPolicy.requireProject(userId, projectId, 'delete');
		const project = await this.prisma.project.delete({
			where: { id: projectId },
		});
		await this.cache.invalidateWorkspace(context.workspaceId);
		return project;
	}
}
