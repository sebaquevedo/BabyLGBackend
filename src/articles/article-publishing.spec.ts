import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ArticlesModule } from './articles.module.js';
import { PlanModule } from '../plan/plan.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ASSET_STORAGE } from '../assets/asset-storage.js';
import { AssetsService } from '../assets/assets.service.js';
import { FakeAssetStorage } from '../assets/providers/fake.asset-storage.js';
import { JOB_HANDLERS, JobRunner, type JobHandler } from '../jobs/job-runner.service.js';
import { JOB_QUEUE, type JobQueue } from '../jobs/job-queue.js';
import { encryptCredentials } from '../integrations/crypto.js';
import { articleContentHash } from './content-hash.js';
import {
  WORDPRESS_TRANSPORT,
  WordPressError,
  type WordPressMedia,
  type WordPressMediaInput,
  type WordPressPost,
  type WordPressPostInput,
  type WordPressTransport,
} from './wordpress.transport.js';
import {
  ArticleStatus,
  AssetKind,
  IntegrationKind,
  IntegrationStatus,
  JobKind,
  JobStatus,
  Role,
} from '../prisma/generated/client.js';

/**
 * `approve` and the `publish` enqueue, over HTTP against the real database.
 *
 * What is *not* here: the push itself. The route's whole job is to decide whether the work may be
 * queued and to answer 202 with the job that will do it, and every rule it owns is a decision about
 * state (approved or not, connected or not, same content or not), which is exactly what these cases
 * assert. Draining the `publishing` job is the next spec's business.
 */
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret';
// The credential envelope is real AES-GCM: the handler opens it with this key, so the test owns both
// halves instead of depending on whether the machine's `.env` happens to define one.
process.env.CREDENTIALS_ENCRYPTION_KEY ??= '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';

const TAG = '@article-publishing.test.citera.local';

/** The bytes of a hero as our storage hands them back: the site receives these, never a URL. */
const HERO_BYTES = Buffer.from('89504e470d0a1a0a', 'hex');

/**
 * The seam, faked: it records what the handler asked WordPress to do and answers with a post. No
 * test in this file reaches the network, which is the point of the transport being a token.
 */
class FakeWordPress implements WordPressTransport {
  readonly calls: WordPressPostInput[] = [];
  readonly mediaCalls: WordPressMediaInput[] = [];

  outcome: WordPressPost | Error = {
    id: 4242,
    slug: '',
    status: 'publish',
    publishedAt: new Date('2026-12-05T12:00:00.000Z'),
  };

  /** The attachment id a media upload answers with, or the failure it refuses with (S13c). */
  mediaOutcome: WordPressMedia | Error = { id: 9001 };

  reset(): void {
    this.calls.length = 0;
    this.mediaCalls.length = 0;
    this.mediaOutcome = { id: 9001 };
    this.outcome = {
      id: 4242,
      slug: '',
      status: 'publish',
      publishedAt: new Date('2026-12-05T12:00:00.000Z'),
    };
  }

  async upsertPost(input: WordPressPostInput): Promise<WordPressPost> {
    this.calls.push(input);
    if (this.outcome instanceof Error) throw this.outcome;
    return { ...this.outcome, slug: input.slug };
  }

  async uploadMedia(input: WordPressMediaInput): Promise<WordPressMedia> {
    this.mediaCalls.push(input);
    if (this.mediaOutcome instanceof Error) throw this.mediaOutcome;
    return this.mediaOutcome;
  }
}

