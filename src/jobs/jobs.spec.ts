import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Job } from '../prisma/generated/client.js';
import { JobKind } from '../prisma/generated/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { JobRunner, type JobHandler } from './job-runner.service.js';
import { PostgresJobQueue } from './postgres.job-queue.js';

/**
 * The queue's whole value is what happens under contention and failure, so this suite runs against
 * the real database: a mocked Prisma would confirm a `SKIP LOCKED` claim that never existed.
 *
 * Both halves live in one file on purpose. The queue is global — a claim takes *any* due row — so
 * two spec files claiming concurrently would steal each other's jobs and assert on the wrong one.
 * For the same reason this suite clears the `jobs` table: it owns the queue's own rules, while
 * `src/articles/article-generation.spec.ts` owns the one pipeline that drains it. `vitest.config.ts`
 * runs spec files one at a time (`fileParallelism: false`) so both owners never overlap; a feature
 * suite that merely enqueues still must not drain.
 *
 * Fixtures use the `@jobs.test.citera.local` suffix and are removed in afterAll.
 */
const TAG = '@jobs.test.citera.local';
const BACKOFF_BASE_MS = 60_000;

const prisma = new PrismaService();
const queue = new PostgresJobQueue(prisma, { backoffBaseMs: BACKOFF_BASE_MS });

let accountId: string;
let websiteA: string;
let websiteB: string;

async function seedTwoWebsites(): Promise<void> {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await prisma.user.create({
    data: { email: `jobs-owner-${stamp}${TAG}`, name: 'Owner', passwordHash: 'scrypt$x$y' },
  });
  const account = await prisma.account.create({ data: { name: `Jobs ${stamp}` } });
  accountId = account.id;
  const a = await prisma.website.create({
    data: { accountId, name: 'Sitio A', domain: `jobs-a-${stamp}.cl` },
  });
  const b = await prisma.website.create({
    data: { accountId, name: 'Sitio B', domain: `jobs-b-${stamp}.cl` },
  });
  websiteA = a.id;
  websiteB = b.id;
}

afterAll(async () => {
  await prisma.job.deleteMany({});
  await prisma.activityLog.deleteMany({ where: { website: { account: { name: { startsWith: 'Jobs ' } } } } });
  await prisma.website.deleteMany({ where: { account: { name: { startsWith: 'Jobs ' } } } });
  await prisma.account.deleteMany({ where: { name: { startsWith: 'Jobs ' } } });
  await prisma.user.deleteMany({ where: { email: { endsWith: TAG } } });
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.$connect();
  await prisma.job.deleteMany({});
  await seedTwoWebsites();
});

