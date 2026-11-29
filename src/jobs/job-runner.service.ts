import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Job, JobKind } from '../prisma/generated/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { JOB_QUEUE, type JobQueue } from './job-queue.js';

/** Implemented by whichever feature knows how to perform a kind of work. */
export interface JobHandler {
  readonly kind: JobKind;
  handle(job: Job): Promise<void>;
}

export const JOB_HANDLERS = 'JOB_HANDLERS';

export interface JobRunnerOptions {
  /** Poll interval; `0` disables the timer, which is what tests and `drain()` use. */
  pollMs?: number;
}

/**
 * Drains the queue one claim at a time. Until a handler is registered for a kind, the job fails and
 * retries with backoff — silence would be worse than a visible failure.
 *
 * A terminal failure also writes the contract's activity row: "every terminal failure writes an
 * `activity_log` row with `kind = FAILED` and surfaces in the Overview feed".
 */
@Injectable()
export class JobRunner implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(JobRunner.name);
  private readonly pollMs: number;
  private readonly handlers = new Map<JobKind, JobHandler>();
  private timer?: NodeJS.Timeout;
  private draining = false;

  constructor(
    @Inject(JOB_QUEUE) private readonly queue: JobQueue,
    private readonly prisma: PrismaService,
    @Inject(JOB_HANDLERS) handlers: JobHandler[],
    options: JobRunnerOptions = {},
  ) {
    this.pollMs = options.pollMs ?? Number(process.env.JOB_RUNNER_POLL_MS ?? 1000);
    for (const handler of handlers) {
      this.handlers.set(handler.kind, handler);
    }
  }

  onModuleInit(): void {
    if (this.pollMs <= 0) return;
    this.timer = setInterval(() => void this.drain().catch((error) => this.logger.error(error)), this.pollMs);
    // Never keep the process alive for the poller alone.
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * One pass over the queue: claim, run, record, repeat until nothing is claimable. Re-entrant calls
   * are ignored, so a slow handler cannot make the timer run a job twice.
   */
  async drain(now?: Date): Promise<{ processed: number; failed: number }> {
    if (this.draining) return { processed: 0, failed: 0 };
    this.draining = true;
    let processed = 0;
    let failed = 0;

    try {
      for (;;) {
        const job = await this.queue.claim(now ?? new Date());
        if (!job) break;

        processed += 1;
        try {
          await this.handle(job);
          await this.queue.complete(job.id);
        } catch (error) {
          failed += 1;
          const { terminal } = await this.queue.fail(job.id, error);
          if (terminal) await this.recordTerminalFailure(job, error);
        }
      }
    } finally {
      this.draining = false;
    }

    return { processed, failed };
  }

  private async handle(job: Job): Promise<void> {
    const handler = this.handlers.get(job.kind);
    if (!handler) {
      throw new Error(`no handler registered for job kind ${job.kind}`);
    }
    await handler.handle(job);
  }

  private async recordTerminalFailure(job: Job, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    try {
      await this.prisma.activityLog.create({
        data: {
          websiteId: job.websiteId,
          kind: 'FAILED',
          payload: {
            jobKind: job.kind,
            jobId: job.id,
            idempotencyKey: job.idempotencyKey,
            error: message.slice(0, 500),
          } as never,
        },
      });
    } catch (writeError) {
      // The job is already terminal; losing one feed row must not lose the job state.
      this.logger.error(`cannot record failure of job ${job.id}: ${String(writeError)}`);
    }
  }
}
