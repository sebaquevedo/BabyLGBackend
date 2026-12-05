import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ArticlesModule } from './articles.module.js';
import { PlanModule } from '../plan/plan.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  ArticleStatus,
  AssetKind,
  PlanItemStatus,
  Role,
} from '../prisma/generated/client.js';

/**
 * HTTP-level integration test, same shape as `plan.spec.ts`: guards, DTOs and the service run as
 * they do in production, against the real database, because the rules that matter here are SQL
 * rules — the site-scoped id lookup, the `createdAt` window in the site's timezone and the status
 * filter over the derived vocabulary.
 *
 * `PlanModule` is imported alongside `ArticlesModule` on purpose: `GET /articles/counts` lives on
 * `PlanController`, and the detail route's `:articleId` must never swallow it.
 */
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret';

const TAG = '@articles.test.citera.local';

/** Same site timezone the plan tests use; UTC-3 in March 2026 (DST ends on 2026-04-05). */
const TZ = 'America/Santiago';

/** The day every S3 article status is filed under, for the derivation test. */
const DAY = '2026-03-10';

/** The five raw statuses and the exact lowercase value S3 derives from each. */
const DERIVATION: [ArticleStatus, string][] = [
  [ArticleStatus.DRAFT, 'draft'],
  [ArticleStatus.PENDING_REVIEW, 'review'],
  [ArticleStatus.APPROVED, 'approved'],
  [ArticleStatus.PUBLISHED, 'published'],
  [ArticleStatus.FAILED, 'failed'],
];

