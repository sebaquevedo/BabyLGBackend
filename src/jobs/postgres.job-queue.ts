import { Injectable } from '@nestjs/common';
import type { Job } from '../prisma/generated/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  JobQueueError,
  backoffRunAt,
  type EnqueueJobInput,
  type JobQueue,
} from './job-queue.js';

/**
 * Postgres job queue. The claim is a single statement so two processes (or two runners) can never
 * take the same row:
 *
 * - `FOR UPDATE SKIP LOCKED` gives one job per claimant without blocking on rows someone else holds.
 * - The `NOT EXISTS` clause enforces the contract's "per-website concurrency 1 for `writing` and
 *   `publishing` (avoid double publish)" while leaving every other kind free to run in parallel.
 * - `attempts` grows inside the claim, so a crash mid-job still counts as an attempt.
 */
@Injectable()
export class PostgresJobQueue implements JobQueue {
  private readonly backoffBaseMs: number;

  constructor(
    private readonly prisma: PrismaService,
    options: { backoffBaseMs?: number } = {},
  ) {
    this.backoffBaseMs =
      options.backoffBaseMs ?? Number(process.env.JOB_BACKOFF_BASE_MS ?? 30_000);
  }

  async enqueue(input: EnqueueJobInput): Promise<Job> {
    return this.prisma.job.upsert({
      where: { idempotencyKey: input.idempotencyKey },
      create: {
        websiteId: input.websiteId,
        kind: input.kind,
        idempotencyKey: input.idempotencyKey,
        payload: input.payload as never,
        runAt: input.runAt ?? new Date(),
      },
      // A repeated key is a repeated request, not new work: keep the row and its state.
      update: {},
    });
  }

  async claim(now: Date = new Date()): Promise<Job | null> {
    const rows = await this.prisma.$queryRaw<Job[]>`
      WITH candidate AS (
        SELECT j."id"
        FROM "jobs" j
        WHERE j."status" = 'PENDING'
          AND j."runAt" <= ${now}
          AND NOT EXISTS (
            SELECT 1
            FROM "jobs" r
            WHERE r."websiteId" = j."websiteId"
              AND r."status" = 'RUNNING'
              AND r."kind" IN ('WRITING', 'PUBLISHING')
              AND j."kind" IN ('WRITING', 'PUBLISHING')
          )
        ORDER BY j."runAt" ASC, j."createdAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE "jobs" AS j
      SET "status" = 'RUNNING',
          "lockedAt" = ${now},
          "attempts" = j."attempts" + 1,
          "updatedAt" = ${now}
      FROM candidate c
      WHERE j."id" = c."id"
      RETURNING j.*
    `;

    return rows[0] ?? null;
  }

  async complete(jobId: string): Promise<void> {
    const { count } = await this.prisma.job.updateMany({
      where: { id: jobId, status: 'RUNNING' },
      data: { status: 'DONE', lockedAt: null, lastError: null },
    });
    if (count === 0) {
      throw new JobQueueError('job_not_running', `job ${jobId} is not running`);
    }
  }

  async fail(jobId: string, error: unknown): Promise<{ terminal: boolean; job: Job | null }> {
    const job = await this.prisma.job.findUnique({ where: { id: jobId } });
    if (!job) {
      throw new JobQueueError('job_not_found', `job ${jobId} does not exist`);
    }

    const terminal = job.attempts >= job.maxAttempts;
    const updated = await this.prisma.job.update({
      where: { id: jobId },
      data: {
        status: terminal ? 'FAILED' : 'PENDING',
        lastError: describe(error),
        lockedAt: null,
        ...(terminal ? {} : { runAt: backoffRunAt(job.attempts, new Date(), this.backoffBaseMs) }),
      },
    });

    return { terminal, job: updated };
  }

  async retry(jobId: string): Promise<Job> {
    // Guarded by status, like `complete`: a job that is running or pending is not retryable, and
    // resetting `attempts` on one of those would hide a real attempt from the backoff.
    const { count } = await this.prisma.job.updateMany({
      where: { id: jobId, status: 'FAILED' },
      data: { status: 'PENDING', attempts: 0, runAt: new Date(), lockedAt: null, lastError: null },
    });
    if (count === 0) {
      throw new JobQueueError('job_not_failed', `job ${jobId} is not in a retryable state`);
    }
    return this.prisma.job.findUniqueOrThrow({ where: { id: jobId } });
  }
}

/** Stored in a single text column, so it must stay short and must never carry a stack. */
function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}