describe('PostgresJobQueue — claim, retry and per-website concurrency', () => {
  it('keeps one job per idempotency key, because a repeated request is not new work', async () => {
    const key = `writing:${websiteA}:article-v3`;
    const first = await queue.enqueue({ websiteId: websiteA, kind: JobKind.WRITING, idempotencyKey: key });
    const second = await queue.enqueue({ websiteId: websiteA, kind: JobKind.WRITING, idempotencyKey: key });

    expect(second.id).toBe(first.id);
    expect(await prisma.job.count({ where: { idempotencyKey: key } })).toBe(1);
  });

  it('claims the oldest due job once, as RUNNING with one attempt recorded', async () => {
    const job = await queue.enqueue({
      websiteId: websiteA,
      kind: JobKind.RESEARCH,
      idempotencyKey: `research:${websiteA}:2026-11-29`,
    });

    const claimed = await queue.claim();

    expect(claimed?.id).toBe(job.id);
    expect(claimed?.status).toBe('RUNNING');
    expect(claimed?.attempts).toBe(1);
    expect(await queue.claim()).toBeNull();
  });

  it('leaves a job scheduled in the future alone until its time comes', async () => {
    const now = new Date();
    const later = new Date(now.getTime() + 60 * 60 * 1000);
    await queue.enqueue({
      websiteId: websiteA,
      kind: JobKind.RESEARCH,
      idempotencyKey: `research:${websiteA}:tomorrow`,
      runAt: later,
    });

    expect(await queue.claim(now)).toBeNull();
    expect((await queue.claim(new Date(later.getTime() + 1000)))?.kind).toBe('RESEARCH');
  });

  it('never runs two writing jobs for the same website at once, and keeps other sites and kinds free', async () => {
    const t0 = Date.now();
    const first = await queue.enqueue({
      websiteId: websiteA,
      kind: JobKind.WRITING,
      idempotencyKey: `writing:${websiteA}:one`,
      runAt: new Date(t0 - 3000),
    });
    const second = await queue.enqueue({
      websiteId: websiteA,
      kind: JobKind.WRITING,
      idempotencyKey: `writing:${websiteA}:two`,
      runAt: new Date(t0 - 2000),
    });
    const audit = await queue.enqueue({
      websiteId: websiteA,
      kind: JobKind.AUDIT,
      idempotencyKey: `audit:${websiteA}:2026-11-29`,
      runAt: new Date(t0 - 1000),
    });
    const otherSite = await queue.enqueue({
      websiteId: websiteB,
      kind: JobKind.WRITING,
      idempotencyKey: `writing:${websiteB}:one`,
      runAt: new Date(t0 - 500),
    });

    expect((await queue.claim())?.id).toBe(first.id);
    // Same website + same kind is blocked; the audit and the other site are not.
    expect((await queue.claim())?.id).toBe(audit.id);
    expect((await queue.claim())?.id).toBe(otherSite.id);
    expect(await queue.claim()).toBeNull();

    await queue.complete(first.id);
    expect((await queue.claim())?.id).toBe(second.id);
  });

  it('retries with exponential backoff and only then reports the failure as terminal', async () => {
    const job = await queue.enqueue({
      websiteId: websiteA,
      kind: JobKind.PUBLISHING,
      idempotencyKey: `publishing:${websiteA}:hash1`,
    });
    await prisma.job.update({ where: { id: job.id }, data: { maxAttempts: 2 } });

    const firstTry = await queue.claim();
    expect(firstTry?.attempts).toBe(1);
    const soft = await queue.fail(job.id, new Error('wordpress said 503'));
    expect(soft.terminal).toBe(false);
    expect(soft.job?.status).toBe('PENDING');
    expect(soft.job?.lastError).toBe('wordpress said 503');
    const backoff = (soft.job as Job).runAt.getTime() - Date.now();
    expect(backoff).toBeGreaterThan(BACKOFF_BASE_MS - 5_000);

    // Not claimable until the backoff deadline passes; then the second attempt doubles the wait.
    expect(await queue.claim()).toBeNull();
    const retry = await queue.claim((soft.job as Job).runAt);
    expect(retry?.attempts).toBe(2);

    const terminal = await queue.fail(job.id, new Error('wordpress said 401'));
    expect(terminal.terminal).toBe(true);
    expect(terminal.job?.status).toBe('FAILED');
    expect(await queue.claim(new Date(Date.now() + 24 * 60 * 60 * 1000))).toBeNull();
  });
});

