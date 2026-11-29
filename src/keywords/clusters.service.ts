import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';

export interface ClusterDto {
  id: string;
  name: string;
  color: string | null;
  keywordCount: number;
}

/**
 * Read-only in this slice: clusters are produced by the research job later, so the plan screen
 * only needs them listed with their size.
 */
@Injectable()
export class ClustersService {
  constructor(private readonly prisma: PrismaService) {}

  async list(websiteId: string): Promise<{ data: ClusterDto[] }> {
    const clusters = await this.prisma.cluster.findMany({
      where: { websiteId },
      orderBy: { name: 'asc' },
      // Counted in the database, not by loading the keywords: the list is one query.
      include: { _count: { select: { keywords: true } } },
    });

    return {
      data: clusters.map((cluster) => ({
        id: cluster.id,
        name: cluster.name,
        color: cluster.color,
        keywordCount: cluster._count.keywords,
      })),
    };
  }
}
