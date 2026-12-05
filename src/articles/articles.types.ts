import type { Prisma } from '../prisma/generated/client.js';
import type { ArticleStatusWire } from '../plan/plan.types.js';

/**
 * The wire shape of `GET /websites/:id/articles` and of the detail.
 *
 * Same rule as the plan rows (S3): the raw `ArticleStatus` never leaves the server — the client
 * gets the lowercase derived `status`. The list omits `bodyHtml` on purpose: a list of articles must
 * not carry every body, so the text lives in the detail only.
 */
export interface ArticleProvenanceDto {
  /** The model that wrote the text, or null for an article no job produced yet. */
  model: string | null;
  promptVersion: string | null;
}

export interface ArticleListItemDto {
  id: string;
  /** The plan item this article came from; a regenerate keeps it. */
  planItemId: string | null;
  status: ArticleStatusWire;
  title: string;
  slug: string;
  metaTitle: string | null;
  metaDescription: string | null;
  wordCount: number | null;
  heroAssetId: string | null;
  wpPostId: number | null;
  /** ISO instant, or null while the article has not been published. */
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  provenance: ArticleProvenanceDto;
}

export interface ArticleListDto {
  data: ArticleListItemDto[];
}

/**
 * `202` acknowledgement of a route that only queued work for one article (`publish`, `regenerate`).
 * Same shape and same reason as the plan's `generate` acknowledgement: the request named the work,
 * so the body names the job and the article it will change — never the result it does not have yet.
 */
export interface ArticleJobAcceptedDto {
  articleId: string;
  jobId: string;
}

export interface ArticleRevisionDto {
  id: string;
  /** Why the body was replaced; `regenerate` is the only producer today. */
  reason: string;
  bodyHtml: string;
  createdAt: string;
}

export interface ArticleRevisionsDto {
  data: ArticleRevisionDto[];
}

/** Everything a list row has, plus the text and the editorial trail. */
export interface ArticleDetailDto extends ArticleListItemDto {
  bodyHtml: string;
  jsonld: Prisma.JsonValue | null;
  /**
   * Who approved the article. The contract calls for the id only: the dashboard links it to a
   * member, and the row is a `String` because the approver can be deleted (`onDelete: SetNull`).
   */
  approvedById: string | null;
  approvedAt: string | null;
  /** How many `ArticleRevision` rows the article has; the revisions route (T7) serves them. */
  revisionCount: number;
}
