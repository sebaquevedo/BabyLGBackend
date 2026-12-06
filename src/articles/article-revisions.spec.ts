import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ArticlesModule } from './articles.module.js';
import { PlanModule } from '../plan/plan.module.js';
import { ASSET_STORAGE } from '../assets/asset-storage.js';
import { FakeAssetStorage } from '../assets/providers/fake.asset-storage.js';
import { JOB_HANDLERS, JobRunner, type JobHandler } from '../jobs/job-runner.service.js';
import { JOB_QUEUE, writingKey, type JobQueue } from '../jobs/job-queue.js';
import {
  WORDPRESS_TRANSPORT,
  type WordPressPost,
  type WordPressPostInput,
  type WordPressTransport,
} from './wordpress.transport.js';
import { IMAGE_PROVIDER } from '../media/image-provider.js';
import { FakeImageProvider } from '../media/providers/fake.provider.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  ArticleStatus,
  JobKind,
  JobStatus,
  PlanItemStatus,
  Role,
} from '../prisma/generated/client.js';
import { PROMPT_VERSION, TEXT_PROVIDER } from '../text/text-provider.js';
import { FakeTextProvider } from '../text/providers/fake.provider.js';

/**
 * `POST /articles/:articleId/regenerate` and `GET /articles/:articleId/revisions`, over HTTP
 * against the real queue and the real database: the route enqueues the redraft under a revision
 * key, `JobRunner.drain()` claims it exactly as the app does, and the `writing` handler keeps the
 * body it replaces as an `ArticleRevision` before writing the new one.
 *
 * The provider seams are fakes on purpose — a test never spends model money — but nothing else is
 * mocked: the key shape, the plan-item status, the revision snapshot and the tenancy scoping are
 * the production ones.
 *
 * This file drains the queue, so it owns the `jobs` table for its run, exactly like
 * `article-generation.spec.ts` and `src/jobs/jobs.spec.ts`; `vitest.config.ts` sets
 * `fileParallelism: false` because a claim takes *any* due row.
 */
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret';
process.env.CREDENTIALS_ENCRYPTION_KEY ??= '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';

const TAG = '@revisions.test.citera.local';
const TZ = 'America/Santiago';

const SEED_BODY = '<p>Cuerpo de la primera generación, ya en revisión.</p>';

/**
 * The WordPress seam, faked: this slice never publishes, but the module's factory must not build the
 * real transport while a test runs. Returning a plausible post keeps the fake honest if a path ever
 * reaches it.
 */
class NoopWordPress implements WordPressTransport {
  async upsertPost(input: WordPressPostInput): Promise<WordPressPost> {
    return { id: 1, slug: input.slug, status: input.status, publishedAt: null };
  }

  /** See `RecordingWordPress`: this slice never publishes, so it never uploads a hero either. */
  uploadMedia(): Promise<never> {
    throw new Error('NoopWordPress does not upload media; see article-publishing.spec.ts');
  }
}

