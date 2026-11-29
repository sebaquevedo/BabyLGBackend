import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '../prisma/generated/client.js';
import { ArticleStatus } from '../prisma/generated/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isoDay } from '../websites/day-window.js';
import { addDays, atDay, dayOf, parseDay, weekStart } from './plan-day.js';
import { articleStatusOf, planStatusOf, QUEUED_PLAN_STATUSES } from './plan-status.js';
import type { CreatePlanItemDto, PlanQueryDto, UpdatePlanItemDto } from './plan.dto.js';
import type { PlanCalendarDto, PlanCountersDto, PlanItemDto } from './plan.types.js';

/**
 * A plan item can own more than one article (a regenerate keeps the plan item), so the row links
 * to the newest one: that is the article a reader means by "the article" of a topic.
 */
const LATEST_ARTICLE = {
  articles: { orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, status: true } },
} satisfies Prisma.ContentPlanItemInclude;

type PlanItemRow = Prisma.ContentPlanItemGetPayload<{ include: typeof LATEST_ARTICLE }>;

/**
 * The content plan of one website. `WebsiteGuard` already proved the caller's membership, so every
 * query here narrows by `websiteId` and nothing else needs to check tenancy — that narrowing is
 * also what makes another site's item id answer 404 exactly like an id that never existed.
 *
 * Days are the site's wall-clock days (`scheduledFor` is a `@db.Date`), while the default range is
 * the current week in `Website.timezone`, which is the one place an instant is involved.
 */
@Injectable()
export class PlanService {
  constructor(private readonly prisma: PrismaService) {}

