import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ArticlesModule } from './articles.module.js';
import { PlanModule } from '../plan/plan.module.js';
import { ASSET_STORAGE } from '../assets/asset-storage.js';
import { FakeAssetStorage } from '../assets/providers/fake.asset-storage.js';
import { JOB_HANDLERS, JobRunner, type JobHandler } from '../jobs/job-runner.service.js';
import { JOB_QUEUE, type JobQueue } from '../jobs/job-queue.js';
import { encryptCredentials } from '../integrations/crypto.js';
import {
  WORDPRESS_TRANSPORT,
  type WordPressPost,
  type WordPressPostInput,
  type WordPressTransport,
} from './wordpress.transport.js';
import {
  IMAGE_PROVIDER,
  type ImageProvider,
  type ImageSpec,
  type RenderedImage,
} from '../media/image-provider.js';
import { FakeImageProvider } from '../media/providers/fake.provider.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  ArticleStatus,
  AssetKind,
  IntegrationKind,
  IntegrationStatus,
  JobKind,
  JobStatus,
  PlanItemStatus,
  Role,
} from '../prisma/generated/client.js';
import {
  PROMPT_VERSION,
  TEXT_PROVIDER,
  type ArticleBrief,
  type GeneratedText,
  type TextProvider,
} from '../text/text-provider.js';
import { FakeTextProvider } from '../text/providers/fake.provider.js';
import { ARTICLE_WORD_RANGE } from './article-writing.handler.js';

/**
 * The publisher's generation pipeline, end to end over HTTP plus the real queue and the real
 * database: `POST /plan/:itemId/generate` enqueues, `JobRunner.drain()` claims exactly as the app
 * does, and the `writing` handler writes the article, the hero asset and the activity row.
 *
 * Providers are stubs on purpose — the text and image seams exist precisely so a test never spends
 * model money — but nothing else is mocked: the validation pass, the asset ordering, the tenancy
 * scoping and the job states are the production ones.
 *
 * This file drains the queue, so it is one of the two owners of the `jobs` table along with
 * `src/jobs/jobs.spec.ts`; `vitest.config.ts` runs spec files one at a time (`fileParallelism:
 * false`) because a claim takes *any* due row, and two files claiming at once would steal each
 * other's work.
 */
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret';
process.env.CREDENTIALS_ENCRYPTION_KEY ??= '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';

const TAG = '@generation.test.citera.local';
const TZ = 'America/Santiago';

/** Records what the handler sent to the model seam and can be told to answer with a bad draft. */
class ScriptedTextProvider implements TextProvider {
  readonly name = 'fake' as const;
  readonly calls: ArticleBrief[] = [];
  /** Replaces the draft of the next calls; the validation pass decides what happens with it. */
  override?: (brief: ArticleBrief) => unknown;
  private readonly fake = new FakeTextProvider();

  async generate(brief: ArticleBrief): Promise<GeneratedText> {
    this.calls.push(brief);
    const base = await this.fake.generate(brief);
    return {
      raw: this.override ? this.override(brief) : base.raw,
      model: 'stub-model',
      promptVersion: PROMPT_VERSION,
    };
  }
}

/** Counts renders, which is how the "validate before you pay for an image" rule is asserted. */
class CountingImageProvider implements ImageProvider {
  readonly name = 'fake' as const;
  readonly renders: ImageSpec[] = [];
  private readonly fake = new FakeImageProvider();

  async render(spec: ImageSpec): Promise<RenderedImage> {
    this.renders.push(spec);
    return this.fake.render(spec);
  }
}

/**
 * The WordPress seam, faked: the `autoPublish` rule ends in a push, and a push in a test must never
 * reach a site. It records the posts it was asked for so the assertion can name them.
 */
class RecordingWordPress implements WordPressTransport {
  readonly calls: WordPressPostInput[] = [];

  async upsertPost(input: WordPressPostInput): Promise<WordPressPost> {
    this.calls.push(input);
    return {
      id: 7001,
      slug: input.slug,
      status: input.status,
      publishedAt: input.status === 'publish' ? new Date('2026-12-05T12:00:00.000Z') : null,
    };
  }

  /**
   * Not part of this spec: it exercises the writing pipeline, and a hero only reaches the site in
   * `article-publishing.spec.ts`. Throwing (instead of answering an id) keeps the double honest if a
   * path ever starts uploading here, rather than letting a publish claim a media item nobody made.
   */
  uploadMedia(): Promise<never> {
    throw new Error('RecordingWordPress does not upload media; see article-publishing.spec.ts');
  }
}

