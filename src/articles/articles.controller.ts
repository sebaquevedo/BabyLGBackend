import {
  Body,
  Controller,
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
import { CurrentUser, CurrentWebsite } from '../common/decorators/current-user.decorator.js';
import type { Website } from '../prisma/generated/client.js';
import { ArticlesService } from './articles.service.js';
import { ArticleQueryDto, UpdateArticleDto } from './articles.dto.js';

/**
 * The article reads plus the two editorial actions. Same two guard layers as `PlanController`:
 * `JwtAuthGuard` proves who is calling, `WebsiteGuard` resolves `:websiteId` through a membership
 * and answers 404 (never 403) for a foreign site; the handler queries with the id the guard proved.
 *
 * Declaration order matters next door: `GET /websites/:websiteId/articles/counts` lives on
 * `PlanController`, which is registered before this module, so `:articleId` must not match it. The
 * spec asserts that the counters still answer rather than 404. The action routes below cannot
 * collide with it anyway: `counts` is a GET, and every action carries a second segment
 * (`approve`, `publish`, `regenerate`, `revisions`), so `:articleId` never claims one of them.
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

  @Patch(':websiteId/articles/:articleId')
  @UseGuards(JwtAuthGuard, WebsiteGuard)
  @ApiOperation({
    summary:
      'Edit an article — title, body, metaTitle, metaDescription or slug — keeping its status, approval trail and provenance',
  })
  edit(
    @CurrentWebsite() website: Website,
    @Param('articleId') articleId: string,
    @Body() dto: UpdateArticleDto,
  ) {
    return this.articles.edit(website.id, articleId, dto);
  }

  @Post(':websiteId/articles/:articleId/approve')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, WebsiteGuard)
  @ApiOperation({ summary: 'Approve a drafted article, recording who approved it and when' })
  approve(
    @CurrentWebsite() website: Website,
    @Param('articleId') articleId: string,
    // The approver is the caller, taken from the token the guard verified — never from the body.
    @CurrentUser('sub') userId: string,
  ) {
    return this.articles.approve(website.id, articleId, userId);
  }

  @Post(':websiteId/articles/:articleId/publish')
  @HttpCode(202)
  @UseGuards(JwtAuthGuard, WebsiteGuard)
  @ApiOperation({ summary: 'Enqueue the WordPress push of an approved article' })
  publish(@CurrentWebsite() website: Website, @Param('articleId') articleId: string) {
    return this.articles.publish(website.id, articleId);
  }

  @Post(':websiteId/articles/:articleId/regenerate')
  @HttpCode(202)
  @UseGuards(JwtAuthGuard, WebsiteGuard)
  @ApiOperation({
    summary:
      'Enqueue a redraft of an article, keeping its plan item and recording the replaced body as a revision',
  })
  regenerate(@CurrentWebsite() website: Website, @Param('articleId') articleId: string) {
    return this.articles.regenerate(website.id, articleId);
  }

  @Get(':websiteId/articles/:articleId/revisions')
  @UseGuards(JwtAuthGuard, WebsiteGuard)
  @ApiOperation({ summary: 'The article bodies a redraft replaced, newest first' })
  revisions(@CurrentWebsite() website: Website, @Param('articleId') articleId: string) {
    return this.articles.revisions(website.id, articleId);
  }
}
