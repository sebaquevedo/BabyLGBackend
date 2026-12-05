import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';
import { WebsiteGuard } from '../common/guards/website.guard.js';
import { RolesGuard } from '../common/guards/roles.guard.js';
import { CurrentWebsite } from '../common/decorators/current-user.decorator.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import type { Website } from '../prisma/generated/client.js';
import { PlanService } from './plan.service.js';
import { CreatePlanItemDto, PlanQueryDto, UpdatePlanItemDto } from './plan.dto.js';
import type { PlanGenerateAcceptedDto } from './plan.types.js';

/**
 * Same two guard layers as `KeywordsController`: `JwtAuthGuard` proves who is calling,
 * `WebsiteGuard` resolves `:websiteId` through a membership and answers 404 (never 403) for a
 * foreign site. Writes add `RolesGuard` with `EDITOR` included: an editor owns content, and the
 * plan is where content is scheduled.
 */
@ApiTags('plan')
@ApiBearerAuth()
@Controller('websites')
export class PlanController {
  constructor(private readonly plan: PlanService) {}

  @Get(':websiteId/plan')
  @UseGuards(JwtAuthGuard, WebsiteGuard)
  @ApiOperation({
    summary:
      "One site's plan in a day range, grouped by day, plus the article counters; the range defaults to the site's current week",
  })
  calendar(@CurrentWebsite() website: Website, @Query() query: PlanQueryDto) {
    // The timezone comes from the website the guard just resolved: the default range is the
    // caller's current week, never the server's UTC week.
    return this.plan.calendar(website.id, website.timezone, query);
  }

  @Post(':websiteId/plan')
  @UseGuards(JwtAuthGuard, WebsiteGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN', 'EDITOR')
  @ApiOperation({ summary: 'Schedule one topic; `scheduledFor` is a day in the site timezone' })
  create(@CurrentWebsite() website: Website, @Body() dto: CreatePlanItemDto) {
    return this.plan.create(website.id, dto);
  }

  @Patch(':websiteId/plan/:itemId')
  @UseGuards(JwtAuthGuard, WebsiteGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN', 'EDITOR')
  @ApiOperation({ summary: 'Change the topic, the day or the brief of one plan item' })
  update(
    @CurrentWebsite() website: Website,
    @Param('itemId') itemId: string,
    @Body() dto: UpdatePlanItemDto,
  ) {
    return this.plan.update(website.id, itemId, dto);
  }

  @Delete(':websiteId/plan/:itemId')
  @UseGuards(JwtAuthGuard, WebsiteGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN', 'EDITOR')
  @HttpCode(204)
  @ApiOperation({ summary: 'Drop one plan item of this site' })
  async remove(
    @CurrentWebsite() website: Website,
    @Param('itemId') itemId: string,
  ): Promise<void> {
    await this.plan.remove(website.id, itemId);
  }

  @Post(':websiteId/plan/:itemId/generate')
  @UseGuards(JwtAuthGuard, WebsiteGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN', 'EDITOR')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Enqueue the `writing` job of one plan item; 202, the article is produced by a worker',
  })
  generate(
    @CurrentWebsite() website: Website,
    @Param('itemId') itemId: string,
  ): Promise<PlanGenerateAcceptedDto> {
    return this.plan.generate(website.id, itemId);
  }

  @Get(':websiteId/articles/counts')
  @UseGuards(JwtAuthGuard, WebsiteGuard)
  @ApiOperation({ summary: 'The two contract counters: articles in review, plan items queued' })
  counts(@CurrentWebsite() website: Website) {
    return this.plan.counts(website.id);
  }
}
