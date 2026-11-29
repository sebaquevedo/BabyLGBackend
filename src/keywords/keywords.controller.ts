import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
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
import { KeywordsService } from './keywords.service.js';
import { CreateKeywordDto, CreateKeywordsPipe, KeywordQueryDto } from './keywords.dto.js';

/**
 * Same two guard layers as `WebsitesController`: `JwtAuthGuard` proves who is calling,
 * `WebsiteGuard` resolves `:websiteId` through a membership and answers 404 (never 403) for a
 * foreign site. The handler reads the resolved `@CurrentWebsite()` instead of the raw param, so
 * the id it queries with is the one the guard proved the caller can see. Writes add
 * `RolesGuard`: an EDITOR owns content, an owner/admin adds sites and policies.
 */
@ApiTags('keywords')
@ApiBearerAuth()
@Controller('websites')
export class KeywordsController {
  constructor(private readonly keywords: KeywordsService) {}

  @Get(':websiteId/keywords')
  @UseGuards(JwtAuthGuard, WebsiteGuard)
  @ApiOperation({ summary: 'Keywords of one site, newest first, with optional filters' })
  list(@CurrentWebsite() website: Website, @Query() query: KeywordQueryDto) {
    return this.keywords.list(website.id, query);
  }

  @Post(':websiteId/keywords')
  @UseGuards(JwtAuthGuard, WebsiteGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN', 'EDITOR')
  @ApiOperation({ summary: 'Add one keyword or a batch; a repeated term rejects the batch' })
  create(@CurrentWebsite() website: Website, @Body(new CreateKeywordsPipe()) dtos: CreateKeywordDto[]) {
    return this.keywords.create(website.id, dtos);
  }

  @Delete(':websiteId/keywords/:keywordId')
  @UseGuards(JwtAuthGuard, WebsiteGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN', 'EDITOR')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete one keyword of this site' })
  async remove(
    @CurrentWebsite() website: Website,
    @Param('keywordId') keywordId: string,
  ): Promise<void> {
    await this.keywords.remove(website.id, keywordId);
  }
}
