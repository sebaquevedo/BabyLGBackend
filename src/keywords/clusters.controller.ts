import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';
import { WebsiteGuard } from '../common/guards/website.guard.js';
import { CurrentWebsite } from '../common/decorators/current-user.decorator.js';
import type { Website } from '../prisma/generated/client.js';
import { ClustersService } from './clusters.service.js';

/** Read-only endpoint of the keywords slice: the plan screen lists clusters with their size. */
@ApiTags('keywords')
@ApiBearerAuth()
@Controller('websites')
export class ClustersController {
  constructor(private readonly clusters: ClustersService) {}

  @Get(':websiteId/clusters')
  @UseGuards(JwtAuthGuard, WebsiteGuard)
  @ApiOperation({ summary: 'Clusters of one site with their keyword count, ordered by name' })
  list(@CurrentWebsite() website: Website) {
    return this.clusters.list(website.id);
  }
}