describe('JobRunner — dispatch and terminal failures', () => {
  const runner = (handlers: JobHandler[]) => new JobRunner(queue, prisma, handlers, { pollMs: 0 });

  it('runs the handler registered for the job kind and completes the job', async () => {
    const seen: Job[] = [];
    const handler: JobHandler = {
      kind: JobKind.RESEARCH,
      handle: async (job) => {
        seen.push(job);
      },
    };
    const job = await queue.enqueue({
      websiteId: websiteA,
      kind: JobKind.RESEARCH,
      idempotencyKey: `research:${websiteA}:run`,
    });

    const result = await runner([handler]).drain();

    expect(result).toEqual({ processed: 1, failed: 0 });
    expect(seen.map((j) => j.id)).toEqual([job.id]);
    expect((await prisma.job.findUnique({ where: { id: job.id } }))?.status).toBe('DONE');
  });

  it('treats a kind with no handler as a failure, so silence never hides a broken queue', async () => {
    const job = await queue.enqueue({
      websiteId: websiteA,
      kind: JobKind.CAROUSEL,
      idempotencyKey: `carousel:${websiteA}:x`,
    });
    await prisma.job.update({ where: { id: job.id }, data: { maxAttempts: 1 } });

    const result = await runner([]).drain();

    expect(result).toEqual({ processed: 1, failed: 1 });
    const stored = await prisma.job.findUnique({ where: { id: job.id } });
    expect(stored?.status).toBe('FAILED');
    expect(stored?.lastError).toContain('no handler registered');
  });

  it('writes a FAILED activity row when the attempts are exhausted', async () => {
    const handler: JobHandler = {
      kind: JobKind.PUBLISHING,
      handle: async () => {
        throw new Error('wordpress said 403');
      },
    };
    const job = await queue.enqueue({
      websiteId: websiteA,
      kind: JobKind.PUBLISHING,
      idempotencyKey: `publishing:${websiteA}:hash1`,
    });
    await prisma.job.update({ where: { id: job.id }, data: { maxAttempts: 1 } });

    await runner([handler]).drain();

    const activities = await prisma.activityLog.findMany({ where: { websiteId: websiteA, kind: 'FAILED' } });
    expect(activities).toHaveLength(1);
    expect(activities[0].payload).toMatchObject({
      jobKind: 'PUBLISHING',
      idempotencyKey: `publishing:${websiteA}:hash1`,
      error: 'wordpress said 403',
    });
  });

  it('keeps a retryable failure out of the feed and leaves it claimable after the backoff', async () => {
    const handler: JobHandler = {
      kind: JobKind.PUBLISHING,
      handle: async () => {
        throw new Error('wordpress timed out');
      },
    };
    const job = await queue.enqueue({
      websiteId: websiteA,
      kind: JobKind.PUBLISHING,
      idempotencyKey: `publishing:${websiteA}:hash2`,
    });

    await runner([handler]).drain();

    expect((await prisma.job.findUnique({ where: { id: job.id } }))?.status).toBe('PENDING');
    expect(await prisma.activityLog.count({ where: { websiteId: websiteA, kind: 'FAILED' } })).toBe(0);
  });

  it('never processes the same job twice when a drain overlaps another', async () => {
    let handled = 0;
    const handler: JobHandler = {
      kind: JobKind.RESEARCH,
      handle: async () => {
        handled += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
    };
    await queue.enqueue({
      websiteId: websiteA,
      kind: JobKind.RESEARCH,
      idempotencyKey: `research:${websiteA}:overlap`,
    });
    const active = runner([handler]);

    const [first, second] = await Promise.all([active.drain(), active.drain()]);

    expect(handled).toBe(1);
    expect(first.processed + second.processed).toBe(1);
  });

  it('re-arms a terminally failed job and refuses a job that is not failed', async () => {
    const job = await queue.enqueue({
      websiteId: websiteA,
      kind: JobKind.WRITING,
      idempotencyKey: `writing:${websiteA}:retry`,
    });

    // PENDING is not a retryable state: resetting its attempts would hide a real attempt.
    await expect(queue.retry(job.id)).rejects.toMatchObject({ code: 'job_not_failed' });

    await prisma.job.update({
      where: { id: job.id },
      data: { status: 'FAILED', attempts: 3, lastError: 'article rejected' },
    });

    const revived = await queue.retry(job.id);

    expect(revived).toMatchObject({ id: job.id, status: 'PENDING', attempts: 0, lastError: null });
    expect(revived.runAt.getTime()).toBeLessThanOrEqual(Date.now());
  });
});
