import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { ArticleStatus, Prisma } from '../prisma/generated/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { dayWindow } from '../websites/day-window.js';
import { parseDay } from '../plan/plan-day.js';
import {
  ARTICLE_STATUS_WIRE_VALUES,
  articleStatusesFor,
  articleStatusOf,
} from '../plan/plan-status.js';
import type { ArticleQueryDto } from './articles.dto.js';
import type { ArticleDetailDto, ArticleListItemDto, ArticleListDto } from './articles.types.js';

/**
 * The list's columns. `bodyHtml` is absent on purpose: a list of articles must not ship every body,
 * so the text is what the detail adds.
 */
const LIST_SELECT = {
  id: true,
  planItemId: true,
  status: true,
  title: true,
  slug: true,
  metaTitle: true,
  metaDescription: true,
  wordCount: true,
  heroAssetId: true,
  wpPostId: true,
  publishedAt: true,
  createdAt: true,
  updatedAt: true,
  model: true,
  promptVersion: true,
} satisfies Prisma.ArticleSelect;

/** The detail is the same row plus the text, the structured data and the editorial trail. */
const DETAIL_SELECT = {
  ...LIST_SELECT,
  bodyHtml: true,
  jsonld: true,
  approvedById: true,
  approvedAt: true,
  // The count is what the dashboard shows; the revisions themselves are T7's route.
  _count: { select: { revisions: true } },
} satisfies Prisma.ArticleSelect;

type ListRow = Prisma.ArticleGetPayload<{ select: typeof LIST_SELECT }>;

/**
 * Articles of one website. `WebsiteGuard` already proved the caller's membership, so every query
 * narrows by `websiteId`: that narrowing is also what makes another site's article id answer 404
 * exactly like an id that never existed.
 *
 * The two filters live on different kinds of column and are not the same rule: `status` is the
 * schema enum behind the derived lowercase value (S3), while `from`/`to` are wall-clock days in the
 * site's own timezone that select `createdAt` *instants* — hence `dayWindow`, not `atDay`.
 */
@Injectable()
export class ArticlesService {
  constructor(private readonly prisma: PrismaService) {}

  async list(
    websiteId: string,
    timezone: string,
    query: ArticleQueryDto,
  ): Promise<ArticleListDto> {
    const statuses = this.statuses(query.status);
    const window = this.window(timezone, query.from, query.to);

    const rows = await this.prisma.article.findMany({
      where: {
        websiteId,
        ...(statuses ? { status: { in: statuses } } : {}),
        ...(window ? { createdAt: window } : {}),
      },
      // Newest first; `id` only breaks the tie, because two articles produced by one run can share
      // a `createdAt`.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: LIST_SELECT,
    });

    return { data: rows.map((row) => this.toItem(row)) };
  }

  async detail(websiteId: string, articleId: string): Promise<ArticleDetailDto> {
    // `findFirst` with both keys, not `findUnique` by id: an article of another site matches no row
    // and answers the same 404 as an id that never existed.
    const row = await this.prisma.article.findFirst({
      where: { id: articleId, websiteId },
      select: DETAIL_SELECT,
    });
    if (!row) throw articleNotFound();

    return {
      ...this.toItem(row),
      bodyHtml: row.bodyHtml,
      jsonld: row.jsonld,
      approvedById: row.approvedById,
      approvedAt: this.iso(row.approvedAt),
      revisionCount: row._count.revisions,
    };
  }

  /**
   * `null` means "no status filter". An unknown value is a 400 rather than a silently empty list:
   * the caller named a status the API cannot produce, and `PENDING_REVIEW` is not a member of this
   * vocabulary either — the filter speaks the derived, lowercase values only.
   */
  private statuses(value: string | undefined): ArticleStatus[] | null {
    if (value === undefined) return null;

    const raw = articleStatusesFor(value);
    if (raw.length === 0) {
      throw new BadRequestException({
        code: 'article_status_invalid',
        message: `\`status\` must be one of: ${ARTICLE_STATUS_WIRE_VALUES.join(', ')}.`,
      });
    }
    return raw;
  }

  /**
   * The instant window the named days cover in the site's timezone. `createdAt` is a timestamp, so
   * the boundaries come from `dayWindow` (the Overview's counterpart); `plan-day.ts` is for plain
   * `@db.Date` columns and would be wrong here.
   */
  private window(
    timezone: string,
    from: string | undefined,
    to: string | undefined,
  ): { gte: Date; lt: Date } | null {
    const fromDay = from === undefined ? null : this.requireDay(from, 'from');
    const toDay = to === undefined ? null : this.requireDay(to, 'to');

    if (fromDay === null && toDay === null) return null;

    if (fromDay !== null && toDay !== null) {
      if (toDay < fromDay) {
        throw new BadRequestException({
          code: 'article_range_invalid',
          message: '`from` must be the same day as `to` or an earlier one.',
        });
      }
      return { gte: dayWindow(fromDay, timezone).start, lt: dayWindow(toDay, timezone).end };
    }

    // A lone bound is a single day, exactly like the plan calendar: absent `to` does not mean
    // "everything after `from`", it means "that day".
    const single = fromDay ?? toDay;
    if (single === null) return null;
    const day = dayWindow(single, timezone);
    return { gte: day.start, lt: day.end };
  }

  private requireDay(value: string, field: string): string {
    const parsed = parseDay(value);
    if (!parsed) {
      throw new BadRequestException({
        code: 'article_day_invalid',
        message: `\`${field}\` must be a real day in YYYY-MM-DD form.`,
      });
    }
    return parsed;
  }

  private toItem(row: ListRow): ArticleListItemDto {
    return {
      id: row.id,
      planItemId: row.planItemId,
      // S3: the derived lowercase value, never `row.status`.
      status: articleStatusOf(row.status),
      title: row.title,
      slug: row.slug,
      metaTitle: row.metaTitle,
      metaDescription: row.metaDescription,
      wordCount: row.wordCount,
      heroAssetId: row.heroAssetId,
      wpPostId: row.wpPostId,
      publishedAt: this.iso(row.publishedAt),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      provenance: { model: row.model, promptVersion: row.promptVersion },
    };
  }

  private iso(at: Date | null): string | null {
    return at === null ? null : at.toISOString();
  }
}

function articleNotFound(): NotFoundException {
  return new NotFoundException({
    code: 'article_not_found',
    message: 'The article was not found.',
  });
}