  async calendar(
    websiteId: string,
    timezone: string,
    query: PlanQueryDto,
  ): Promise<PlanCalendarDto> {
    // An absent range is the current week in the site's timezone; a lone bound is a single day.
    // Resolving it this way keeps `to < from` impossible unless the caller asked for it.
    const today = isoDay(new Date(), timezone);
    const fromParam = this.day(query.from, 'from');
    const toParam = this.day(query.to, 'to');
    const weekFrom = weekStart(today);
    const from = fromParam ?? toParam ?? weekFrom;
    const to = toParam ?? (fromParam === null ? addDays(weekFrom, 6) : from);

    if (to < from) {
      throw new BadRequestException({
        code: 'plan_range_invalid',
        message: '`from` must be the same day as `to` or an earlier one.',
      });
    }

    const [items, counters] = await Promise.all([
      this.prisma.contentPlanItem.findMany({
        where: { websiteId, scheduledFor: { gte: atDay(from), lte: atDay(to) } },
        orderBy: [{ scheduledFor: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        include: LATEST_ARTICLE,
      }),
      this.counters(websiteId),
    ]);

    // A `Map` preserves insertion order, and the rows arrive ordered by day, so this is ascending
    // without a second sort. Only days with items appear; the client owns its empty cells.
    const days = new Map<string, PlanItemDto[]>();
    for (const item of items) {
      const day = dayOf(item.scheduledFor);
      const row = this.toDto(item);
      const bucket = days.get(day);
      if (bucket) bucket.push(row);
      else days.set(day, [row]);
    }

    return {
      from,
      to,
      timezone,
      days: [...days].map(([date, dayItems]) => ({ date, items: dayItems })),
      counters,
    };
  }

  /** The contract's two numbers, without the calendar around them. */
  async counts(websiteId: string): Promise<PlanCountersDto> {
    return this.counters(websiteId);
  }

  async create(websiteId: string, dto: CreatePlanItemDto): Promise<PlanItemDto> {
    const day = this.requireDay(dto.scheduledFor, 'scheduledFor');
    // A form clearing an optional select sends `null`; that is "no keyword", not an id to look up.
    if (dto.keywordId) await this.assertKeyword(websiteId, dto.keywordId);

    const item = await this.prisma.contentPlanItem.create({
      data: {
        websiteId,
        scheduledFor: atDay(day),
        title: dto.title ?? null,
        instructions: dto.instructions ?? null,
        keywordId: dto.keywordId ?? null,
        // Absent falls through to the schema default (EXPLAINER) instead of a second copy of it.
        ...(dto.articleType !== undefined ? { articleType: dto.articleType } : {}),
      },
      include: LATEST_ARTICLE,
    });
    return this.toDto(item);
  }

  async update(websiteId: string, itemId: string, dto: UpdatePlanItemDto): Promise<PlanItemDto> {
    // The day is validated before the read so a malformed payload is a 400 whether or not the row
    // exists; an unknown or foreign id stays a 404.
    const scheduledFor =
      dto.scheduledFor !== undefined
        ? atDay(this.requireDay(dto.scheduledFor, 'scheduledFor'))
        : undefined;

    const existing = await this.prisma.contentPlanItem.findFirst({
      where: { id: itemId, websiteId },
      include: LATEST_ARTICLE,
    });
    if (!existing) throw planItemNotFound();

    const data: Prisma.ContentPlanItemUpdateInput = {
      ...(dto.title !== undefined ? { title: dto.title } : {}),
      ...(dto.instructions !== undefined ? { instructions: dto.instructions } : {}),
      ...(scheduledFor !== undefined ? { scheduledFor } : {}),
    };

    // An empty patch is a read: answering the row keeps the route idempotent instead of writing
    // an `updatedAt` the caller never asked for.
    if (Object.keys(data).length === 0) return this.toDto(existing);

    const updated = await this.prisma.contentPlanItem.update({
      where: { id: existing.id },
      data,
      include: LATEST_ARTICLE,
    });
    return this.toDto(updated);
  }

  async remove(websiteId: string, itemId: string): Promise<void> {
    // `deleteMany` with both keys, not `delete` by id: an item of another site matches no row and
    // answers the same 404 as an id that never existed.
    const { count } = await this.prisma.contentPlanItem.deleteMany({
      where: { id: itemId, websiteId },
    });
    if (count === 0) throw planItemNotFound();
  }

  private async counters(websiteId: string): Promise<PlanCountersDto> {
    const [review, queued] = await Promise.all([
      this.prisma.article.count({ where: { websiteId, status: ArticleStatus.PENDING_REVIEW } }),
      this.prisma.contentPlanItem.count({
        where: { websiteId, status: { in: QUEUED_PLAN_STATUSES } },
      }),
    ]);
    return { review, queued };
  }

  /** A keyword of another website is not found here, and the failure is a 400, per the contract. */
  private async assertKeyword(websiteId: string, keywordId: string): Promise<void> {
    const found = await this.prisma.keyword.count({ where: { id: keywordId, websiteId } });
    if (found === 0) {
      throw new BadRequestException({
        code: 'keyword_not_found',
        message: 'The keyword does not belong to this website.',
      });
    }
  }

  private day(value: string | undefined, field: string): string | null {
    return value === undefined ? null : this.requireDay(value, field);
  }

  private requireDay(value: string, field: string): string {
    const parsed = parseDay(value);
    if (!parsed) {
      throw new BadRequestException({
        code: 'plan_day_invalid',
        message: `\`${field}\` must be a real day in YYYY-MM-DD form.`,
      });
    }
    return parsed;
  }

  private toDto(row: PlanItemRow): PlanItemDto {
    const article = row.articles[0];
    return {
      id: row.id,
      scheduledFor: dayOf(row.scheduledFor),
      title: row.title,
      articleType: row.articleType,
      instructions: row.instructions,
      planStatus: planStatusOf(row.status),
      keywordId: row.keywordId,
      articleId: article?.id ?? null,
      status: article ? articleStatusOf(article.status) : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}

function planItemNotFound(): NotFoundException {
  return new NotFoundException({
    code: 'plan_item_not_found',
    message: 'The plan item was not found.',
  });
}
