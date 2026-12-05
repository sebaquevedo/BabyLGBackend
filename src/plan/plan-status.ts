import { ArticleStatus, PlanItemStatus } from '../prisma/generated/client.js';
import type { ArticleStatusWire, PlanStatus } from './plan.types.js';

/**
 * S3, verbatim: the API derives a lowercase `planStatus` from `ContentPlanItem.status` and never
 * exposes the raw enum. The `Record` is exhaustive on purpose — adding a status to the schema
 * without deciding its derived value is a type error, not a silent `undefined` on the wire.
 */
const PLAN_STATUS: Record<PlanItemStatus, PlanStatus> = {
  QUEUED: 'queued',
  RESEARCHING: 'queued',
  WRITING: 'writing',
  READY: 'review',
  APPROVED: 'review',
  SCHEDULED: 'scheduled',
  PUBLISHING: 'scheduled',
  PUBLISHED: 'published',
  FAILED: 'failed',
  SKIPPED: 'failed',
};

export function planStatusOf(status: PlanItemStatus): PlanStatus {
  return PLAN_STATUS[status];
}

/** Raw statuses whose derived `planStatus` is `queued`, `writing` or `scheduled`. */
export const QUEUED_PLAN_STATUSES: PlanItemStatus[] = [
  PlanItemStatus.QUEUED,
  PlanItemStatus.RESEARCHING,
  PlanItemStatus.WRITING,
  PlanItemStatus.SCHEDULED,
  PlanItemStatus.PUBLISHING,
];

/** The second S3 machine: an article's `status` on the wire. Exhaustive, same reason as above. */
const ARTICLE_STATUS: Record<ArticleStatus, ArticleStatusWire> = {
  DRAFT: 'draft',
  PENDING_REVIEW: 'review',
  APPROVED: 'approved',
  PUBLISHED: 'published',
  FAILED: 'failed',
};

export function articleStatusOf(status: ArticleStatus): ArticleStatusWire {
  return ARTICLE_STATUS[status];
}

/**
 * The wire vocabulary, read from the same table so a filter can never accept a value the response
 * could not produce. This is what `?status=` is validated against; the derived value is lowercase
 * on purpose (`DRAFT` is not a filter, `draft` is).
 */
export const ARTICLE_STATUS_WIRE_VALUES: readonly ArticleStatusWire[] =
  Object.values(ARTICLE_STATUS);

/**
 * Every raw status that derives to `wire`, which is the other direction the list needs: `review`
 * is `PENDING_REVIEW` in the database, and the filter has to be a `status IN (...)` over the enum,
 * never a second copy of the mapping. `[]` for a value outside the vocabulary.
 */
export function articleStatusesFor(wire: string): ArticleStatus[] {
  return (Object.keys(ARTICLE_STATUS) as ArticleStatus[]).filter(
    (raw) => ARTICLE_STATUS[raw] === wire,
  );
}
