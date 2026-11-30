import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';
import { WebsiteGuard } from '../common/guards/website.guard.js';
import { CurrentWebsite } from '../common/decorators/current-user.decorator.js';
import type { Website } from '../prisma/generated/client.js';
import { ArticlesService } from './articles.service.js';
import { ArticleQueryDto } from './articles.dto.js';

/**
 * The read side of the article list. Same two guard layers as `PlanController`'s reads:
 * `JwtAuthGuard` proves who is calling, `WebsiteGuard` resolves `:websiteId` through a membership
 * and answers 404 (never 403) for a foreign site; the handler queries with the id the guard proved.
 *
 * Declaration order matters next door: `GET /websites/:websiteId/articles/counts` lives on
 * `PlanController`, which is registered before this module, so `:articleId` must not match it. The
 * spec asserts that the counters still answer rather than 404.
 */
@ApiTags('articles')
@ApiBearerAuth()
@Controller('websites')
export class ArticlesController {
  constructor(private readonly articles: ArticlesService) {}

  @Get(':websiteId/articles')
  @UseGuards(JwtAuthGuard, WebsiteGuard)
  @ApiOperation({
    summary:
      'Articles of one site, newest first, with the derived lowercase status and an optional status/day range filter',
  })
  list(@CurrentWebsite() website: Website, @Query() query: ArticleQueryDto) {
    // The timezone comes from the website the guard resolved: `from`/`to` are days in the site's
    // own timezone, never the server's.
    return this.articles.list(website.id, website.timezone, query);
  }

  @Get(':websiteId/articles/:articleId')
  @UseGuards(JwtAuthGuard, WebsiteGuard)
  @ApiOperation({ summary: 'One article with its body, jsonld and revision count' })
  detail(@CurrentWebsite() website: Website, @Param('articleId') articleId: string) {
    return this.articles.detail(website.id, articleId);
  }
}
