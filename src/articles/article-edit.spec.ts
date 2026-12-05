import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ArticlesModule } from './articles.module.js';
import { PlanModule } from '../plan/plan.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Prisma } from '../prisma/generated/client.js';
import { ArticleStatus, Role } from '../prisma/generated/client.js';
import { articleWordCount } from '../text/article.js';

/**
 * `PATCH /articles/:articleId` — the editor's save (S10), over HTTP against the real database.
 *
 * Every rule asserted here is S10's, not S5's: the shapes it validates (non-empty title and body,
 * kebab slug, the two meta lengths), the uniqueness of the slug inside one website, the recomputed
 * `wordCount`, the columns an edit may never write, and the deliberate *absence* of the generator's
 * word range and heading rules — an editor must be able to shorten a paragraph.
 *
 * Nothing is drained here: this route writes one row and answers with the detail, so no job and no
 * provider is involved.
 */
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret';

const TAG = '@article-edit.test.citera.local';
const TZ = 'America/Santiago';

/** A fixed instant, so the "published stays published" case compares exact values. */
const PUBLISHED_AT = new Date('2026-03-01T12:00:00.000Z');

describe('ArticlesController — the editor save (PATCH)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  let owner: { id: string; email: string };
  let foreign: { id: string; email: string };

  /** The caller's site: every editable case lives here. */
  let site: string;
  /** Another account's site: its article answers 404 like an id that never existed. */
  let foreignSite: string;

  /** A foreign article whose slug must not block an edit on `site`: uniqueness is per website. */
  let foreignArticle: string;

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const bearer = (user: { id: string; email: string }): string =>
    'Bearer ' +
    String(
      jwt.sign({ sub: user.id, email: user.email, typ: 'access' }, {
        secret: process.env.JWT_ACCESS_SECRET,
      }),
    );

  const editUrl = (websiteId: string, articleId: string): string =>
    `/api/v1/websites/${websiteId}/articles/${articleId}`;

  const makeArticle = (
    websiteId: string,
    slug: string,
    extra: Omit<Prisma.ArticleUncheckedCreateInput, 'websiteId' | 'slug'> = {},
  ) =>
    prisma.article.create({
      data: {
        websiteId,
        slug,
        title: `Artículo ${slug}`,
        bodyHtml: '<p>Cuerpo inicial de la semilla.</p>',
        ...extra,
      },
    });

  const patch = (
    websiteId: string,
    articleId: string,
    body: Record<string, unknown>,
    user: { id: string; email: string } = owner,
  ) =>
    request(app.getHttpServer())
      .patch(editUrl(websiteId, articleId))
      .set('Authorization', bearer(user))
      .send(body);

  const detail = (websiteId: string, articleId: string) =>
    request(app.getHttpServer())
      .get(editUrl(websiteId, articleId))
      .set('Authorization', bearer(owner));

  /** The whole row, so "untouched" means every column and not just the pretty ones. */
  const row = (articleId: string) => prisma.article.findUniqueOrThrow({ where: { id: articleId } });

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
      data: { email: `edit-owner-${stamp}${TAG}`, name: 'Edit Owner', passwordHash: 'scrypt$x$y' },
    });
    const foreignRow = await prisma.user.create({
      data: {
        email: `edit-foreign-${stamp}${TAG}`,
        name: 'Edit Foreign',
        passwordHash: 'scrypt$x$y',
      },
    });
    owner = { id: ownerRow.id, email: ownerRow.email };
    foreign = { id: foreignRow.id, email: foreignRow.email };

    const account = await prisma.account.create({ data: { name: `Edit account ${stamp}` } });
    const foreignAccount = await prisma.account.create({
      data: { name: `Edit account ajeno ${stamp}` },
    });
    await prisma.membership.create({
      data: { accountId: account.id, userId: owner.id, role: Role.OWNER },
    });
    await prisma.membership.create({
      data: { accountId: foreignAccount.id, userId: foreign.id, role: Role.OWNER },
    });

    const own = await prisma.website.create({
      data: {
        accountId: account.id,
        name: `Edit ${stamp}`,
        domain: `edit-${stamp}.cl`,
        timezone: TZ,
      },
    });
    const other = await prisma.website.create({
      data: {
        accountId: foreignAccount.id,
        name: `Edit ajeno ${stamp}`,
        domain: `edit-ajeno-${stamp}.cl`,
        timezone: TZ,
      },
    });
    site = own.id;
    foreignSite = other.id;

    foreignArticle = (
      await makeArticle(foreignSite, `ajeno-${stamp}`, { title: 'Artículo ajeno' })
    ).id;
  });

  afterAll(async () => {
    await prisma.website.deleteMany({ where: { id: { in: [site, foreignSite] } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: TAG } } });
    await prisma.$disconnect();
    await app.close();
  });

  it('edits the title and the body and recomputes the word count', async () => {
    const article = await makeArticle(site, `editar-${stamp}`, { wordCount: 2 });
    const bodyHtml =
      '<h2>Un título nuevo</h2><p>Este cuerpo nuevo tiene más palabras que el anterior, así que el conteo guardado cambia.</p>';

    const response = await patch(site, article.id, { title: 'Título editado', bodyHtml });

    expect(response.status).toBe(200);
    // 200 with the detail: the same shape `GET /articles/:articleId` serves.
    expect(response.body).toMatchObject({
      id: article.id,
      title: 'Título editado',
      bodyHtml,
      wordCount: articleWordCount(bodyHtml),
      slug: article.slug,
      status: 'draft',
      revisionCount: 0,
      provenance: { model: null, promptVersion: null },
    });
    expect((await detail(site, article.id)).body).toEqual(response.body);

    const stored = await row(article.id);
    expect(stored.title).toBe('Título editado');
    expect(stored.bodyHtml).toBe(bodyHtml);
    // The stored count is the new text's, not the seed's: a stale count is a lie the list shows.
    expect(stored.wordCount).toBe(articleWordCount(bodyHtml));
    expect(stored.wordCount).not.toBe(2);
  });

  it('rejects a patch with no field and leaves the row untouched', async () => {
    const article = await makeArticle(site, `vacio-${stamp}`, { wordCount: 4 });
    const before = await row(article.id);

    const response = await patch(site, article.id, {});

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('article_patch_empty');
    expect(await row(article.id)).toEqual(before);
  });

  it('rejects a title that is empty after trim', async () => {
    const article = await makeArticle(site, `titulo-${stamp}`);
    const before = await row(article.id);

    for (const title of ['', '   ']) {
      const response = await patch(site, article.id, { title });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('article_title_invalid');
    }

    expect(await row(article.id)).toEqual(before);
  });

  it('rejects a body that is empty', async () => {
    const article = await makeArticle(site, `cuerpo-${stamp}`);
    const before = await row(article.id);

    for (const bodyHtml of ['', '   ']) {
      const response = await patch(site, article.id, { bodyHtml });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('article_body_invalid');
    }

    expect(await row(article.id)).toEqual(before);
  });

  it('rejects a slug that is not lowercase kebab-case', async () => {
    const article = await makeArticle(site, `slug-${stamp}`);
    const before = await row(article.id);

    for (const slug of [
      'Como-Editar-Un-Articulo',
      'con_guion_bajo',
      'con espacio',
      '-borde-',
      'dos--guiones',
    ]) {
      const response = await patch(site, article.id, { slug });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('article_slug_invalid');
    }

    expect(await row(article.id)).toEqual(before);
  });

  it("answers 409 for a slug another article of the site uses, and accepts the article's own slug", async () => {
    const article = await makeArticle(site, `ocupado-objetivo-${stamp}`);
    const sibling = await makeArticle(site, `ocupado-hermano-${stamp}`);

    const taken = await patch(site, article.id, { slug: sibling.slug });
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe('article_slug_taken');
    expect((await row(article.id)).slug).toBe(article.slug);

    // Re-saving the slug the article already has is not a conflict: a naive uniqueness check that
    // forgot to exclude the row itself would break every save that leaves the slug alone.
    const same = await patch(site, article.id, { slug: article.slug, title: 'Mismo slug' });
    expect(same.status).toBe(200);
    expect(same.body.slug).toBe(article.slug);

    // Uniqueness is per website, not global: another site's slug is no reason to refuse.
    const ownSite = await patch(site, article.id, { slug: `ajeno-${stamp}` });
    expect(ownSite.status).toBe(200);
    expect((await row(article.id)).slug).toBe(`ajeno-${stamp}`);

    // The foreign row the case borrowed its slug from was never touched.
    expect((await row(foreignArticle)).slug).toBe(`ajeno-${stamp}`);
  });

  it('rejects a metaTitle over the contract length', async () => {
    const article = await makeArticle(site, `metatitulo-${stamp}`);
    const accepted = 'x'.repeat(60);

    const ok = await patch(site, article.id, { metaTitle: accepted });
    expect(ok.status).toBe(200);
    expect(ok.body.metaTitle).toBe(accepted);

    const tooLong = await patch(site, article.id, { metaTitle: 'x'.repeat(61) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.code).toBe('article_meta_title_invalid');
    expect((await row(article.id)).metaTitle).toBe(accepted);
  });

  it('rejects a metaDescription over the contract length', async () => {
    const article = await makeArticle(site, `metadescripcion-${stamp}`);
    const accepted = 'x'.repeat(160);

    const ok = await patch(site, article.id, { metaDescription: accepted });
    expect(ok.status).toBe(200);
    expect(ok.body.metaDescription).toBe(accepted);

    const tooLong = await patch(site, article.id, { metaDescription: 'x'.repeat(161) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.code).toBe('article_meta_description_invalid');
    expect((await row(article.id)).metaDescription).toBe(accepted);
  });

  it('S5 does not apply: a short body with no headings still saves', async () => {
    const article = await makeArticle(site, `s5-${stamp}`);
    const bodyHtml = '<p>Dos palabras.</p>';

    const response = await patch(site, article.id, { bodyHtml });

    // The word range and the two-`<h2>` rule are the generator's contract: an editor shortening a
    // paragraph must still be able to save.
    expect(response.status).toBe(200);
    expect(response.body.bodyHtml).toBe(bodyHtml);
    expect(response.body.wordCount).toBe(2);

    const stored = await row(article.id);
    expect(stored.bodyHtml).toBe(bodyHtml);
    expect(stored.wordCount).toBe(2);
  });

  it('keeps a published article published, with its post and its approval trail intact', async () => {
    const article = await makeArticle(site, `publicado-${stamp}`, {
      status: ArticleStatus.PUBLISHED,
      wpPostId: 777,
      publishedAt: PUBLISHED_AT,
      approvedById: owner.id,
      approvedAt: PUBLISHED_AT,
      model: 'glm-4.6',
      promptVersion: 'article-v3',
    });
    const bodyHtml = '<p>El cuerpo corregido que el sitio recibirá en el próximo publish.</p>';

    const response = await patch(site, article.id, { title: 'Título corregido', bodyHtml });

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('published');

    const stored = await row(article.id);
    expect(stored.title).toBe('Título corregido');
    expect(stored.bodyHtml).toBe(bodyHtml);
    expect(stored.wordCount).toBe(articleWordCount(bodyHtml));
    // An edit is an edit, not a publication and not a re-approval.
    expect(stored.status).toBe(ArticleStatus.PUBLISHED);
    expect(stored.wpPostId).toBe(777);
    expect(stored.publishedAt?.toISOString()).toBe(PUBLISHED_AT.toISOString());
    expect(stored.approvedById).toBe(owner.id);
    expect(stored.approvedAt?.toISOString()).toBe(PUBLISHED_AT.toISOString());
    // Provenance is the model's, not the editor's.
    expect(stored.model).toBe('glm-4.6');
    expect(stored.promptVersion).toBe('article-v3');
  });

  it("answers 404 for another account's article and for an id that never existed", async () => {
    const before = await row(foreignArticle);

    const foreignResponse = await patch(site, foreignArticle, { title: 'Secuestrado' });
    expect(foreignResponse.status).toBe(404);
    expect(foreignResponse.body.code).toBe('article_not_found');
    expect(await row(foreignArticle)).toEqual(before);

    const missing = await patch(site, 'art-no-existe', { title: 'Nadie' });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('article_not_found');
  });

  it('cannot be used to write the columns an edit may never touch', async () => {
    const article = await makeArticle(site, `prohibido-${stamp}`);
    const before = await row(article.id);

    // None of these is on the DTO, so the global pipe refuses the body before the service runs.
    for (const forbidden of [
      { status: 'published' },
      { wpPostId: 4242 },
      { approvedById: owner.id },
      { publishedAt: PUBLISHED_AT.toISOString() },
      { model: 'otro-modelo' },
    ]) {
      const response = await patch(site, article.id, { title: 'Intento', ...forbidden });

      expect(response.status).toBe(400);
      // Nest's own validation body: the contract envelope is the service's, not the pipe's.
      expect(Array.isArray(response.body.message)).toBe(true);
    }

    expect(await row(article.id)).toEqual(before);
  });
});
