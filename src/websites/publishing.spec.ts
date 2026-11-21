import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { WebsitesModule } from './websites.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { IntegrationKind, Role } from '../prisma/generated/client.js';

/**
 * HTTP-level integration test: guards, the DTO whitelist and the service run exactly as they
 * do in production, against the real database (see overview.service.spec.ts for the fixture
 * pattern). `main.ts`-parity wiring — the global ValidationPipe and the `/api/v1` prefix —
 * is applied here because it lives in `main.ts`, not in any module.
 */
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret';

const TAG = '@pub.test.citera.local';

describe('PublishingController — GET/PATCH /websites/:id/settings/publishing', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  let ownerA: { id: string; email: string };
  let editorA: { id: string; email: string };
  let foreign: { id: string; email: string };

  let websiteA: { id: string; domain: string };
  let websiteB: { id: string; domain: string };

  const seededDefaults = {
    category: 'Estética',
    tags: ['depilación'],
    author: 'kinesilk',
    defaultStatus: 'draft',
    featuredImage: true,
  };

  const bearer = (user: { id: string; email: string }): string =>
    'Bearer ' +
    String(
      jwt.sign({ sub: user.id, email: user.email, typ: 'access' }, {
        secret: process.env.JWT_ACCESS_SECRET,
      }),
    );

  const publishingUrl = (id: string): string => `/api/v1/websites/${id}/settings/publishing`;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [WebsitesModule],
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
      data: { email: `pub-owner-${stamp}${TAG}`, name: 'Pub Owner', passwordHash: 'scrypt$x$y' },
    });
    const editor = await prisma.user.create({
      data: { email: `pub-editor-${stamp}${TAG}`, name: 'Pub Editor', passwordHash: 'scrypt$x$y' },
    });
    const foreignUser = await prisma.user.create({
      data: { email: `pub-foreign-${stamp}${TAG}`, name: 'Pub Foreign', passwordHash: 'scrypt$x$y' },
    });
    ownerA = { id: owner.id, email: owner.email };
    editorA = { id: editor.id, email: editor.email };
    foreign = { id: foreignUser.id, email: foreignUser.email };

    const accountA = await prisma.account.create({
      data: { name: `Pub account A ${stamp}` },
    });
    const accountB = await prisma.account.create({
      data: { name: `Pub account B ${stamp}` },
    });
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
      data: {
        accountId: accountA.id,
        name: 'Kinesilk',
        domain: `pub-a-${stamp}.cl`,
        timezone: 'America/Santiago',
        autoPublish: false,
        publishHour: 9,
      },
    });
    websiteA = { id: siteA.id, domain: siteA.domain };

    const siteB = await prisma.website.create({
      data: {
        accountId: accountB.id,
        name: 'Sitio ajeno',
        domain: `pub-b-${stamp}.cl`,
        timezone: 'America/Santiago',
      },
    });
    websiteB = { id: siteB.id, domain: siteB.domain };

    // Site A has a WordPress integration whose defaults were stored before; site B has no
    // integration row at all.
    await prisma.integration.create({
      data: {
        websiteId: websiteA.id,
        kind: IntegrationKind.WORDPRESS,
        meta: { url: 'https://kinesilk.cl' },
      },
    });
    await prisma.integration.update({
      where: { websiteId_kind: { websiteId: websiteA.id, kind: IntegrationKind.WORDPRESS } },
      data: { meta: { url: 'https://kinesilk.cl', wpDefaults: seededDefaults } },
    });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({
      where: { id: { in: [ownerA.id, editorA.id, foreign.id] } },
    });
    await prisma.account.deleteMany({
      where: { name: { startsWith: 'Pub account ' } },
    });
    await prisma.$disconnect();
    await app.close();
  });

  it('S6 GET on a site with no WordPress integration returns the site policy and wpDefaults null', async () => {
    const res = await request(app.getHttpServer())
      .get(publishingUrl(websiteB.id))
      .set('Authorization', bearer(foreign));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      autoPublish: false,
      publishHour: 9,
      timezone: 'America/Santiago',
      connector: false,
      wpDefaults: null,
    });
  });

  it('S5 PATCH merges one wpDefaults key without dropping the others', async () => {
    const patch = await request(app.getHttpServer())
      .patch(publishingUrl(websiteA.id))
      .set('Authorization', bearer(ownerA))
      .send({ wpDefaults: { tags: ['novedades', 'láser'] } });

    expect(patch.status).toBe(200);

    const res = await request(app.getHttpServer())
      .get(publishingUrl(websiteA.id))
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(200);
    expect(res.body.wpDefaults).toEqual({
      category: 'Estética',
      tags: ['novedades', 'láser'],
      author: 'kinesilk',
      defaultStatus: 'draft',
      featuredImage: true,
    });
    // The other keys of `Integration.meta` stay untouched by the merge.
    const row = await prisma.integration.findUniqueOrThrow({
      where: { websiteId_kind: { websiteId: websiteA.id, kind: IntegrationKind.WORDPRESS } },
    });
    expect((row.meta as Record<string, unknown>).url).toBe('https://kinesilk.cl');
  });

  it('S5 PATCH policy fields round-trip and leave the stored wpDefaults intact', async () => {
    const patch = await request(app.getHttpServer())
      .patch(publishingUrl(websiteA.id))
      .set('Authorization', bearer(ownerA))
      .send({ autoPublish: true, publishHour: 13, timezone: 'America/Bogota' });

    expect(patch.status).toBe(200);
    expect(patch.body.autoPublish).toBe(true);
    expect(patch.body.publishHour).toBe(13);
    expect(patch.body.timezone).toBe('America/Bogota');

    const res = await request(app.getHttpServer())
      .get(publishingUrl(websiteA.id))
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(200);
    expect(res.body.autoPublish).toBe(true);
    expect(res.body.publishHour).toBe(13);
    expect(res.body.timezone).toBe('America/Bogota');
    expect(res.body.wpDefaults).toEqual({
      category: 'Estética',
      tags: ['novedades', 'láser'],
      author: 'kinesilk',
      defaultStatus: 'draft',
      featuredImage: true,
    });
  });

  it('S6 a foreign user answers 404 website_not_found, never 403', async () => {
    const get = await request(app.getHttpServer())
      .get(publishingUrl(websiteB.id))
      .set('Authorization', bearer(ownerA));

    expect(get.status).toBe(404);
    expect(get.body.code).toBe('website_not_found');

    const patch = await request(app.getHttpServer())
      .patch(publishingUrl(websiteB.id))
      .set('Authorization', bearer(ownerA))
      .send({ autoPublish: true });

    expect(patch.status).toBe(404);
    expect(patch.body.code).toBe('website_not_found');
  });

  it('S6 EDITOR GET reads but PATCH answers 403 forbidden_role', async () => {
    const get = await request(app.getHttpServer())
      .get(publishingUrl(websiteA.id))
      .set('Authorization', bearer(editorA));

    expect(get.status).toBe(200);

    const patch = await request(app.getHttpServer())
      .patch(publishingUrl(websiteA.id))
      .set('Authorization', bearer(editorA))
      .send({ autoPublish: true });

    expect(patch.status).toBe(403);
    expect(patch.body.code).toBe('forbidden_role');
  });

  it('S6 PATCH a wrong wpDefaults shape answers 400 wp_defaults_invalid and stores nothing', async () => {
    const res = await request(app.getHttpServer())
      .patch(publishingUrl(websiteA.id))
      .set('Authorization', bearer(ownerA))
      .send({
        wpDefaults: { tags: 'láser', category: 42, featuredImage: 'yes', bogusKey: 1 },
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('wp_defaults_invalid');

    const row = await prisma.integration.findUniqueOrThrow({
      where: { websiteId_kind: { websiteId: websiteA.id, kind: IntegrationKind.WORDPRESS } },
    });
    expect((row.meta as Record<string, unknown>).wpDefaults).toEqual({
      category: 'Estética',
      tags: ['novedades', 'láser'],
      author: 'kinesilk',
      defaultStatus: 'draft',
      featuredImage: true,
    });
    const site = await prisma.website.findUniqueOrThrow({ where: { id: websiteA.id } });
    expect(site.autoPublish).toBe(true); // from the earlier round-trip, not from this call
  });

  it('S6 PATCH rejects unknown top-level keys (DTO whitelist)', async () => {
    const res = await request(app.getHttpServer())
      .patch(publishingUrl(websiteA.id))
      .set('Authorization', bearer(ownerA))
      .send({ unknownTopKey: 'x', autoPublish: true });

    expect(res.status).toBe(400);

    // The whitelist violation must not have mutated anything.
    const after = await prisma.website.findUniqueOrThrow({ where: { id: websiteA.id } });
    expect(after.autoPublish).toBe(true);
  });

  it('S6 PATCH wpDefaults without a WordPress integration answers 400 and never creates the row', async () => {
    const before = await prisma.integration.findMany({ where: { websiteId: websiteB.id } });
    expect(before).toHaveLength(0);

    const res = await request(app.getHttpServer())
      .patch(publishingUrl(websiteB.id))
      .set('Authorization', bearer(foreign))
      .send({ wpDefaults: { featuredImage: false } });

    expect(res.status).toBe(400);

    const after = await prisma.integration.findMany({ where: { websiteId: websiteB.id } });
    expect(after).toHaveLength(0);
  });
});