describe('ArticlesController — the article list and detail of one website', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  let ownerA: { id: string; email: string };
  let foreign: { id: string; email: string };

  /** One article per raw status: the S3 derivation, the `status=` filter and the counters. */
  let statusSite: string;
  /** Rows on known instants around a day boundary in the site's timezone. */
  let daySite: string;
  /** The full article, its revisions and its hero asset. */
  let detailSite: string;
  /** `createdAt` order and the `id` tiebreak. */
  let orderSite: string;
  /** Another account's site: its article must answer 404 `article_not_found`. */
  let foreignSite: string;

  let derivedIds: Record<string, string>;
  let foreignArticle: string;
  let detailArticle: string;
  let detailAsset: string;
  let detailPlanItem: string;

  const bearer = (user: { id: string; email: string }): string =>
    'Bearer ' +
    String(
      jwt.sign({ sub: user.id, email: user.email, typ: 'access' }, {
        secret: process.env.JWT_ACCESS_SECRET,
      }),
    );

  const listUrl = (websiteId: string): string => `/api/v1/websites/${websiteId}/articles`;
  const detailUrl = (websiteId: string, articleId: string): string =>
    `${listUrl(websiteId)}/${articleId}`;
  const countsUrl = (websiteId: string): string => `${listUrl(websiteId)}/counts`;

  const storedCount = (websiteId: string): Promise<number> =>
    prisma.article.count({ where: { websiteId } });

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

    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const owner = await prisma.user.create({
      data: { email: `art-owner-${stamp}${TAG}`, name: 'Art Owner', passwordHash: 'scrypt$x$y' },
    });
    const foreignUser = await prisma.user.create({
      data: {
        email: `art-foreign-${stamp}${TAG}`,
        name: 'Art Foreign',
        passwordHash: 'scrypt$x$y',
      },
    });
    ownerA = { id: owner.id, email: owner.email };
    foreign = { id: foreignUser.id, email: foreignUser.email };

    const accountA = await prisma.account.create({ data: { name: `Art account A ${stamp}` } });
    const accountB = await prisma.account.create({ data: { name: `Art account B ${stamp}` } });

    await prisma.membership.create({
      data: { accountId: accountA.id, userId: ownerA.id, role: Role.OWNER },
    });
    await prisma.membership.create({
      data: { accountId: accountB.id, userId: foreign.id, role: Role.OWNER },
    });

    const makeSite = async (accountId: string, name: string): Promise<string> => {
      const site = await prisma.website.create({
        data: {
          accountId,
          name: `Art ${name} ${stamp}`,
          domain: `art-${name}-${stamp}.cl`,
          timezone: TZ,
        },
      });
      return site.id;
    };

    statusSite = await makeSite(accountA.id, 'estados');
    daySite = await makeSite(accountA.id, 'dias');
    detailSite = await makeSite(accountA.id, 'detalle');
    orderSite = await makeSite(accountA.id, 'orden');
    foreignSite = await makeSite(accountB.id, 'ajeno');

    // One article per raw status. Neither the title nor the slug can contain the raw enum, so the
    // "never the raw enum" assertion below can scan the whole payload. `createdAt` is explicit so
    // nothing depends on how fast the rows were inserted.
    derivedIds = {};
    let minute = 0;
    for (const [status, wire] of DERIVATION) {
      const article = await prisma.article.create({
        data: {
          websiteId: statusSite,
          status,
          title: `Artículo ${wire}`,
          slug: `estado-${wire}-${stamp}`,
          bodyHtml: `<p>Cuerpo ${wire}</p>`,
          model: 'glm-4.6',
          promptVersion: 'article-v3',
          createdAt: new Date(Date.parse(`${DAY}T0${minute++}:00:00.000Z`)),
        },
      });
      derivedIds[wire] = article.id;
    }

    // A plan item on the same site, so `counts.queued` is not trivially zero.
    await prisma.contentPlanItem.create({
      data: {
        websiteId: statusSite,
        scheduledFor: new Date(`${DAY}T00:00:00.000Z`),
        status: PlanItemStatus.QUEUED,
      },
    });

    // Day boundary in `TZ` (UTC-3): day 2026-03-10 is 03:00Z on the 10th to 03:00Z on the 11th.
    // `antes` is 23:00 on the 9th locally; `tarde` is 22:00 on the 10th locally, already the 11th
    // in UTC — the proof that the window follows the site and not the server.
    for (const [name, at] of [
      ['antes', '2026-03-10T02:00:00.000Z'],
      ['temprano', '2026-03-10T03:30:00.000Z'],
      ['tarde', '2026-03-11T01:00:00.000Z'],
      ['despues', '2026-03-11T04:00:00.000Z'],
    ] as const) {
      await prisma.article.create({
        data: {
          websiteId: daySite,
          title: `Día ${name}`,
          slug: `dia-${name}-${stamp}`,
          bodyHtml: '<p>cuerpo</p>',
          createdAt: new Date(at),
        },
      });
    }

    const planItem = await prisma.contentPlanItem.create({
      data: {
        websiteId: detailSite,
        scheduledFor: new Date(`${DAY}T00:00:00.000Z`),
        status: PlanItemStatus.PUBLISHED,
        title: 'Tema del detalle',
      },
    });
    detailPlanItem = planItem.id;

    const asset = await prisma.asset.create({
      data: {
        websiteId: detailSite,
        kind: AssetKind.HERO,
        url: `https://cdn.citera.local/hero-${stamp}.png`,
        meta: { provider: 'comfyui' },
      },
    });
    detailAsset = asset.id;

    const detail = await prisma.article.create({
      data: {
        websiteId: detailSite,
        planItemId: planItem.id,
        status: ArticleStatus.PUBLISHED,
        title: 'Detalle completo',
        slug: `detalle-completo-${stamp}`,
        bodyHtml: '<p>Cuerpo del artículo.</p><h2>Sección</h2><p>Más texto.</p>',
        metaTitle: 'Meta título',
        metaDescription: 'Meta descripción',
        jsonld: { '@context': 'https://schema.org', '@type': 'Article' },
        heroAssetId: asset.id,
        wordCount: 1234,
        model: 'glm-4.6',
        promptVersion: 'article-v3',
        approvedById: ownerA.id,
        approvedAt: new Date('2026-03-09T12:00:00.000Z'),
        wpPostId: 4321,
        publishedAt: new Date('2026-03-10T13:00:00.000Z'),
      },
    });
    detailArticle = detail.id;

    for (const reason of ['generated', 'improved', 'manual']) {
      await prisma.articleRevision.create({
        data: { articleId: detail.id, bodyHtml: `<p>${reason}</p>`, reason },
      });
    }

    // Same `createdAt` on two of them, so only the `id` tiebreak can order those two.
    for (const [id, at] of [
      ['art-order-a', '2026-03-10T10:00:00.000Z'],
      ['art-order-b', '2026-03-12T10:00:00.000Z'],
      ['art-order-c', '2026-03-12T10:00:00.000Z'],
    ] as const) {
      await prisma.article.create({
        data: {
          id,
          websiteId: orderSite,
          title: `Orden ${id}`,
          slug: `orden-${id}-${stamp}`,
          bodyHtml: '<p>cuerpo</p>',
          createdAt: new Date(at),
        },
      });
    }

    const foreignRow = await prisma.article.create({
      data: {
        websiteId: foreignSite,
        title: 'Ajeno',
        slug: `ajeno-${stamp}`,
        bodyHtml: '<p>No se toca.</p>',
      },
    });
    foreignArticle = foreignRow.id;
  });

  afterAll(async () => {
    await prisma.account.deleteMany({ where: { name: { startsWith: 'Art account ' } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: TAG } } });
    await prisma.$disconnect();
    await app.close();
  });

  it('S3 the list derives every raw ArticleStatus to its lowercase value and never leaks the enum', async () => {
    const res = await request(app.getHttpServer())
      .get(listUrl(statusSite))
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(200);

    const byTitle = Object.fromEntries(
      (res.body.data as { title: string; status: string }[]).map((row) => [row.title, row.status]),
    );
    const expected: Record<string, string> = {};
    for (const [, wire] of DERIVATION) expected[`Artículo ${wire}`] = wire;
    expect(byTitle).toEqual(expected);

    // "never the raw enum": only the five wire values appear as a status.
    const wires = DERIVATION.map(([, wire]) => wire);
    for (const row of res.body.data) expect(wires).toContain(row.status);
    expect(JSON.stringify(res.body)).not.toMatch(
      /DRAFT|PENDING_REVIEW|APPROVED|PUBLISHED|FAILED/,
    );
  });

  it('S2 the list answers `{ data }` with the frozen row shape, no bodyHtml, and provenance', async () => {
    const res = await request(app.getHttpServer())
      .get(listUrl(statusSite))
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['data']);
    expect(res.body.data).toHaveLength(DERIVATION.length);

    const row = res.body.data[0];
    expect(Object.keys(row).sort()).toEqual(
      [
        'createdAt',
        'heroAssetId',
        'id',
        'metaDescription',
        'metaTitle',
        'planItemId',
        'provenance',
        'publishedAt',
        'slug',
        'status',
        'title',
        'updatedAt',
        'wordCount',
        'wpPostId',
      ].sort(),
    );
    expect(row.bodyHtml).toBeUndefined();
    expect(row.provenance).toEqual({ model: 'glm-4.6', promptVersion: 'article-v3' });
    expect(row.createdAt).toEqual(expect.any(String));
    expect(row.updatedAt).toEqual(expect.any(String));
  });

  it('S2 `status=review` filters on the derived value and returns only PENDING_REVIEW rows', async () => {
    // Each fixture row was stored with one raw status; the filter names the derived value and must
    // still select exactly that row.
    for (const [raw, wire] of DERIVATION) {
      const res = await request(app.getHttpServer())
        .get(`${listUrl(statusSite)}?status=${wire}`)
        .set('Authorization', bearer(ownerA));

      expect(res.status).toBe(200);
      expect(res.body.data.map((row: { id: string; status: string }) => row.id)).toEqual([
        derivedIds[wire],
      ]);
      expect(res.body.data[0].status).toBe(wire);

      const stored = await prisma.article.findUniqueOrThrow({ where: { id: derivedIds[wire] } });
      expect(stored.status).toBe(raw);
    }
  });

  it('S2 an unknown `status` answers 400 article_status_invalid and stores nothing', async () => {
    const before = await storedCount(statusSite);

    for (const bad of ['pending_review', 'REVIEW', 'cualquiera']) {
      const res = await request(app.getHttpServer())
        .get(`${listUrl(statusSite)}?status=${bad}`)
        .set('Authorization', bearer(ownerA));

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('article_status_invalid');
      expect(res.body.message).toEqual(expect.any(String));
    }

    expect(await storedCount(statusSite)).toBe(before);
  });

  it('S2 `from`/`to` are days in the site timezone and exclude the instants outside them', async () => {
    const res = await request(app.getHttpServer())
      .get(`${listUrl(daySite)}?from=${DAY}&to=${DAY}`)
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(200);
    // 03:30Z and 01:00Z on the 11th are both inside 2026-03-10 in UTC-3; 02:00Z and 04:00Z of the
    // 11th are not. A UTC window would have swapped `temprano` out and `tarde` in. Sorted here, so
    // this assertion is about membership only; the order rule has its own test below.
    expect((res.body.data as { title: string }[]).map((row) => row.title).sort()).toEqual([
      'Día tarde',
      'Día temprano',
    ]);

    const wide = await request(app.getHttpServer())
      .get(`${listUrl(daySite)}?from=2026-03-09&to=2026-03-11`)
      .set('Authorization', bearer(ownerA));

    expect(wide.status).toBe(200);
    expect((wide.body.data as { title: string }[]).map((row) => row.title).sort()).toEqual([
      'Día antes',
      'Día despues',
      'Día tarde',
      'Día temprano',
    ]);
  });

  it('S2 the list is newest first by createdAt and breaks ties on id', async () => {
    const res = await request(app.getHttpServer())
      .get(listUrl(orderSite))
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(200);
    expect(res.body.data.map((row: { id: string }) => row.id)).toEqual([
      'art-order-c',
      'art-order-b',
      'art-order-a',
    ]);
  });

  it('S2 the detail answers the body, the jsonld and the revision count', async () => {
    const res = await request(app.getHttpServer())
      .get(detailUrl(detailSite, detailArticle))
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: detailArticle,
      status: 'published',
      title: 'Detalle completo',
      planItemId: detailPlanItem,
      bodyHtml: '<p>Cuerpo del artículo.</p><h2>Sección</h2><p>Más texto.</p>',
      jsonld: { '@context': 'https://schema.org', '@type': 'Article' },
      metaTitle: 'Meta título',
      metaDescription: 'Meta descripción',
      heroAssetId: detailAsset,
      wordCount: 1234,
      wpPostId: 4321,
      approvedById: ownerA.id,
      approvedAt: '2026-03-09T12:00:00.000Z',
      publishedAt: '2026-03-10T13:00:00.000Z',
      revisionCount: 3,
      provenance: { model: 'glm-4.6', promptVersion: 'article-v3' },
    });
    expect(Object.keys(res.body).sort()).toEqual(
      [
        'approvedAt',
        'approvedById',
        'bodyHtml',
        'createdAt',
        'heroAssetId',
        'id',
        'jsonld',
        'metaDescription',
        'metaTitle',
        'planItemId',
        'provenance',
        'publishedAt',
        'revisionCount',
        'slug',
        'status',
        'title',
        'updatedAt',
        'wordCount',
        'wpPostId',
      ].sort(),
    );
  });

  it('S2 the detail of an unknown or foreign article answers 404 article_not_found', async () => {
    // Another account's article, addressed through a site the caller does own: the cross-site
    // narrowing of the query is what answers 404, not the guard.
    const foreignRes = await request(app.getHttpServer())
      .get(detailUrl(statusSite, foreignArticle))
      .set('Authorization', bearer(ownerA));

    expect(foreignRes.status).toBe(404);
    expect(foreignRes.body.code).toBe('article_not_found');

    const unknownRes = await request(app.getHttpServer())
      .get(detailUrl(statusSite, 'cmneverexistingarticle0000'))
      .set('Authorization', bearer(ownerA));

    expect(unknownRes.status).toBe(404);
    expect(unknownRes.body.code).toBe('article_not_found');

    // The row is untouched by the rejected reads.
    const stored = await prisma.article.findUniqueOrThrow({ where: { id: foreignArticle } });
    expect(stored.websiteId).toBe(foreignSite);
    expect(stored.title).toBe('Ajeno');
  });

  it('S2 GET articles/counts still answers the plan counters and is never swallowed by :articleId', async () => {
    const res = await request(app.getHttpServer())
      .get(countsUrl(statusSite))
      .set('Authorization', bearer(ownerA));

    // `counts` is not an article id: if the detail route matched first this would be a 404.
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ review: 1, queued: 1 });
    expect((res.body as { code?: string }).code).toBeUndefined();
  });
});
