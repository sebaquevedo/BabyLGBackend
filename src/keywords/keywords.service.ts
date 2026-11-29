import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Keyword, Prisma } from '../prisma/generated/client.js';
import { KeywordSource } from '../prisma/generated/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CreateKeywordDto, KeywordQueryDto } from './keywords.dto.js';

/**
 * Keywords of one website. Ownership is `WebsiteGuard`'s job at the edge; the only cross-site
 * hazard left inside the data layer is the keyword id, which every write narrows by
 * `websiteId` so an id of another site answers 404 exactly like an unknown one.
 */
@Injectable()
export class KeywordsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(websiteId: string, query: KeywordQueryDto): Promise<{ data: Keyword[] }> {
    const where: Prisma.KeywordWhereInput = {
      websiteId,
      ...(query.clusterId ? { clusterId: query.clusterId } : {}),
      ...(query.source ? { source: query.source } : {}),
      ...(query.minVolume !== undefined ? { volume: { gte: query.minVolume } } : {}),
      ...(query.maxDifficulty !== undefined ? { difficulty: { lte: query.maxDifficulty } } : {}),
      // `mode: 'insensitive'` is what makes `q` case-insensitive in Postgres.
      ...(query.q ? { term: { contains: query.q, mode: 'insensitive' as const } } : {}),
    };

    const data = await this.prisma.keyword.findMany({
      where,
      // Newest first; `id` only breaks ties, because a bulk insert shares one `now()`.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return { data };
  }

  /**
   * Single and bulk are one code path: the pipe normalises both to an array, and the whole
   * batch runs in one transaction so a duplicate term rejects everything instead of leaving a
   * half-inserted batch behind.
   */
  async create(websiteId: string, dtos: CreateKeywordDto[]): Promise<{ data: Keyword[] }> {
    await this.assertClusters(websiteId, dtos);

    try {
      const data = await this.prisma.$transaction(async (tx) => {
        const created: Keyword[] = [];
        for (const dto of dtos) {
          created.push(
            await tx.keyword.create({
              data: {
                websiteId,
                term: dto.term,
                // Prisma's schema default is RESEARCH (the research job's rows); manual
                // intake defaults to MANUAL unless the caller says otherwise.
                source: dto.source ?? KeywordSource.MANUAL,
                ...(dto.clusterId ? { clusterId: dto.clusterId } : {}),
                ...(dto.volume !== undefined ? { volume: dto.volume } : {}),
                ...(dto.difficulty !== undefined ? { difficulty: dto.difficulty } : {}),
                ...(dto.intent ? { intent: dto.intent } : {}),
              },
            }),
          );
        }
        return created;
      });
      return { data };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'keyword_duplicate',
          message: 'A keyword with that term already exists for this website.',
        });
      }
      throw error;
    }
  }

  async remove(websiteId: string, keywordId: string): Promise<void> {
    // `deleteMany` with both keys, not `delete` by id: a keyword of another site matches no
    // row and answers the same 404 as an id that never existed.
    const { count } = await this.prisma.keyword.deleteMany({ where: { id: keywordId, websiteId } });
    if (count === 0) {
      throw new NotFoundException({
        code: 'keyword_not_found',
        message: 'The keyword was not found.',
      });
    }
  }

  /**
   * Rejecting an unknown cluster before the write keeps the failure a 400 with a code instead
   * of a foreign-key error, and keeps a bulk batch all-or-nothing even for that case.
   */
  private async assertClusters(websiteId: string, dtos: CreateKeywordDto[]): Promise<void> {
    const clusterIds = [...new Set(dtos.map((dto) => dto.clusterId))].filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
    if (clusterIds.length === 0) return;

    const found = await this.prisma.cluster.count({ where: { websiteId, id: { in: clusterIds } } });
    if (found !== clusterIds.length) {
      throw new BadRequestException({
        code: 'cluster_not_found',
        message: 'One of those clusters does not belong to this website.',
      });
    }
  }
}

/** Same rule as `WebsitesService`; that helper is module-private, so it is restated here. */
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'P2002';
}