describe('ArticlesController — regenerate and revisions', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let runner: JobRunner;
  let queue: JobQueue;

  const text = new FakeTextProvider();
  const images = new FakeImageProvider();
  const storage = new FakeAssetStorage();
  const wordpress = new NoopWordPress();

  let owner: { id: string; email: string };
  let foreign: { id: string; email: string };

  let site: string;
  let foreignSite: string;

  /** Linked to a plan item but never redrafted: the empty list lives here. */
  let plainArticle: string;
  /** The article whose body a redraft replaces. */
  let regenArticle: string;
  let regenItem: string;
  /** Another account's article, addressed through a site the caller does own. */
  let foreignArticle: string;
  let foreignItem: string;
  /** No plan item: there is no writing key to build, so the route must refuse. */
  let orphanArticle: string;

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const bearer = (user: { id: string; email: string }): string =>
    'Bearer ' +
    String(
      jwt.sign({ sub: user.id, email: user.email, typ: 'access' }, {
        secret: process.env.JWT_ACCESS_SECRET,
      }),
    );

  const regenerateUrl = (websiteId: string, articleId: string): string =>
    `/api/v1/websites/${websiteId}/articles/${articleId}/regenerate`;

  const revisionsUrl = (websiteId: string, articleId: string): string =>
    `/api/v1/websites/${websiteId}/articles/${articleId}/revisions`;

  const detailUrl = (websiteId: string, articleId: string): string =>
    `/api/v1/websites/${websiteId}/articles/${articleId}`;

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
    // `pollMs: 0`: no timer, one drain per assertion, same claim and terminal-failure rule.
    runner = new JobRunner(queue, prisma, app.get<JobHandler[]>(JOB_HANDLERS), { pollMs: 0 });

    const ownerRow = await prisma.user.create({
      data: {
        email: `rev-owner-${stamp}${TAG}`,
        name: 'Revisions Owner',
        passwordHash: 'scrypt$x$y',
      },
    });
    const foreignRow = await prisma.user.create({
      data: {
        email: `rev-foreign-${stamp}${TAG}`,
        name: 'Revisions Foreign',
        passwordHash: 'scrypt$x$y',
      },
    });
    owner = { id: ownerRow.id, email: ownerRow.email };
    foreign = { id: foreignRow.id, email: foreignRow.email };

    const account = await prisma.account.create({ data: { name: `Rev account ${stamp}` } });
    const foreignAccount = await prisma.account.create({
      data: { name: `Rev other ${stamp}` },
    });
    await prisma.membership.create({
      data: { accountId: account.id, userId: owner.id, role: Role.OWNER },
    });
    await prisma.membership.create({
      data: { accountId: foreignAccount.id, userId: foreign.id, role: Role.OWNER },
    });

    const own = await prisma.website.create({
      data: { accountId: account.id, name: `Rev ${stamp}`, domain: `rev-${stamp}.cl`, timezone: TZ },
    });
    const other = await prisma.website.create({
      data: {
        accountId: foreignAccount.id,
        name: `Rev ajeno ${stamp}`,
        domain: `rev-ajeno-${stamp}.cl`,
        timezone: TZ,
      },
    });
    site = own.id;
    foreignSite = other.id;

    const item = async (
      websiteId: string,
      term: string,
      scheduledFor: string,
    ): Promise<string> => {
      const keyword = await prisma.keyword.create({ data: { websiteId, term } });
      const row = await prisma.contentPlanItem.create({
        data: {
          websiteId,
          title: `Regenerar ${term}`,
          scheduledFor: new Date(`${scheduledFor}T00:00:00.000Z`),
          keywordId: keyword.id,
        },
      });
      return row.id;
    };

    const plainItem = await item(site, `tema plano ${stamp}`, '2026-04-10');
    regenItem = await item(site, `tema regen ${stamp}`, '2026-04-11');
    foreignItem = await item(foreignSite, `tema ajeno ${stamp}`, '2026-04-12');

    const article = async (input: {
      websiteId: string;
      planItemId: string | null;
      slug: string;
      title: string;
      bodyHtml: string;
    }): Promise<string> => {
      const row = await prisma.article.create({
        data: {
          websiteId: input.websiteId,
          planItemId: input.planItemId,
          status: ArticleStatus.PENDING_REVIEW,
          title: input.title,
          slug: input.slug,
          bodyHtml: input.bodyHtml,
          model: 'stub-model',
          // The handler looks the article up by `(planItemId, promptVersion)`, so the seed carries
          // the version the fake provider reports: a redraft updates this row, never a second one.
          promptVersion: PROMPT_VERSION,
        },
      });
      return row.id;
    };

    plainArticle = await article({
      websiteId: site,
      planItemId: plainItem,
      slug: `rev-plano-${stamp}`,
      title: 'Nunca regenerado',
      bodyHtml: '<p>Este artículo conserva su primer cuerpo.</p>',
    });
    regenArticle = await article({
      websiteId: site,
      planItemId: regenItem,
      slug: `rev-semilla-${stamp}`,
      title: 'Artículo semilla',
      bodyHtml: SEED_BODY,
    });
    foreignArticle = await article({
      websiteId: foreignSite,
      planItemId: foreignItem,
      slug: `rev-ajeno-${stamp}`,
      title: 'Artículo ajeno',
      bodyHtml: '<p>Cuerpo ajeno.</p>',
    });
    orphanArticle = await article({
      websiteId: site,
      planItemId: null,
      slug: `rev-huerfano-${stamp}`,
      title: 'Artículo sin plan',
      bodyHtml: '<p>Sin ítem de plan no hay trabajo que reencolar.</p>',
    });
  });

  afterAll(async () => {
    // The jobs first: they hang off the website and the queue is global.
    await prisma.job.deleteMany({
      where: { website: { account: { name: { startsWith: `Rev ` } } } },
    });
    await prisma.account.deleteMany({ where: { name: { startsWith: `Rev ` } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: TAG } } });
    await prisma.$disconnect();
    await app.close();
  });

  it('answers an empty list for an article that was never redrafted', async () => {
    const res = await request(app.getHttpServer())
      .get(revisionsUrl(site, plainArticle))
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [] });
    expect(await prisma.articleRevision.count({ where: { articleId: plainArticle } })).toBe(0);
  });

  it('S2 enqueues the redraft under the revision key and marks the plan item queued', async () => {
    const res = await request(app.getHttpServer())
      .post(regenerateUrl(site, regenArticle))
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ articleId: regenArticle, jobId: expect.any(String) });

    const job = await prisma.job.findUniqueOrThrow({
      where: { idempotencyKey: writingKey(regenItem, `${PROMPT_VERSION}+rev1`) },
    });
    expect(job).toMatchObject({
      id: res.body.jobId,
      kind: JobKind.WRITING,
      status: JobStatus.PENDING,
      websiteId: site,
    });
    // The reason travels in the payload; it is what makes the handler snapshot the replaced body.
    expect(job.payload).toEqual({ planItemId: regenItem, reason: 'regenerate' });
    // The calendar shows the row as `queued` until a worker claims it.
    const planItem = await prisma.contentPlanItem.findUniqueOrThrow({ where: { id: regenItem } });
    expect(planItem.status).toBe(PlanItemStatus.QUEUED);
  });

  it('S2 treats a repeat before the job runs as the same work, not a second job', async () => {
    const first = await request(app.getHttpServer())
      .post(regenerateUrl(site, regenArticle))
      .set('Authorization', bearer(owner));
    const second = await request(app.getHttpServer())
      .post(regenerateUrl(site, regenArticle))
      .set('Authorization', bearer(owner));

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(second.body.jobId).toBe(first.body.jobId);
    expect(
      await prisma.job.count({
        where: { websiteId: site, idempotencyKey: { startsWith: writingKey(regenItem, '') } },
      }),
    ).toBe(1);
  });

  it('S2/S5 drains the redraft: a new body, one revision with the old one, and the trail over HTTP', async () => {
    const { processed } = await runner.drain();
    expect(processed).toBeGreaterThanOrEqual(1);

    const job = await prisma.job.findUniqueOrThrow({
      where: { idempotencyKey: writingKey(regenItem, `${PROMPT_VERSION}+rev1`) },
    });
    expect(job.status).toBe(JobStatus.DONE);

    const article = await prisma.article.findUniqueOrThrow({ where: { id: regenArticle } });
    expect(article.bodyHtml).not.toBe(SEED_BODY);
    expect(article.status).toBe(ArticleStatus.PENDING_REVIEW);
    // The redraft keeps the plan item: the article is still the one the calendar points at.
    expect(article.planItemId).toBe(regenItem);

    const revisions = await prisma.articleRevision.findMany({
      where: { articleId: regenArticle },
    });
    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toMatchObject({ bodyHtml: SEED_BODY, reason: 'regenerate' });

    const listed = await request(app.getHttpServer())
      .get(revisionsUrl(site, regenArticle))
      .set('Authorization', bearer(owner));
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual({
      data: [
        {
          id: revisions[0].id,
          reason: 'regenerate',
          bodyHtml: SEED_BODY,
          createdAt: expect.any(String),
        },
      ],
    });

    const detail = await request(app.getHttpServer())
      .get(detailUrl(site, regenArticle))
      .set('Authorization', bearer(owner));
    expect(detail.status).toBe(200);
    expect(detail.body.revisionCount).toBe(1);
    expect(detail.body.bodyHtml).toBe(article.bodyHtml);
  });

  it("S2 answers 404 for another account's article and for an id that never existed", async () => {
    const jobsBefore = await prisma.job.count({ where: { websiteId: site } });

    const foreignRegenerate = await request(app.getHttpServer())
      .post(regenerateUrl(site, foreignArticle))
      .set('Authorization', bearer(owner));
    expect(foreignRegenerate.status).toBe(404);
    expect(foreignRegenerate.body.code).toBe('article_not_found');

    const foreignRevisions = await request(app.getHttpServer())
      .get(revisionsUrl(site, foreignArticle))
      .set('Authorization', bearer(owner));
    expect(foreignRevisions.status).toBe(404);
    expect(foreignRevisions.body.code).toBe('article_not_found');

    const missingRegenerate = await request(app.getHttpServer())
      .post(regenerateUrl(site, 'art-no-existe'))
      .set('Authorization', bearer(owner));
    expect(missingRegenerate.status).toBe(404);
    expect(missingRegenerate.body.code).toBe('article_not_found');

    const missingRevisions = await request(app.getHttpServer())
      .get(revisionsUrl(site, 'art-no-existe'))
      .set('Authorization', bearer(owner));
    expect(missingRevisions.status).toBe(404);
    expect(missingRevisions.body.code).toBe('article_not_found');

    // A refused regenerate queues nothing.
    expect(await prisma.job.count({ where: { websiteId: site } })).toBe(jobsBefore);
    expect(
      await prisma.job.count({ where: { idempotencyKey: { startsWith: writingKey(foreignItem, '') } } }),
    ).toBe(0);
  });

  it('S2 refuses to regenerate an article with no plan item', async () => {
    const jobsBefore = await prisma.job.count({ where: { websiteId: site } });

    const res = await request(app.getHttpServer())
      .post(regenerateUrl(site, orphanArticle))
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('article_not_regenerable');
    expect(await prisma.job.count({ where: { websiteId: site } })).toBe(jobsBefore);

    const article = await prisma.article.findUniqueOrThrow({ where: { id: orphanArticle } });
    expect(article.bodyHtml).toBe('<p>Sin ítem de plan no hay trabajo que reencolar.</p>');
  });
});
