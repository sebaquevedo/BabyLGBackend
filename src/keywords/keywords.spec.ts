import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { KeywordsModule } from './keywords.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { KeywordSource, Role } from '../prisma/generated/client.js';

/**
 * HTTP-level integration test, same shape as `publishing.spec.ts`: guards, DTOs and the service
 * run exactly as they do in production, against the real database, because the two rules that
 * matter here — the `(websiteId, term)` uniqueness and the cross-site 404 — only exist in SQL.
 *
 * `main.ts`-parity wiring (the global ValidationPipe and the `/api/v1` prefix) is applied here
 * because it lives in `main.ts`, not in any module.
 */
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret';

const TAG = '@kw.test.citera.local';

describe('KeywordsController — keywords and clusters of one website', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  let ownerA: { id: string; email: string };
  let editorA: { id: string; email: string };
  let foreign: { id: string; email: string };

  /** CRUD site: every create/delete assertion runs against this one. */
  let websiteA: string;
  /** A different account: deleting one of its keywords through site A must answer 404. */
  let websiteB: string;
  /** Dedicated site for the read assertions, so no other test can change the expected set. */
  let filterSite: string;
  /** Dedicated site for the cluster aggregation, same reason. */
  let clusterSite: string;

  let filterClusterAlpha: string;
  let filterClusterBeta: string;
  let clusterAlpha: string;
  let clusterBeta: string;
  let clusterZeta: string;

  const bearer = (user: { id: string; email: string }): string =>
    'Bearer ' +
    String(
      jwt.sign({ sub: user.id, email: user.email, typ: 'access' }, {
        secret: process.env.JWT_ACCESS_SECRET,
      }),
    );

  const keywordsUrl = (websiteId: string): string => `/api/v1/websites/${websiteId}/keywords`;
  const clustersUrl = (websiteId: string): string => `/api/v1/websites/${websiteId}/clusters`;

  const storedTerms = async (websiteId: string): Promise<string[]> => {
    const rows = await prisma.keyword.findMany({ where: { websiteId }, select: { term: true } });
    return rows.map((row) => row.term).sort();
  };

  const termsOf = (body: { data: { term: string }[] }): string[] =>
    body.data.map((row) => row.term).sort();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [KeywordsModule],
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
      data: { email: `kw-owner-${stamp}${TAG}`, name: 'Kw Owner', passwordHash: 'scrypt$x$y' },
    });
    const editor = await prisma.user.create({
      data: { email: `kw-editor-${stamp}${TAG}`, name: 'Kw Editor', passwordHash: 'scrypt$x$y' },
    });
    const foreignUser = await prisma.user.create({
      data: { email: `kw-foreign-${stamp}${TAG}`, name: 'Kw Foreign', passwordHash: 'scrypt$x$y' },
    });
    ownerA = { id: owner.id, email: owner.email };
    editorA = { id: editor.id, email: editor.email };
    foreign = { id: foreignUser.id, email: foreignUser.email };

    const accountA = await prisma.account.create({ data: { name: `Kw account A ${stamp}` } });
    const accountB = await prisma.account.create({ data: { name: `Kw account B ${stamp}` } });

    await prisma.membership.create({
      data: { accountId: accountA.id, userId: ownerA.id, role: Role.OWNER },
    });
    await prisma.membership.create({
      data: { accountId: accountA.id, userId: editorA.id, role: Role.EDITOR },
    });
    await prisma.membership.create({
      data: { accountId: accountB.id, userId: foreign.id, role: Role.OWNER },
    });

    const siteA = await prisma.website.create({
      data: { accountId: accountA.id, name: 'Kw CRUD', domain: `kw-crud-${stamp}.cl` },
    });
    const siteB = await prisma.website.create({
      data: { accountId: accountB.id, name: 'Kw ajeno', domain: `kw-ajeno-${stamp}.cl` },
    });
    const siteFilters = await prisma.website.create({
      data: { accountId: accountA.id, name: 'Kw filtros', domain: `kw-filtros-${stamp}.cl` },
    });
    const siteClusters = await prisma.website.create({
      data: { accountId: accountA.id, name: 'Kw clusters', domain: `kw-clusters-${stamp}.cl` },
    });
    websiteA = siteA.id;
    websiteB = siteB.id;
    filterSite = siteFilters.id;
    clusterSite = siteClusters.id;

    // One keyword on the foreign account's site: it is the target of the cross-site delete.
    await prisma.keyword.create({
      data: { websiteId: websiteB, term: 'ajeno que no se toca', source: KeywordSource.RESEARCH },
    });

    // Filter site: four rows that differ on every filter dimension.
    const alpha = await prisma.cluster.create({
      data: { websiteId: filterSite, name: 'Alpha', color: '#6b7280' },
    });
    const beta = await prisma.cluster.create({
      data: { websiteId: filterSite, name: 'Beta', color: '#111827' },
    });
    filterClusterAlpha = alpha.id;
    filterClusterBeta = beta.id;

    await prisma.keyword.createMany({
      data: [
        {
          websiteId: filterSite,
          clusterId: alpha.id,
          term: 'Filtro Láser',
          volume: 1200,
          difficulty: 30,
          source: KeywordSource.MANUAL,
        },
        {
          websiteId: filterSite,
          clusterId: alpha.id,
          term: 'filtro crema',
          volume: 300,
          difficulty: 70,
          source: KeywordSource.RESEARCH,
        },
        {
          websiteId: filterSite,
          term: 'OTRA FILTRO case',
          volume: 50,
          difficulty: 10,
          source: KeywordSource.GSC,
        },
        {
          websiteId: filterSite,
          clusterId: beta.id,
          term: 'sin coincidencia',
          volume: 900,
          difficulty: 40,
          source: KeywordSource.MANUAL,
        },
      ],
    });

    // Cluster site: three clusters, two of them used, so the count is provably per-cluster.
    const cAlpha = await prisma.cluster.create({
      data: { websiteId: clusterSite, name: 'Alpha', color: '#6b7280' },
    });
    const cBeta = await prisma.cluster.create({
      data: { websiteId: clusterSite, name: 'Beta', color: '#111827' },
    });
    const cZeta = await prisma.cluster.create({
      data: { websiteId: clusterSite, name: 'Zeta' },
    });
    clusterAlpha = cAlpha.id;
    clusterBeta = cBeta.id;
    clusterZeta = cZeta.id;

    for (const keyword of [
      { websiteId: clusterSite, clusterId: cAlpha.id, term: 'alfa uno' },
      { websiteId: clusterSite, clusterId: cAlpha.id, term: 'alfa dos' },
      { websiteId: clusterSite, clusterId: cBeta.id, term: 'beta uno' },
    ]) {
      await prisma.keyword.create({ data: keyword });
    }
  });

  afterAll(async () => {
    await prisma.account.deleteMany({ where: { name: { startsWith: 'Kw account ' } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: TAG } } });
    await prisma.$disconnect();
    await app.close();
  });

  it('S2 POST a bulk array inserts every row, answers 201 and defaults source to MANUAL', async () => {
    const res = await request(app.getHttpServer())
      .post(keywordsUrl(websiteA))
      .set('Authorization', bearer(ownerA))
      .send([
        { term: 'bulk uno', volume: 100, difficulty: 20, intent: 'informational' },
        { term: 'bulk dos', volume: 200 },
        { term: 'bulk tres', source: 'GSC' },
      ]);

    expect(res.status).toBe(201);
    expect(termsOf(res.body)).toEqual(['bulk dos', 'bulk tres', 'bulk uno']);
    expect(res.body.data).toHaveLength(3);
    for (const row of res.body.data) {
      expect(row.id).toEqual(expect.any(String));
      expect(row.websiteId).toBe(websiteA);
    }
    const byTerm = Object.fromEntries(
      res.body.data.map((row: { term: string; source: string }) => [row.term, row]),
    );
    expect(byTerm['bulk uno'].source).toBe('MANUAL');
    expect(byTerm['bulk dos'].source).toBe('MANUAL');
    // An explicit source is kept, never silently overwritten by the MANUAL default.
    expect(byTerm['bulk tres'].source).toBe('GSC');
    expect(byTerm['bulk uno'].volume).toBe(100);
    expect(byTerm['bulk uno'].difficulty).toBe(20);
    expect(byTerm['bulk uno'].intent).toBe('informational');

    expect(await storedTerms(websiteA)).toEqual(['bulk dos', 'bulk tres', 'bulk uno']);
  });

  it('S2 POST a single object answers 201 with one row', async () => {
    const res = await request(app.getHttpServer())
      .post(keywordsUrl(websiteA))
      .set('Authorization', bearer(ownerA))
      .send({ term: 'suelto uno', volume: 10 });

    expect(res.status).toBe(201);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].term).toBe('suelto uno');
    expect(res.body.data[0].source).toBe('MANUAL');
  });

  it('S2 GET returns the newest keyword first', async () => {
    const now = Date.now();
    // Inserted oldest-first in one order and stamped in another, so a response that merely
    // echoed insertion order would fail the assertion below.
    await prisma.keyword.create({
      data: { websiteId: websiteA, term: 'orden antiguo', createdAt: new Date(now - 3 * 3600_000) },
    });
    await prisma.keyword.create({
      data: { websiteId: websiteA, term: 'orden nuevo', createdAt: new Date(now - 3600_000) },
    });
    await prisma.keyword.create({
      data: { websiteId: websiteA, term: 'orden intermedio', createdAt: new Date(now - 5 * 3600_000) },
    });

    const res = await request(app.getHttpServer())
      .get(keywordsUrl(websiteA))
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(200);
    const times: number[] = res.body.data.map((row: { createdAt: string }) =>
      new Date(row.createdAt).getTime(),
    );
    expect(times).toEqual([...times].sort((a, b) => b - a));

    const terms: string[] = res.body.data.map((row: { term: string }) => row.term);
    expect(terms.indexOf('orden nuevo')).toBeLessThan(terms.indexOf('orden antiguo'));
    expect(terms.indexOf('orden antiguo')).toBeLessThan(terms.indexOf('orden intermedio'));
  });

  it('S2 POST a repeated term answers 409 keyword_duplicate and inserts none of the batch', async () => {
    const seeded = await request(app.getHttpServer())
      .post(keywordsUrl(websiteA))
      .set('Authorization', bearer(ownerA))
      .send({ term: 'duplicado exacto' });
    expect(seeded.status).toBe(201);

    const before = await storedTerms(websiteA);

    const res = await request(app.getHttpServer())
      .post(keywordsUrl(websiteA))
      .set('Authorization', bearer(ownerA))
      .send([{ term: 'nuevo de lote fallido' }, { term: 'duplicado exacto' }]);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('keyword_duplicate');
    // The transaction rolled back: the fresh term of the same batch was not inserted either.
    expect(await storedTerms(websiteA)).toEqual(before);
    expect(await storedTerms(websiteA)).not.toContain('nuevo de lote fallido');
  });

  it('S2 POST with a cluster of another website answers 400 cluster_not_found and inserts nothing', async () => {
    const before = await storedTerms(websiteA);

    // Both sites belong to the caller's account, so this is the service's scoping check, not
    // the guard's: a keyword of site A must never point at a cluster of site B.
    const res = await request(app.getHttpServer())
      .post(keywordsUrl(websiteA))
      .set('Authorization', bearer(ownerA))
      .send([{ term: 'cluster ajeno', clusterId: filterClusterAlpha }]);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('cluster_not_found');
    expect(await storedTerms(websiteA)).toEqual(before);
  });

  it('S2 GET filters by q (case-insensitive), minVolume, maxDifficulty, source and clusterId', async () => {
    const get = (query: string) =>
      request(app.getHttpServer())
        .get(`${keywordsUrl(filterSite)}?${query}`)
        .set('Authorization', bearer(ownerA));

    // `q` is a case-insensitive "contains" on the term: three rows carry "filtro", one does not.
    const byTerm = await get('q=FiLtRo');
    expect(byTerm.status).toBe(200);
    expect(termsOf(byTerm.body)).toEqual(['Filtro Láser', 'OTRA FILTRO case', 'filtro crema']);

    const byVolume = await get('q=filtro&minVolume=300');
    expect(termsOf(byVolume.body)).toEqual(['Filtro Láser', 'filtro crema']);

    const byDifficulty = await get('q=filtro&maxDifficulty=30');
    expect(termsOf(byDifficulty.body)).toEqual(['Filtro Láser', 'OTRA FILTRO case']);

    const bySource = await get('q=filtro&source=RESEARCH');
    expect(termsOf(bySource.body)).toEqual(['filtro crema']);

    const byCluster = await get(`q=filtro&clusterId=${filterClusterAlpha}`);
    expect(termsOf(byCluster.body)).toEqual(['Filtro Láser', 'filtro crema']);

    // An unmatched cluster is an empty list, not an error.
    const byEmptyCluster = await get(`clusterId=${filterClusterBeta}&q=filtro`);
    expect(byEmptyCluster.status).toBe(200);
    expect(byEmptyCluster.body).toEqual({ data: [] });
  });

  it('S2 DELETE removes an own keyword with 204; an unknown id answers 404 keyword_not_found', async () => {
    const created = await request(app.getHttpServer())
      .post(keywordsUrl(websiteA))
      .set('Authorization', bearer(ownerA))
      .send({ term: 'borrar propio' });
    expect(created.status).toBe(201);
    const keywordId = created.body.data[0].id as string;

    const res = await request(app.getHttpServer())
      .delete(`${keywordsUrl(websiteA)}/${keywordId}`)
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(204);
    expect(res.body).toEqual({});
    expect(await prisma.keyword.findUnique({ where: { id: keywordId } })).toBeNull();

    // Same id again: the row is gone, so it is an unknown id like any other.
    const again = await request(app.getHttpServer())
      .delete(`${keywordsUrl(websiteA)}/${keywordId}`)
      .set('Authorization', bearer(ownerA));

    expect(again.status).toBe(404);
    expect(again.body.code).toBe('keyword_not_found');
  });

  it('S2 DELETE a keyword of another website answers 404 keyword_not_found and keeps the row', async () => {
    const foreignKeyword = await prisma.keyword.findFirstOrThrow({
      where: { websiteId: websiteB, term: 'ajeno que no se toca' },
    });

    // The caller owns site A; the keyword belongs to site B, so it must not be found through A.
    const res = await request(app.getHttpServer())
      .delete(`${keywordsUrl(websiteA)}/${foreignKeyword.id}`)
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('keyword_not_found');
    expect(await prisma.keyword.findUnique({ where: { id: foreignKeyword.id } })).not.toBeNull();
  });

  it('S2 EDITOR may create and delete keywords', async () => {
    const created = await request(app.getHttpServer())
      .post(keywordsUrl(websiteA))
      .set('Authorization', bearer(editorA))
      .send([{ term: 'editor uno' }, { term: 'editor dos' }]);

    expect(created.status).toBe(201);
    expect(termsOf(created.body)).toEqual(['editor dos', 'editor uno']);

    const res = await request(app.getHttpServer())
      .delete(`${keywordsUrl(websiteA)}/${created.body.data[0].id}`)
      .set('Authorization', bearer(editorA));

    expect(res.status).toBe(204);
    expect(await prisma.keyword.findUnique({ where: { id: created.body.data[0].id } })).toBeNull();
  });

  it('S2 GET clusters answers name, colour and keyword count, ordered by name', async () => {
    const res = await request(app.getHttpServer())
      .get(clustersUrl(clusterSite))
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [
        { id: clusterAlpha, name: 'Alpha', color: '#6b7280', keywordCount: 2 },
        { id: clusterBeta, name: 'Beta', color: '#111827', keywordCount: 1 },
        { id: clusterZeta, name: 'Zeta', color: null, keywordCount: 0 },
      ],
    });
  });
});
