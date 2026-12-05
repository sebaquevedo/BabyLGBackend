import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ArticlesModule } from './articles.module.js';
import { PlanModule } from '../plan/plan.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { articleContentHash } from './content-hash.js';
import {
  ArticleStatus,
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

const TAG = '@article-publishing.test.citera.local';

describe('ArticlesController — approve and the publish enqueue', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  let owner: { id: string; email: string };
  let foreign: { id: string; email: string };

  /** A connected site (transport A credentials on record). */
  let site: string;
  /** Another account's site: its article answers 404 like an id that never existed. */
  let foreignSite: string;
  /** An owned site with no WordPress integration at all. */
  let unconnectedSite: string;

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

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [PlanModule, ArticlesModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    // Must precede `init()`: without the prefix every route 404s.
    app.setGlobalPrefix('api/v1');
    await app.init();

    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);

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
    foreignSite = await makeSite(foreignAccount.id, 'ajeno');

    // Transport A on record: the envelope is opaque to this spec, which never decrypts it — the
    // route only has to see a `CONNECTED` row with credentials in it.
    await prisma.integration.create({
      data: {
        websiteId: site,
        kind: IntegrationKind.WORDPRESS,
        status: IntegrationStatus.CONNECTED,
        credentials: 'sealed-envelope',
        meta: { url: `pub-${stamp}.cl` },
      },
    });

    draftArticle = (await makeArticle(site, ArticleStatus.PENDING_REVIEW, `draft-${stamp}`)).id;
    publishedArticle = (await makeArticle(site, ArticleStatus.PUBLISHED, `live-${stamp}`)).id;
    foreignArticle = (await makeArticle(foreignSite, ArticleStatus.PENDING_REVIEW, `ajeno-${stamp}`))
      .id;
  });

  afterAll(async () => {
    await prisma.website.deleteMany({ where: { id: { in: [site, unconnectedSite, foreignSite] } } });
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
});