describe('ArticlesController — approve and the publish enqueue', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let queue: JobQueue;
  let wordpress: FakeWordPress;
  let runner: JobRunner;
  let assets: AssetsService;

  /** The storage seam, faked: the hero bytes live in memory and are read back through `get` (S13d). */
  const storage = new FakeAssetStorage();

  let owner: { id: string; email: string };
  let foreign: { id: string; email: string };

  /** A connected site (transport A credentials on record). */
  let site: string;
  /** Another account's site: its article answers 404 like an id that never existed. */
  let foreignSite: string;
  /** An owned site with no WordPress integration at all. */
  let unconnectedSite: string;
  /** A connected site of its own, so the push cases never inherit the enqueue cases' queued jobs. */
  let pushSite: string;
  /** Connected, with `wpDefaults.defaultStatus = 'draft'`: the push lands but must not go live. */
  let draftSite: string;
  /** Connected, with `wpDefaults.featuredImage = false`: the site manages its own images (S13a). */
  let noHeroSite: string;
  /** Connected on record, disconnected by the time the job runs. */
  let staleSite: string;

  let draftArticle: string;
  let publishedArticle: string;
  let foreignArticle: string;

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const bearer = (user: { id: string; email: string }): string =>
    'Bearer ' +
    String(
      jwt.sign({ sub: user.id, email: user.email, typ: 'access' }, {
        secret: process.env.JWT_ACCESS_SECRET,
      }),
    );

  const url = (websiteId: string, articleId: string, action: string): string =>
    `/api/v1/websites/${websiteId}/articles/${articleId}/${action}`;

  const makeArticle = (
    websiteId: string,
    status: ArticleStatus,
    slug: string,
    title = `Artículo ${slug}`,
  ) =>
    prisma.article.create({
      data: {
        websiteId,
        status,
        title,
        slug,
        bodyHtml: `<p>Cuerpo de ${slug}</p>`,
        metaDescription: `Descripción de ${slug}`,
        model: 'glm-4.6',
        promptVersion: 'article-v3',
      },
    });

  const makeHero = (websiteId: string, alt = 'Faro al atardecer') =>
    assets.create({
      websiteId,
      kind: AssetKind.HERO,
      bytes: HERO_BYTES,
      mimeType: 'image/png',
      alt,
    });

  const giveHero = (articleId: string, assetId: string) =>
    prisma.article.update({ where: { id: articleId }, data: { heroAssetId: assetId } });

  beforeAll(async () => {
    wordpress = new FakeWordPress();

    const moduleRef = await Test.createTestingModule({
      imports: [PlanModule, ArticlesModule],
    })
      .overrideProvider(WORDPRESS_TRANSPORT)
      .useValue(wordpress)
      .overrideProvider(ASSET_STORAGE)
      .useValue(storage)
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
    assets = app.get(AssetsService);
    // `pollMs: 0`: no timer, one drain per assertion, same claim and same terminal-failure rule.
    runner = new JobRunner(queue, prisma, app.get<JobHandler[]>(JOB_HANDLERS), { pollMs: 0 });

    const ownerRow = await prisma.user.create({
      data: { email: `pub-owner-${stamp}${TAG}`, name: 'Pub Owner', passwordHash: 'scrypt$x$y' },
    });
    const foreignRow = await prisma.user.create({
      data: {
        email: `pub-foreign-${stamp}${TAG}`,
        name: 'Pub Foreign',
        passwordHash: 'scrypt$x$y',
      },
    });
    owner = { id: ownerRow.id, email: ownerRow.email };
    foreign = { id: foreignRow.id, email: foreignRow.email };

    const account = await prisma.account.create({ data: { name: `Pub account ${stamp}` } });
    const foreignAccount = await prisma.account.create({
      data: { name: `Pub account foreign ${stamp}` },
    });

    await prisma.membership.create({
      data: { accountId: account.id, userId: owner.id, role: Role.OWNER },
    });
    await prisma.membership.create({
      data: { accountId: foreignAccount.id, userId: foreign.id, role: Role.OWNER },
    });

    const makeSite = async (accountId: string, name: string): Promise<string> => {
      const website = await prisma.website.create({
        data: {
          accountId,
          name: `Pub ${name} ${stamp}`,
          domain: `pub-${name}-${stamp}.cl`,
          timezone: 'America/Santiago',
          autoPublish: false,
        },
      });
      return website.id;
    };

    site = await makeSite(account.id, 'conectado');
    unconnectedSite = await makeSite(account.id, 'sinintegrar');
    pushSite = await makeSite(account.id, 'push');
    draftSite = await makeSite(account.id, 'borrador');
    noHeroSite = await makeSite(account.id, 'sinimagen');
    staleSite = await makeSite(account.id, 'desconectado');
    foreignSite = await makeSite(foreignAccount.id, 'ajeno');

    const connect = async (websiteId: string, meta: Record<string, unknown>) =>
      prisma.integration.create({
        data: {
          websiteId,
          kind: IntegrationKind.WORDPRESS,
          status: IntegrationStatus.CONNECTED,
          // Transport A, sealed exactly the way `IntegrationsService` seals it.
          credentials: encryptCredentials(
            { mode: 'app-password', username: 'api-user', appPassword: 'api-pass' },
            process.env.CREDENTIALS_ENCRYPTION_KEY!,
          ),
          meta,
        },
      });

    // The route only has to see a `CONNECTED` row with credentials in it; the push cases below are
    // the ones that make the handler actually open the envelope.
    await connect(site, { url: `pub-${stamp}.cl` });
    await connect(pushSite, { url: `pub-push-${stamp}.cl` });
    await connect(draftSite, {
      url: `pub-draft-${stamp}.cl`,
      wpDefaults: { defaultStatus: 'draft' },
    });
    await connect(noHeroSite, {
      url: `pub-nohero-${stamp}.cl`,
      wpDefaults: { featuredImage: false },
    });
    await connect(staleSite, { url: `pub-stale-${stamp}.cl` });

    draftArticle = (await makeArticle(site, ArticleStatus.PENDING_REVIEW, `draft-${stamp}`)).id;
    publishedArticle = (await makeArticle(site, ArticleStatus.PUBLISHED, `live-${stamp}`)).id;
    foreignArticle = (await makeArticle(foreignSite, ArticleStatus.PENDING_REVIEW, `ajeno-${stamp}`))
      .id;
  });

  afterAll(async () => {
    await prisma.website.deleteMany({
      where: {
        id: {
          in: [site, unconnectedSite, pushSite, draftSite, noHeroSite, staleSite, foreignSite],
        },
      },
    });
    await prisma.user.deleteMany({ where: { email: { endsWith: TAG } } });
    await app.close();
  });

  it('approves a generated article and records who approved it and when', async () => {
    const response = await request(app.getHttpServer())
      .post(url(site, draftArticle, 'approve'))
      .set('Authorization', bearer(owner))
      .expect(200);

    expect(response.body.status).toBe('approved');
    expect(response.body.approvedById).toBe(owner.id);
    expect(response.body.approvedAt).toEqual(expect.any(String));

    const stored = await prisma.article.findUniqueOrThrow({ where: { id: draftArticle } });
    expect(stored.status).toBe(ArticleStatus.APPROVED);
    expect(stored.approvedById).toBe(owner.id);
    expect(stored.approvedAt).not.toBeNull();
  });

  it('refuses to approve an article that is no longer in review', async () => {
    const response = await request(app.getHttpServer())
      .post(url(site, publishedArticle, 'approve'))
      .set('Authorization', bearer(owner))
      .expect(409);

    expect(response.body.code).toBe('article_not_reviewable');

    // A refused approval leaves the row exactly as it was.
    const stored = await prisma.article.findUniqueOrThrow({ where: { id: publishedArticle } });
    expect(stored.status).toBe(ArticleStatus.PUBLISHED);
    expect(stored.approvedById).toBeNull();
  });

  it("answers 404 for another account's article and touches nothing", async () => {
    const response = await request(app.getHttpServer())
      .post(url(site, foreignArticle, 'approve'))
      .set('Authorization', bearer(owner))
      .expect(404);

    expect(response.body.code).toBe('article_not_found');
    const stored = await prisma.article.findUniqueOrThrow({ where: { id: foreignArticle } });
    expect(stored.status).toBe(ArticleStatus.PENDING_REVIEW);
  });

  it('refuses to publish an article nobody approved', async () => {
    const pending = await makeArticle(site, ArticleStatus.PENDING_REVIEW, `sinaprobar-${stamp}`);

    const response = await request(app.getHttpServer())
      .post(url(site, pending.id, 'publish'))
      .set('Authorization', bearer(owner))
      .expect(409);

    expect(response.body.code).toBe('article_not_approved');
    expect(await prisma.job.count({ where: { idempotencyKey: { startsWith: `publishing:${pending.id}:` } } })).toBe(0);
  });

  it('refuses to publish on a site with no connected integration', async () => {
    const approved = await makeArticle(
      unconnectedSite,
      ArticleStatus.APPROVED,
      `sinintegrar-${stamp}`,
    );

    const response = await request(app.getHttpServer())
      .post(url(unconnectedSite, approved.id, 'publish'))
      .set('Authorization', bearer(owner))
      .expect(409);

    expect(response.body.code).toBe('not_connected');
    expect(await prisma.job.count({ where: { websiteId: unconnectedSite } })).toBe(0);
  });

  it('enqueues the push under the contract key and answers 202 with the job', async () => {
    const approved = await makeArticle(site, ArticleStatus.APPROVED, `aprobar-${stamp}`);

    const response = await request(app.getHttpServer())
      .post(url(site, approved.id, 'publish'))
      .set('Authorization', bearer(owner))
      .expect(202);

    expect(response.body).toEqual({ articleId: approved.id, jobId: expect.any(String) });

    const expectedKey = `publishing:${approved.id}:${articleContentHash(approved)}`;
    const job = await prisma.job.findUniqueOrThrow({
      where: { idempotencyKey: expectedKey },
    });
    expect(job.id).toBe(response.body.jobId);
    expect(job.kind).toBe(JobKind.PUBLISHING);
    expect(job.status).toBe(JobStatus.PENDING);
    expect(job.payload).toEqual({ articleId: approved.id });
    // `autoPublish` is off: the request queued the push, it did not publish anything by itself.
    const stored = await prisma.article.findUniqueOrThrow({ where: { id: approved.id } });
    expect(stored.status).toBe(ArticleStatus.APPROVED);
    expect(stored.wpPostId).toBeNull();
  });

  it('treats a repeat as the same work instead of a second job', async () => {
    const approved = await makeArticle(site, ArticleStatus.APPROVED, `repetir-${stamp}`);
    const first = await request(app.getHttpServer())
      .post(url(site, approved.id, 'publish'))
      .set('Authorization', bearer(owner))
      .expect(202);

    const second = await request(app.getHttpServer())
      .post(url(site, approved.id, 'publish'))
      .set('Authorization', bearer(owner))
      .expect(202);

    expect(second.body.jobId).toBe(first.body.jobId);
    expect(
      await prisma.job.count({ where: { idempotencyKey: { startsWith: `publishing:${approved.id}:` } } }),
    ).toBe(1);
  });

  it('re-arms a terminally failed push instead of answering a dead job', async () => {
    const approved = await makeArticle(site, ArticleStatus.APPROVED, `rearmar-${stamp}`);
    const accepted = await request(app.getHttpServer())
      .post(url(site, approved.id, 'publish'))
      .set('Authorization', bearer(owner))
      .expect(202);

    // Drag the queued job to the state a failed push leaves behind.
    await prisma.job.update({
      where: { id: accepted.body.jobId },
      data: { status: JobStatus.FAILED, attempts: 3, lastError: 'wp_unreachable' },
    });

    const retried = await request(app.getHttpServer())
      .post(url(site, approved.id, 'publish'))
      .set('Authorization', bearer(owner))
      .expect(202);

    expect(retried.body.jobId).toBe(accepted.body.jobId);
    const job = await prisma.job.findUniqueOrThrow({ where: { id: accepted.body.jobId } });
    expect(job.status).toBe(JobStatus.PENDING);
    expect(job.attempts).toBe(0);
    expect(job.lastError).toBeNull();
  });

  describe('the publishing job', () => {
    beforeEach(async () => {
      // The enqueue cases above leave rows behind on purpose (asserting the row is the point). A
      // drain claims *any* due row, so these cases start from a queue holding only what they create.
      await prisma.job.deleteMany({
        where: {
          websiteId: {
            in: [site, unconnectedSite, pushSite, draftSite, noHeroSite, staleSite, foreignSite],
          },
        },
      });
      // Each case asserts the feed rows it causes, so it starts from a feed that holds none.
      await prisma.activityLog.deleteMany({
        where: {
          websiteId: {
            in: [site, unconnectedSite, pushSite, draftSite, noHeroSite, staleSite, foreignSite],
          },
        },
      });
      wordpress.reset();
    });

    it('pushes the approved article and records the post in the row and in the feed', async () => {
      const article = await makeArticle(pushSite, ArticleStatus.PENDING_REVIEW, `push-${stamp}`);
      await request(app.getHttpServer())
        .post(url(pushSite, article.id, 'approve'))
        .set('Authorization', bearer(owner))
        .expect(200);
      await request(app.getHttpServer())
        .post(url(pushSite, article.id, 'publish'))
        .set('Authorization', bearer(owner))
        .expect(202);

      const { processed, failed } = await runner.drain();
      expect(processed).toBe(1);
      expect(failed).toBe(0);

      // What WordPress was asked for: the article's own text, over transport A, as a live post.
      expect(wordpress.calls).toHaveLength(1);
      expect(wordpress.calls[0]).toMatchObject({
        credentials: {
          siteUrl: `pub-push-${stamp}.cl`,
          username: 'api-user',
          appPassword: 'api-pass',
        },
        title: article.title,
        slug: article.slug,
        contentHtml: article.bodyHtml,
        excerpt: article.metaDescription,
        status: 'publish',
      });

      const stored = await prisma.article.findUniqueOrThrow({ where: { id: article.id } });
      expect(stored.status).toBe(ArticleStatus.PUBLISHED);
      expect(stored.wpPostId).toBe(4242);
      expect(stored.publishedAt?.toISOString()).toBe('2026-12-05T12:00:00.000Z');

      // The feed row the Overview renders, with the provenance it documents for a human approval.
      const feed = await prisma.activityLog.findFirst({
        where: { websiteId: pushSite, kind: 'ARTICLE_PUBLISHED' },
        orderBy: { createdAt: 'desc' },
      });
      expect(feed?.payload).toMatchObject({
        articleId: article.id,
        status: 'published',
        wpPostId: 4242,
        model: 'glm-4.6',
        promptVersion: 'article-v3',
        revisionCount: 0,
        approvedBy: { id: owner.id, name: 'Pub Owner' },
      });
    });

    it('honours a draft default and does not claim the article went live', async () => {
      wordpress.outcome = { id: 5151, slug: '', status: 'draft', publishedAt: null };

      const article = await makeArticle(draftSite, ArticleStatus.APPROVED, `borrador-${stamp}`);
      await request(app.getHttpServer())
        .post(url(draftSite, article.id, 'publish'))
        .set('Authorization', bearer(owner))
        .expect(202);

      await runner.drain();

      expect(wordpress.calls[0]?.status).toBe('draft');
      const stored = await prisma.article.findUniqueOrThrow({ where: { id: article.id } });
      // The post id is recorded so a later publish updates that same post; the status is not a lie.
      expect(stored.wpPostId).toBe(5151);
      expect(stored.status).toBe(ArticleStatus.APPROVED);
      expect(stored.publishedAt).toBeNull();

      const feed = await prisma.activityLog.findFirst({
        where: { websiteId: draftSite, kind: 'ARTICLE_PUBLISHED' },
        orderBy: { createdAt: 'desc' },
      });
      expect(feed?.payload).toMatchObject({ status: 'draft', wpPostId: 5151 });
    });

    it('a rejected push leaves the article approved and names the reason in the feed', async () => {
      wordpress.outcome = new WordPressError(
        'wp_auth_failed',
        'wordpress rejected the application password (HTTP 401)',
        401,
      );

      const article = await makeArticle(pushSite, ArticleStatus.APPROVED, `rechazo-${stamp}`);
      await request(app.getHttpServer())
        .post(url(pushSite, article.id, 'publish'))
        .set('Authorization', bearer(owner))
        .expect(202);
      // One attempt allowed: the first failure is already terminal, which is the case the feed shows.
      await prisma.job.updateMany({
        where: { websiteId: pushSite, kind: JobKind.PUBLISHING, status: JobStatus.PENDING },
        data: { maxAttempts: 1 },
      });

      const { failed } = await runner.drain();
      expect(failed).toBe(1);

      const stored = await prisma.article.findUniqueOrThrow({ where: { id: article.id } });
      expect(stored.status).toBe(ArticleStatus.APPROVED);
      expect(stored.wpPostId).toBeNull();
      expect(stored.publishedAt).toBeNull();

      const job = await prisma.job.findFirstOrThrow({
        where: { websiteId: pushSite, kind: JobKind.PUBLISHING },
      });
      expect(job.status).toBe(JobStatus.FAILED);
      expect(job.lastError).toContain('wp_auth_failed');

      const failure = await prisma.activityLog.findFirst({
        where: { websiteId: pushSite, kind: 'FAILED' },
        orderBy: { createdAt: 'desc' },
      });
      expect(failure?.payload).toMatchObject({ jobKind: 'PUBLISHING' });
      expect((failure?.payload as { error?: string } | null)?.error ?? '').toContain(
        'wp_auth_failed',
      );
      // A rejected push is a failed attempt, never an `article_published` event.
      expect(
        await prisma.activityLog.count({
          where: { websiteId: pushSite, kind: 'ARTICLE_PUBLISHED' },
        }),
      ).toBe(0);
    });

    it('refuses the push when the site was disconnected before the job ran', async () => {
      const article = await makeArticle(staleSite, ArticleStatus.APPROVED, `desconectado-${stamp}`);
      await queue.enqueue({
        websiteId: staleSite,
        kind: JobKind.PUBLISHING,
        idempotencyKey: `publishing:${article.id}:${articleContentHash(article)}`,
        payload: { articleId: article.id },
      });
      await prisma.integration.deleteMany({ where: { websiteId: staleSite } });
      await prisma.job.updateMany({ where: { websiteId: staleSite }, data: { maxAttempts: 1 } });

      await runner.drain();

      // Nothing was sent: the handler refuses before it reads a credential it does not have.
      expect(wordpress.calls).toHaveLength(0);
      const failure = await prisma.activityLog.findFirst({
        where: { websiteId: staleSite, kind: 'FAILED' },
        orderBy: { createdAt: 'desc' },
      });
      expect((failure?.payload as { error?: string } | null)?.error ?? '').toContain(
        'not_connected',
      );

      const stored = await prisma.article.findUniqueOrThrow({ where: { id: article.id } });
      expect(stored.status).toBe(ArticleStatus.APPROVED);
      expect(stored.wpPostId).toBeNull();
    });

    it('S13a uploads the hero to the media library and sends it as the featured image', async () => {
      const hero = await makeHero(pushSite);
      const article = await makeArticle(pushSite, ArticleStatus.APPROVED, `heroe-${stamp}`);
      await giveHero(article.id, hero.id);

      await request(app.getHttpServer())
        .post(url(pushSite, article.id, 'publish'))
        .set('Authorization', bearer(owner))
        .expect(202);

      const { processed } = await runner.drain();
      expect(processed).toBe(1);

      // One upload, of the bytes our storage holds, named after the article — never a hotlinked URL.
      expect(wordpress.mediaCalls).toHaveLength(1);
      expect(wordpress.mediaCalls[0]).toMatchObject({
        credentials: {
          siteUrl: `pub-push-${stamp}.cl`,
          username: 'api-user',
          appPassword: 'api-pass',
        },
        contentType: 'image/png',
        filename: `${article.slug}.png`,
      });
      expect(wordpress.mediaCalls[0]?.bytes.equals(HERO_BYTES)).toBe(true);

      // The post carries the attachment id WordPress answered with, and it went out once.
      expect(wordpress.calls).toHaveLength(1);
      expect(wordpress.calls[0]?.featuredMedia).toBe(9001);

      const stored = await prisma.article.findUniqueOrThrow({ where: { id: article.id } });
      expect(stored.status).toBe(ArticleStatus.PUBLISHED);
      expect(stored.heroMediaId).toBe(9001);
      expect(stored.heroMediaAssetId).toBe(hero.id);

      const feed = await prisma.activityLog.findFirst({
        where: { websiteId: pushSite, kind: 'ARTICLE_PUBLISHED' },
        orderBy: { createdAt: 'desc' },
      });
      expect(feed?.payload).toMatchObject({ heroMedia: { ok: true, mediaId: 9001 } });
    });

    it('S13b republishing the same hero reuses the media item instead of uploading a second copy', async () => {
      const hero = await makeHero(pushSite);
      const article = await makeArticle(pushSite, ArticleStatus.APPROVED, `reuso-${stamp}`);
      await giveHero(article.id, hero.id);

      await request(app.getHttpServer())
        .post(url(pushSite, article.id, 'publish'))
        .set('Authorization', bearer(owner))
        .expect(202);
      await runner.drain();

      // The editor's save, which is what makes a republish new work (the key hashes the content).
      const edited = '<p>Cuerpo editado después de la primera publicación.</p>';
      await prisma.article.update({ where: { id: article.id }, data: { bodyHtml: edited } });

      await request(app.getHttpServer())
        .post(url(pushSite, article.id, 'publish'))
        .set('Authorization', bearer(owner))
        .expect(202);
      await runner.drain();

      // Two posts of the same article, but still one media item in the customer's library.
      expect(wordpress.calls).toHaveLength(2);
      expect(wordpress.calls[1]).toMatchObject({ contentHtml: edited, featuredMedia: 9001 });
      expect(wordpress.mediaCalls).toHaveLength(1);

      const stored = await prisma.article.findUniqueOrThrow({ where: { id: article.id } });
      expect(stored.heroMediaId).toBe(9001);
      expect(stored.heroMediaAssetId).toBe(hero.id);
    });

    it('S13a does no media work when the site turned the featured image off', async () => {
      const hero = await makeHero(noHeroSite);
      const article = await makeArticle(noHeroSite, ArticleStatus.APPROVED, `sinimagen-${stamp}`);
      await giveHero(article.id, hero.id);

      await request(app.getHttpServer())
        .post(url(noHeroSite, article.id, 'publish'))
        .set('Authorization', bearer(owner))
        .expect(202);

      const { processed } = await runner.drain();
      expect(processed).toBe(1);

      expect(wordpress.mediaCalls).toHaveLength(0);
      expect(wordpress.calls).toHaveLength(1);
      expect(wordpress.calls[0]?.featuredMedia).toBeUndefined();

      const stored = await prisma.article.findUniqueOrThrow({ where: { id: article.id } });
      expect(stored.status).toBe(ArticleStatus.PUBLISHED);
      expect(stored.heroMediaId).toBeNull();
      expect(stored.heroMediaAssetId).toBeNull();

      // The step never ran, so the feed says nothing about an image instead of claiming a failure.
      const feed = await prisma.activityLog.findFirst({
        where: { websiteId: noHeroSite, kind: 'ARTICLE_PUBLISHED' },
        orderBy: { createdAt: 'desc' },
      });
      expect(feed?.payload).toMatchObject({ heroMedia: null });
    });

    it('S13c publishes the post anyway when the upload fails, and names the reason in the feed', async () => {
      wordpress.mediaOutcome = new WordPressError(
        'wp_rejected',
        'wordpress rejected the request (HTTP 400)',
        400,
      );

      const hero = await makeHero(pushSite);
      const article = await makeArticle(pushSite, ArticleStatus.APPROVED, `sinheroe-${stamp}`);
      await giveHero(article.id, hero.id);

      await request(app.getHttpServer())
        .post(url(pushSite, article.id, 'publish'))
        .set('Authorization', bearer(owner))
        .expect(202);

      // An image is not worth an unpublished article: the job succeeds without one.
      const { processed, failed } = await runner.drain();
      expect(processed).toBe(1);
      expect(failed).toBe(0);

      expect(wordpress.mediaCalls).toHaveLength(1);
      expect(wordpress.calls).toHaveLength(1);
      expect(wordpress.calls[0]?.featuredMedia).toBeUndefined();

      const stored = await prisma.article.findUniqueOrThrow({ where: { id: article.id } });
      expect(stored.status).toBe(ArticleStatus.PUBLISHED);
      expect(stored.wpPostId).toBe(4242);
      expect(stored.heroMediaId).toBeNull();

      // …and the failure is not silent: a retry can still upload, because nothing was recorded.
      const feed = await prisma.activityLog.findFirst({
        where: { websiteId: pushSite, kind: 'ARTICLE_PUBLISHED' },
        orderBy: { createdAt: 'desc' },
      });
      expect(feed?.payload).toMatchObject({ heroMedia: { ok: false, code: 'wp_rejected' } });
    });
  });
});
