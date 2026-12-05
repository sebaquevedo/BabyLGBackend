import type { Job, JobKind } from '../prisma/generated/client.js';

/**
 * Work that must never block an HTTP request (API contract §Conventions: "Long work never blocks a
 * request"). The contract speaks of BullMQ queues; the owner replaced the transport with a Postgres
 * table claimed through `FOR UPDATE SKIP LOCKED` (2026-11-28), keeping the queue names, the
 * idempotency keys and the retry rules.
 *
 * The seam exists so a feature enqueues work without knowing how it is claimed or run.
 */

export interface EnqueueJobInput {
  websiteId: string;
  kind: JobKind;
  /**
   * Contract idempotency key, e.g. `writing:<planItemId>:<promptVersion>` or
   * `publishing:<articleId>:<contentHash>`. Enqueueing an existing key is a no-op that returns the
   * stored row — a retry after a terminal failure needs a new key (bump the version or the hash).
   */
  idempotencyKey: string;
  payload?: Record<string, unknown>;
  /** Earliest claim time; defaults to now. */
  runAt?: Date;
}

export interface JobQueue {
  enqueue(input: EnqueueJobInput): Promise<Job>;
  /** Claims at most one due job, or `null` when nothing is claimable. */
  claim(now?: Date): Promise<Job | null>;
  complete(jobId: string): Promise<void>;
  /**
   * Records a failed attempt. Returns whether the failure was terminal (attempts exhausted), which
   * is what turns into the contract's `kind = FAILED` activity row.
   */
  fail(jobId: string, error: unknown): Promise<{ terminal: boolean; job: Job | null }>;
  /**
   * Puts a terminally failed job back in the queue with a fresh attempt budget. The contract says a
   * retry after a terminal failure "needs a new key", which is what a *new version* of the work
   * means; asking for the same work again is this, and the owner's retry button is the caller.
   */
  retry(jobId: string): Promise<Job>;
}

export const JOB_QUEUE = 'JOB_QUEUE';

export type JobQueueErrorCode = 'job_not_found' | 'job_not_running' | 'job_not_failed';

export class JobQueueError extends Error {
  constructor(
    readonly code: JobQueueErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'JobQueueError';
  }
}

/** `Math.min`-style clamp so a corrupt row cannot schedule a claim in the past or in 2087. */
export const MAX_BACKOFF_MS = 60 * 60 * 1000;

/**
 * The contract's `writing` key (`api-contract` §Jobs: `writing:<planItemId>:<promptVersion>`). Both
 * sides share this one definition: the route that enqueues and the handler that claims.
 */
export function writingKey(planItemId: string, promptVersion: string): string {
  return `writing:${planItemId}:${promptVersion}`;
}

/**
 * The contract's `publishing` key (`api-contract` §Jobs: `publishing:<articleId>:<hash>`). The hash
 * is a hash of the *content*, not of the article row, so editing the text makes a new key and the
 * push is new work again; pushing the same text twice is one job.
 */
export function publishingKey(articleId: string, contentHash: string): string {
  return `publishing:${articleId}:${contentHash}`;
}

/**
 * Exponential backoff without jitter: the contract asks for "3 attempts with exponential backoff",
 * and deterministic deadlines are what the queue tests can assert.
 */
export function backoffRunAt(attempts: number, now: Date, baseMs: number): Date {
  const exponent = Math.max(0, attempts - 1);
  const delay = Math.min(baseMs * 2 ** exponent, MAX_BACKOFF_MS);
  return new Date(now.getTime() + delay);
}
