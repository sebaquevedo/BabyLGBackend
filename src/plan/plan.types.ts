import type { ArticleType } from '../prisma/generated/client.js';

/**
 * The wire vocabulary of the publisher. Two status vocabularies, never one ambiguous field:
 * `planStatus` derives from `ContentPlanItem.status` and `status` from `Article.status`, both
 * lowercase (API contract §Status derivation). A plan row carries `planStatus`, plus `articleId`
 * and `status` when an article exists.
 */
export type PlanStatus = 'queued' | 'writing' | 'review' | 'scheduled' | 'published' | 'failed';

export type ArticleStatusWire = 'draft' | 'review' | 'approved' | 'published' | 'failed';

export interface PlanItemDto {
  id: string;
  /** `YYYY-MM-DD`: a day in the site's timezone, never an instant. */
  scheduledFor: string;
  title: string | null;
  articleType: ArticleType;
  instructions: string | null;
  planStatus: PlanStatus;
  keywordId: string | null;
  /** The newest article of this plan item, or null when it has none yet. */
  articleId: string | null;
  status: ArticleStatusWire | null;
  createdAt: string;
  updatedAt: string;
}

export interface PlanDayDto {
  /** `YYYY-MM-DD`. */
  date: string;
  items: PlanItemDto[];
}

/** The two counters the contract fixes: articles in review, plan items still in the pipeline. */
export interface PlanCountersDto {
  review: number;
  queued: number;
}

/**
 * `GET /websites/:id/plan`: the items of the range grouped by the day they are scheduled for, plus
 * the same counters `GET /articles/counts` answers. Only days with items appear; the client owns
 * the empty cells of its grid, and `from`/`to` are echoed because the server may have defaulted
 * them to the site's current week.
 */
export interface PlanCalendarDto {
  from: string;
  to: string;
  timezone: string;
  days: PlanDayDto[];
  counters: PlanCountersDto;
}

/**
 * `202` acknowledgement of `POST /plan/:itemId/generate`. The article does not exist yet — the
 * request only put a `writing` job in the queue — so the body names the work instead of a payload
 * that would be a lie for the first seconds of its life. Frozen in `docs/api-contract.md`.
 */
export interface PlanGenerateAcceptedDto {
  planItemId: string;
  jobId: string;
}