describe('POST /plan/:itemId/generate — the writing pipeline of one website', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let runner: JobRunner;
  let queue: JobQueue;

  const text = new ScriptedTextProvider();
  const images = new CountingImageProvider();
  const storage = new FakeAssetStorage();
  const wordpress = new RecordingWordPress();

  let owner: { id: string; email: string };
  let foreign: { id: string; email: string };

  let site: string;
  let foreignSite: string;
  /** The one site with `autoPublish` on: the push is part of its pipeline. */
  let autoSite: string;

  /** Item with a keyword: the happy path, the idempotency rule and the 409. */
  let happyItem: string;
  /** Title but no keyword: the brief falls back to the title. */
  let titledItem: string;
  /** Neither keyword nor title: nothing to write about. */
  let emptyItem: string;
  /** The provider answers a draft the validation pass rejects. */
  let invalidItem: string;
  /** Same, with a single attempt allowed, so the failure is terminal. */
  let terminalItem: string;
  /** An article already exists for this item at the current prompt version. */
  let retryItem: string;
  /** Terminal failure already recorded, then asked to generate again. */
  let reusedItem: string;
  /** Another account's item: every tenancy assertion targets it. */
  let foreignItem: string;
  /** Item of the `autoPublish` site. */
  let autoItem: string;

  const bearer = (user: { id: string; email: string }): string =>
    'Bearer ' +
    String(
      jwt.sign({ sub: user.id, email: user.email, typ: 'access' }, {
        secret: process.env.JWT_ACCESS_SECRET,
      }),
    );

  const generateUrl = (websiteId: string, itemId: string): string =>
    `/api/v1/websites/${websiteId}/plan/${itemId}/generate`;

  const jobOf = (itemId: string) =>
    prisma.job.findUnique({ where: { idempotencyKey: `writing:${itemId}:${PROMPT_VERSION}` } });

  const articlesOf = (itemId: string) => prisma.article.findMany({ where: { planItemId: itemId } });

  const itemStatus = async (itemId: string): Promise<PlanItemStatus> =>
    (await prisma.contentPlanItem.findUniqueOrThrow({ where: { id: itemId } })).status;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [PlanModule, ArticlesModule] })
      .overrideProvider(TEXT_PROVIDER)
      .useValue(text)
      .overrideProvider(IMAGE_PROVIDER)
      .useValue(images)
      .overrideProvider(ASSET_STORAGE)
      .useValue(storage)
      .overrideProvider(WORDPRESS_TRANSPORT)
      .useValue(wordpress)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    // Must precede `init()`: without the prefix every route 404s.
    app.setGlobalPrefix('api/v1');
    await app.init();

    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    queue = app.get<JobQueue>(JOB_QUEUE);

    // Built here instead of letting `AppModule` own it: `pollMs: 0` means no timer, and the test
    // drives one drain per assertion. Same claim, same handlers, same terminal-failure rule.
    runner = new JobRunner(queue, prisma, app.get<JobHandler[]>(JOB_HANDLERS), { pollMs: 0 });

    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const ownerUser = await prisma.user.create({
      data: {
        email: `gen-owner-${stamp}${TAG}`,
        name: 'Generation Owner',
        passwordHash: 'scrypt$x$y',
      },
    });
    const foreignUser = await prisma.user.create({
      data: {
        email: `gen-foreign-${stamp}${TAG}`,
        name: 'Generation Foreign',
        passwordHash: 'scrypt$x$y',
      },
    });
    owner = { id: ownerUser.id, email: ownerUser.email };
    foreign = { id: foreignUser.id, email: foreignUser.email };

    const accountA = await prisma.account.create({ data: { name: `Generation ${stamp}` } });
    const accountB = await prisma.account.create({ data: { name: `Generation other ${stamp}` } });
    await prisma.membership.create({
      data: { accountId: accountA.id, userId: owner.id, role: Role.OWNER },
    });
    await prisma.membership.create({
      data: { accountId: accountB.id, userId: foreign.id, role: Role.OWNER },
    });

    const own = await prisma.website.create({
      // `autoPublish` stays at its default `false`: S7's review gate is what this slice produces.
      data: { accountId: accountA.id, name: 'Generation', domain: `gen-${stamp}.cl`, timezone: TZ },
    });
    const other = await prisma.website.create({
      data: {
        accountId: accountB.id,
        name: 'Generation ajeno',
        domain: `gen-ajeno-${stamp}.cl`,
        timezone: TZ,
      },
    });
    site = own.id;
    foreignSite = other.id;

    // S7's other branch: a site that publishes without a human. It needs a connected integration,
    // because that is what the enqueued push reads its credentials from.
    const auto = await prisma.website.create({
      data: {
        accountId: accountA.id,
        name: 'Generation auto',
        domain: `gen-auto-${stamp}.cl`,
        timezone: TZ,
        autoPublish: true,
      },
    });
    autoSite = auto.id;
    await prisma.integration.create({
      data: {
        websiteId: autoSite,
        kind: IntegrationKind.WORDPRESS,
        status: IntegrationStatus.CONNECTED,
        credentials: encryptCredentials(
          { mode: 'app-password', username: 'api-user', appPassword: 'api-pass' },
          process.env.CREDENTIALS_ENCRYPTION_KEY!,
        ),
        meta: { url: `gen-auto-${stamp}.cl` },
      },
    });

    const item = async (
      websiteId: string,
      title: string | null,
      term: string | null,
      scheduledFor = '2026-03-10',
    ): Promise<string> => {
      const keyword = term
        ? await prisma.keyword.create({ data: { websiteId, term } })
        : null;
      const row = await prisma.contentPlanItem.create({
        data: {
          websiteId,
          title,
          scheduledFor: new Date(`${scheduledFor}T00:00:00.000Z`),
          keywordId: keyword?.id ?? null,
        },
      });
      return row.id;
    };

    happyItem = await item(site, 'Feliz', `tema feliz ${stamp}`);
    titledItem = await item(site, `Tema sin keyword ${stamp}`, null, '2026-03-11');
    emptyItem = await item(site, null, null, '2026-03-12');
    invalidItem = await item(site, 'Inválido', `tema invalido ${stamp}`, '2026-03-13');
    terminalItem = await item(site, 'Terminal', `tema terminal ${stamp}`, '2026-03-14');
    retryItem = await item(site, 'Reintento', `tema reintento ${stamp}`, '2026-03-15');
    reusedItem = await item(site, 'Reusado', `tema reusado ${stamp}`, '2026-03-16');
    foreignItem = await item(foreignSite, 'Ajeno', `tema ajeno ${stamp}`, '2026-03-17');
    autoItem = await item(autoSite, 'Auto', `tema auto ${stamp}`, '2026-03-18');
  });

  beforeEach(() => {
    text.calls.length = 0;
    text.override = undefined;
    images.renders.length = 0;
    wordpress.calls.length = 0;
  });

  afterAll(async () => {
    await prisma.job.deleteMany({ where: { website: { account: { name: { startsWith: 'Generation' } } } } });
    await prisma.account.deleteMany({ where: { name: { startsWith: 'Generation' } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: TAG } } });
    await prisma.$disconnect();
    await app.close();
  });

  it('S2 answers 202 and queues one writing job under the contract key', async () => {
    const res = await request(app.getHttpServer())
      .post(generateUrl(site, happyItem))
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ planItemId: happyItem, jobId: expect.any(String) });

    const job = await jobOf(happyItem);
    expect(job).toMatchObject({
      id: res.body.jobId,
      kind: JobKind.WRITING,
      status: JobStatus.PENDING,
      websiteId: site,
    });
    expect(job?.payload).toEqual({ planItemId: happyItem });
    // The row is waiting for a worker, which is what `planStatus: 'queued'` means.
    expect(await itemStatus(happyItem)).toBe(PlanItemStatus.QUEUED);
  });

  it('S2 keeps a second request idempotent instead of queueing the same work twice', async () => {
    const first = await request(app.getHttpServer())
      .post(generateUrl(site, titledItem))
      .set('Authorization', bearer(owner));
    // A worker claimed it: the row is `WRITING` and the route must not drag it back to `queued`.
    await prisma.contentPlanItem.update({
      where: { id: titledItem },
      data: { status: PlanItemStatus.WRITING },
    });

    const second = await request(app.getHttpServer())
      .post(generateUrl(site, titledItem))
      .set('Authorization', bearer(owner));

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(second.body.jobId).toBe(first.body.jobId);
    expect(
      await prisma.job.count({
        where: { websiteId: site, idempotencyKey: { startsWith: `writing:${titledItem}:` } },
      }),
    ).toBe(1);
    expect(await itemStatus(titledItem)).toBe(PlanItemStatus.WRITING);

    // This test owns the route rule, not the work: drop the row so the next test's drain cannot pick
    // it up and leave `titledItem` without a job to enqueue.
    await prisma.job.deleteMany({
      where: { idempotencyKey: { startsWith: `writing:${titledItem}:` } },
    });
    await prisma.contentPlanItem.update({
      where: { id: titledItem },
      data: { status: PlanItemStatus.QUEUED },
    });
  });

  it("S2 answers 404 for another site's plan item and enqueues nothing", async () => {
    const res = await request(app.getHttpServer())
      .post(generateUrl(site, foreignItem))
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('plan_item_not_found');
    expect(await jobOf(foreignItem)).toBeNull();
  });

  it('S5 refuses a plan item with neither keyword nor title before spending a generation', async () => {
    const res = await request(app.getHttpServer())
      .post(generateUrl(site, emptyItem))
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('plan_item_brief_missing');
    expect(await jobOf(emptyItem)).toBeNull();
  });

  it('S2/S6/S7 drains the job into an article awaiting review, with its hero stored', async () => {
    const queued = await request(app.getHttpServer())
      .post(generateUrl(site, happyItem))
      .set('Authorization', bearer(owner));
    expect(queued.status).toBe(202);

    const { processed } = await runner.drain();
    expect(processed).toBeGreaterThanOrEqual(1);

    const job = await jobOf(happyItem);
    expect(job?.status).toBe(JobStatus.DONE);

    const [article] = await articlesOf(happyItem);
    expect(article).toMatchObject({
      status: ArticleStatus.PENDING_REVIEW,
      model: 'stub-model',
      promptVersion: PROMPT_VERSION,
      websiteId: site,
    });
    expect(article.wordCount).toBeGreaterThanOrEqual(ARTICLE_WORD_RANGE.minWords);
    expect(article.wordCount).toBeLessThanOrEqual(ARTICLE_WORD_RANGE.maxWords);

    // The hero is the stored asset the article points at, with its provenance (S6).
    expect(article.heroAssetId).not.toBeNull();
    const asset = await prisma.asset.findUniqueOrThrow({ where: { id: article.heroAssetId! } });
    expect(asset.kind).toBe(AssetKind.HERO);
    expect(asset.meta).toMatchObject({
      provider: 'fake',
      model: 'fake-deterministic',
      width: 1344,
      height: 768,
    });
    expect(storage.puts.size).toBeGreaterThanOrEqual(1);

    // READY is what the calendar derives to `review`.
    expect(await itemStatus(happyItem)).toBe(PlanItemStatus.READY);

    const activity = await prisma.activityLog.findFirstOrThrow({
      where: { websiteId: site, kind: 'ARTICLE_DRAFTED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(activity.payload).toMatchObject({
      title: article.title,
      model: 'stub-model',
      promptVersion: PROMPT_VERSION,
      status: 'review',
    });
  });

  it('S4/S5 uses the plan title as the target keyword when the item has no keyword', async () => {
    await request(app.getHttpServer())
      .post(generateUrl(site, titledItem))
      .set('Authorization', bearer(owner));
    await runner.drain();

    expect(text.calls.at(-1)).toBeDefined();
    // The brief is the plan item's title verbatim, and the range is the documented one.
    const brief = text.calls.at(-1)!;
    expect(brief.targetKeyword.startsWith('Tema sin keyword')).toBe(true);
    expect(brief).toMatchObject({
      minWords: ARTICLE_WORD_RANGE.minWords,
      maxWords: ARTICLE_WORD_RANGE.maxWords,
      language: 'es',
    });
    expect(await articlesOf(titledItem)).toHaveLength(1);
  });

  it('S5 rejects a bad draft before the hero is rendered and keeps the item writing', async () => {
    text.override = () => ({ title: 'Malo', slug: 'malo', headings: [], bodyHtml: '<p>corto</p>' });

    await request(app.getHttpServer())
      .post(generateUrl(site, invalidItem))
      .set('Authorization', bearer(owner));
    const { failed } = await runner.drain();

    expect(failed).toBeGreaterThanOrEqual(1);
    expect(await articlesOf(invalidItem)).toEqual([]);
    // Nothing was rendered and nothing was stored: validation runs before the image call.
    expect(images.renders).toEqual([]);
    // One attempt of three: the row keeps `writing` (a retry is still coming) and the job re-arms.
    const job = await jobOf(invalidItem);
    expect(job?.status).toBe(JobStatus.PENDING);
    expect(job?.attempts).toBe(1);
    expect(job?.lastError).toContain('article rejected');
    expect(await itemStatus(invalidItem)).toBe(PlanItemStatus.WRITING);
  });

  it('S1/S5 turns the item failed on the terminal attempt and records the FAILED activity', async () => {
    text.override = () => ({ title: 'Malo', slug: 'malo', headings: [], bodyHtml: '<p>corto</p>' });
    await request(app.getHttpServer())
      .post(generateUrl(site, terminalItem))
      .set('Authorization', bearer(owner));
    // One attempt allowed: the first failure is already terminal.
    await prisma.job.updateMany({
      where: { idempotencyKey: `writing:${terminalItem}:${PROMPT_VERSION}` },
      data: { maxAttempts: 1 },
    });

    await runner.drain();

    expect(await articlesOf(terminalItem)).toEqual([]);
    expect((await jobOf(terminalItem))?.status).toBe(JobStatus.FAILED);
    expect(await itemStatus(terminalItem)).toBe(PlanItemStatus.FAILED);
    const failure = await prisma.activityLog.findFirst({
      where: { websiteId: site, kind: 'FAILED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(failure?.payload).toMatchObject({ jobKind: 'WRITING' });
  });

  it('S2 re-arms a terminally failed generation instead of answering a dead end', async () => {
    const key = `writing:${reusedItem}:${PROMPT_VERSION}`;
    await prisma.job.create({
      data: {
        websiteId: site,
        kind: JobKind.WRITING,
        idempotencyKey: key,
        status: JobStatus.FAILED,
        attempts: 3,
        lastError: 'article_invalid',
        payload: { planItemId: reusedItem },
      },
    });

    const res = await request(app.getHttpServer())
      .post(generateUrl(site, reusedItem))
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(202);
    const job = await prisma.job.findUniqueOrThrow({ where: { idempotencyKey: key } });
    expect(job).toMatchObject({
      id: res.body.jobId,
      status: JobStatus.PENDING,
      attempts: 0,
      lastError: null,
    });
    expect(await itemStatus(reusedItem)).toBe(PlanItemStatus.QUEUED);
  });

  it('S2 refuses a generate whose writing job already finished', async () => {
    await request(app.getHttpServer())
      .post(generateUrl(site, reusedItem))
      .set('Authorization', bearer(owner));
    await runner.drain();
    expect((await jobOf(reusedItem))?.status).toBe(JobStatus.DONE);

    const again = await request(app.getHttpServer())
      .post(generateUrl(site, reusedItem))
      .set('Authorization', bearer(owner));

    expect(again.status).toBe(409);
    expect(again.body.code).toBe('writing_already_done');
    // The finished article is untouched: this route never rewrites what a review already holds.
    expect(await articlesOf(reusedItem)).toHaveLength(1);
  });

  it('S5/S6 updates the article of a retried job instead of creating a second one', async () => {
    const existing = await prisma.article.create({
      data: {
        websiteId: site,
        planItemId: retryItem,
        status: ArticleStatus.DRAFT,
        title: 'Borrador previo',
        slug: 'tema-reintento-previo',
        bodyHtml: '<p>borrador de un intento anterior</p>',
        promptVersion: PROMPT_VERSION,
      },
    });

    await request(app.getHttpServer())
      .post(generateUrl(site, retryItem))
      .set('Authorization', bearer(owner));
    await runner.drain();

    const rows = await articlesOf(retryItem);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(existing.id);
    expect(rows[0].status).toBe(ArticleStatus.PENDING_REVIEW);
    expect(rows[0].bodyHtml).not.toBe('<p>borrador de un intento anterior</p>');
    expect(rows[0].heroAssetId).not.toBeNull();
  });

  it('S7 autoPublish approves the draft itself and pushes it without a human', async () => {
    const accepted = await request(app.getHttpServer())
      .post(generateUrl(autoSite, autoItem))
      .set('Authorization', bearer(owner));
    expect(accepted.status).toBe(202);

    // One drain runs both jobs: the writing, and the publishing it enqueued on the way out.
    await runner.drain();

    const [article] = await articlesOf(autoItem);
    expect(article.status).toBe(ArticleStatus.PUBLISHED);
    expect(article.wpPostId).toBe(7001);
    expect(article.publishedAt).not.toBeNull();
    // Approved by the queue, not by a person: the contract's feed documents `approvedBy: null` for
    // exactly this case, and `approvedAt` still records when.
    expect(article.approvedById).toBeNull();
    expect(article.approvedAt).not.toBeNull();

    expect(wordpress.calls).toHaveLength(1);
    expect(wordpress.calls[0]).toMatchObject({
      slug: article.slug,
      contentHtml: article.bodyHtml,
      status: 'publish',
    });

    const feed = await prisma.activityLog.findFirst({
      where: { websiteId: autoSite, kind: 'ARTICLE_PUBLISHED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(feed?.payload).toMatchObject({ status: 'published', approvedBy: null });
  });
});
