import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PlanModule } from './plan.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ArticleStatus, ArticleType, PlanItemStatus, Role } from '../prisma/generated/client.js';

/**
 * HTTP-level integration test, same shape as `keywords.spec.ts`: guards, DTOs and the service run
 * exactly as they do in production, against the real database, because the rules that matter here
 * are SQL rules — the `@db.Date` day column, the site-scoped id lookups and the counters.
 *
 * `main.ts`-parity wiring (the global ValidationPipe and the `/api/v1` prefix) is applied here
 * because it lives in `main.ts`, not in any module.
 */
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret';

const TAG = '@plan.test.citera.local';

/** The site every fixture uses, so a day string can never be read as UTC on one site and local on another. */
const TZ = 'America/Santiago';

/** Fixed days, so no assertion depends on when the suite runs. `2026-03-10` is a Tuesday. */
const DAY_A = '2026-03-10';
const DAY_B = '2026-03-12';

const dayOf = (at: Date): string => at.toISOString().slice(0, 10);
const atDay = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
const shiftDay = (day: string, days: number): string =>
  dayOf(new Date(atDay(day).getTime() + days * 86_400_000));
/** Today in a zone, the way the calendar resolves its default range. */
const todayIn = (timeZone: string): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

describe('PlanController — calendar, plan items and the article counters of one website', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  let ownerA: { id: string; email: string };
  let editorA: { id: string; email: string };
  let foreign: { id: string; email: string };

  /** Create/patch/delete assertions run against this site. */
  let crudSite: string;
  /** A different account: every cross-site assertion targets one of its rows. */
  let foreignSite: string;
  /** Dedicated site for the calendar reads, so no write test can change the expected set. */
  let calendarSite: string;
  /** Dedicated site for the counters, same reason. */
  let countsSite: string;
  /** Dedicated site holding one plan item per raw status, for the S3 mapping. */
  let statusSite: string;
  /** Dedicated site for the default-range read. */
  let weekSite: string;

  let ownKeyword: string;
  let foreignKeywordSameAccount: string;
  let foreignKeywordOtherAccount: string;

  let calendarQueuedItem: string;
  let calendarReadyArticle: string;
  let foreignItem: string;

  const bearer = (user: { id: string; email: string }): string =>
    'Bearer ' +
    String(
      jwt.sign({ sub: user.id, email: user.email, typ: 'access' }, {
        secret: process.env.JWT_ACCESS_SECRET,
      }),
    );

  const planUrl = (websiteId: string): string => `/api/v1/websites/${websiteId}/plan`;
  const countsUrl = (websiteId: string): string =>
    `/api/v1/websites/${websiteId}/articles/counts`;

  const storedItemCount = (websiteId: string): Promise<number> =>
    prisma.contentPlanItem.count({ where: { websiteId } });

  const titlesOf = (body: {
    days: { items: { title: string | null }[] }[];
  }): string[] => body.days.flatMap((day) => day.items.map((item) => item.title ?? '')).sort();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [PlanModule],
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
      data: { email: `plan-owner-${stamp}${TAG}`, name: 'Plan Owner', passwordHash: 'scrypt$x$y' },
    });
    const editor = await prisma.user.create({
      data: { email: `plan-editor-${stamp}${TAG}`, name: 'Plan Editor', passwordHash: 'scrypt$x$y' },
    });
    const foreignUser = await prisma.user.create({
      data: {
        email: `plan-foreign-${stamp}${TAG}`,
        name: 'Plan Foreign',
        passwordHash: 'scrypt$x$y',
      },
    });
    ownerA = { id: owner.id, email: owner.email };
    editorA = { id: editor.id, email: editor.email };
    foreign = { id: foreignUser.id, email: foreignUser.email };

    const accountA = await prisma.account.create({ data: { name: `Plan account A ${stamp}` } });
    const accountB = await prisma.account.create({ data: { name: `Plan account B ${stamp}` } });

    await prisma.membership.create({
      data: { accountId: accountA.id, userId: ownerA.id, role: Role.OWNER },
    });
    await prisma.membership.create({
      data: { accountId: accountA.id, userId: editorA.id, role: Role.EDITOR },
    });
    await prisma.membership.create({
      data: { accountId: accountB.id, userId: foreign.id, role: Role.OWNER },
    });

    const crud = await prisma.website.create({
      data: { accountId: accountA.id, name: 'Plan CRUD', domain: `plan-crud-${stamp}.cl`, timezone: TZ },
    });
    const other = await prisma.website.create({
      data: { accountId: accountB.id, name: 'Plan ajeno', domain: `plan-ajeno-${stamp}.cl`, timezone: TZ },
    });
    const calendar = await prisma.website.create({
      data: { accountId: accountA.id, name: 'Plan calendario', domain: `plan-cal-${stamp}.cl`, timezone: TZ },
    });
    const counts = await prisma.website.create({
      data: { accountId: accountA.id, name: 'Plan contadores', domain: `plan-count-${stamp}.cl`, timezone: TZ },
    });
    const statuses = await prisma.website.create({
      data: { accountId: accountA.id, name: 'Plan estados', domain: `plan-status-${stamp}.cl`, timezone: TZ },
    });
    const week = await prisma.website.create({
      data: { accountId: accountA.id, name: 'Plan semana', domain: `plan-week-${stamp}.cl`, timezone: TZ },
    });

    crudSite = crud.id;
    foreignSite = other.id;
    calendarSite = calendar.id;
    countsSite = counts.id;
    statusSite = statuses.id;
    weekSite = week.id;

    // Three keywords: one own (the happy-path topic) and two foreign to `crudSite` — one on
    // another site of the same account (the service's scoping check) and one on another account.
    const own = await prisma.keyword.create({
      data: { websiteId: crudSite, term: `tema propio ${stamp}` },
    });
    const sameAccount = await prisma.keyword.create({
      data: { websiteId: calendarSite, term: `tema vecino ${stamp}` },
    });
    const otherAccount = await prisma.keyword.create({
      data: { websiteId: foreignSite, term: `tema ajeno ${stamp}` },
    });
    ownKeyword = own.id;
    foreignKeywordSameAccount = sameAccount.id;
    foreignKeywordOtherAccount = otherAccount.id;

    // Calendar site: two days inside the range, one row per interesting status, one READY row
    // with an article, and one row on each side of the range.
    const queued = await prisma.contentPlanItem.create({
      data: { websiteId: calendarSite, scheduledFor: atDay(DAY_A), status: PlanItemStatus.QUEUED, title: 'Día diez base' },
    });
    const ready = await prisma.contentPlanItem.create({
      data: { websiteId: calendarSite, scheduledFor: atDay(DAY_A), status: PlanItemStatus.READY, title: 'Día diez con artículo' },
    });
    calendarQueuedItem = queued.id;

    await prisma.contentPlanItem.create({
      data: { websiteId: calendarSite, scheduledFor: atDay(DAY_B), status: PlanItemStatus.WRITING, title: 'Día doce' },
    });
    await prisma.contentPlanItem.create({
      data: { websiteId: calendarSite, scheduledFor: atDay(shiftDay(DAY_A, -1)), status: PlanItemStatus.QUEUED, title: 'Fuera por abajo' },
    });
    await prisma.contentPlanItem.create({
      data: { websiteId: calendarSite, scheduledFor: atDay(shiftDay(DAY_B, 1)), status: PlanItemStatus.QUEUED, title: 'Fuera por arriba' },
    });

    const readyArticle = await prisma.article.create({
      data: {
        websiteId: calendarSite,
        planItemId: ready.id,
        status: ArticleStatus.PENDING_REVIEW,
        title: 'Artículo listo',
        slug: `articulo-listo-${stamp}`,
        bodyHtml: '<p>Listo para revisar.</p>',
      },
    });
    calendarReadyArticle = readyArticle.id;

    // Counters site: articles and plan items that only the exact S3 definitions can count.
    for (const status of [
      ArticleStatus.PENDING_REVIEW,
      ArticleStatus.PENDING_REVIEW,
      ArticleStatus.DRAFT,
      ArticleStatus.APPROVED,
      ArticleStatus.PUBLISHED,
    ]) {
      await prisma.article.create({
        data: {
          websiteId: countsSite,
          status,
          title: `Contador ${status}`,
          slug: `contador-${status}-${stamp}-${Math.random().toString(36).slice(2, 8)}`,
          bodyHtml: '<p>cuerpo</p>',
        },
      });
    }
    for (const status of [
      PlanItemStatus.QUEUED,
      PlanItemStatus.RESEARCHING,
      PlanItemStatus.WRITING,
      PlanItemStatus.SCHEDULED,
      PlanItemStatus.PUBLISHING,
      PlanItemStatus.READY,
      PlanItemStatus.APPROVED,
      PlanItemStatus.PUBLISHED,
      PlanItemStatus.FAILED,
      PlanItemStatus.SKIPPED,
    ]) {
      await prisma.contentPlanItem.create({
        data: { websiteId: countsSite, scheduledFor: atDay(DAY_A), status, title: `Plan ${status}` },
      });
    }

    // Every raw status once, on one day: the S3 mapping has to survive all ten.
    for (const status of [
      PlanItemStatus.QUEUED,
      PlanItemStatus.RESEARCHING,
      PlanItemStatus.WRITING,
      PlanItemStatus.READY,
      PlanItemStatus.APPROVED,
      PlanItemStatus.SCHEDULED,
      PlanItemStatus.PUBLISHING,
      PlanItemStatus.PUBLISHED,
      PlanItemStatus.FAILED,
      PlanItemStatus.SKIPPED,
    ]) {
      await prisma.contentPlanItem.create({
        data: { websiteId: statusSite, scheduledFor: atDay(DAY_A), status, title: status },
      });
    }

    // Default range: today's item is always inside the current week; the other one never is.
    const today = todayIn(TZ);
    await prisma.contentPlanItem.create({
      data: { websiteId: weekSite, scheduledFor: atDay(today), title: 'Semana actual' },
    });
    await prisma.contentPlanItem.create({
      data: { websiteId: weekSite, scheduledFor: atDay(shiftDay(today, -30)), title: 'Mes pasado' },
    });

    // One row of another account, target of the cross-site patch and delete.
    const foreignRow = await prisma.contentPlanItem.create({
      data: { websiteId: foreignSite, scheduledFor: atDay(DAY_A), title: 'Ajeno que no se toca' },
    });
    foreignItem = foreignRow.id;
  });

  afterAll(async () => {
    await prisma.account.deleteMany({ where: { name: { startsWith: 'Plan account ' } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: TAG } } });
    await prisma.$disconnect();
    await app.close();
  });

  it('S3 exposes planStatus as the exact lowercase derivation for every raw status', async () => {
    const res = await request(app.getHttpServer())
      .get(`${planUrl(statusSite)}?from=${DAY_A}&to=${DAY_A}`)
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(200);
    expect(res.body.days).toHaveLength(1);
    expect(res.body.days[0].items).toHaveLength(10);

    const byTitle = Object.fromEntries(
      (res.body.days[0].items as { title: string; planStatus: string }[]).map((row) => [
        row.title,
        row.planStatus,
      ]),
    );
    expect(byTitle).toEqual({
      QUEUED: 'queued',
      RESEARCHING: 'queued',
      WRITING: 'writing',
      READY: 'review',
      APPROVED: 'review',
      SCHEDULED: 'scheduled',
      PUBLISHING: 'scheduled',
      PUBLISHED: 'published',
      FAILED: 'failed',
      SKIPPED: 'failed',
    });

    // The wire shape is fixed: no raw enum, and the article fields are always present.
    expect(Object.keys(res.body).sort()).toEqual(
      ['counters', 'days', 'from', 'timezone', 'to'].sort(),
    );
    expect(Object.keys(res.body.days[0]).sort()).toEqual(['date', 'items']);
    expect(Object.keys(res.body.days[0].items[0]).sort()).toEqual(
      [
        'articleId',
        'articleType',
        'createdAt',
        'id',
        'instructions',
        'keywordId',
        'planStatus',
        'scheduledFor',
        'status',
        'title',
        'updatedAt',
      ].sort(),
    );
    for (const row of res.body.days[0].items) {
      expect(row.status).toBeNull();
      expect(row.articleId).toBeNull();
    }
  });

  it('S2 GET groups the rows by day, echoes the range and carries the article of a plan item', async () => {
    const res = await request(app.getHttpServer())
      .get(`${planUrl(calendarSite)}?from=${DAY_A}&to=${DAY_B}`)
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(200);
    expect(res.body.from).toBe(DAY_A);
    expect(res.body.to).toBe(DAY_B);
    expect(res.body.timezone).toBe(TZ);
    expect(res.body.days.map((day: { date: string }) => day.date)).toEqual([DAY_A, DAY_B]);
    expect(titlesOf(res.body)).toEqual(
      ['Día diez base', 'Día diez con artículo', 'Día doce'].sort(),
    );

    const rows = res.body.days[0].items as {
      id: string;
      scheduledFor: string;
      planStatus: string;
      articleId: string | null;
      status: string | null;
    }[];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      // The day is the day that was scheduled, never a timezone-shifted instant.
      expect(row.scheduledFor).toBe(DAY_A);
    }
    // The counters are site-wide (the S3 definitions), so the out-of-range rows count here too.
    expect(res.body.counters).toEqual({ review: 1, queued: 4 });

    const queuedRow = rows.find((row) => row.id === calendarQueuedItem);
    expect(queuedRow?.planStatus).toBe('queued');
    expect(queuedRow?.articleId).toBeNull();
    expect(queuedRow?.status).toBeNull();

    const readyRow = rows.find((row) => row.planStatus === 'review');
    expect(readyRow?.planStatus).not.toBe(PlanItemStatus.READY);
    expect(readyRow?.articleId).toBe(calendarReadyArticle);
    // PENDING_REVIEW is article `review` on the wire, per the second S3 mapping.
    expect(readyRow?.status).toBe('review');
  });

  it('S2 GET from/to excludes the rows outside the range, and a wider range brings them back', async () => {
    const inside = await request(app.getHttpServer())
      .get(`${planUrl(calendarSite)}?from=${DAY_A}&to=${DAY_A}`)
      .set('Authorization', bearer(ownerA));

    expect(inside.status).toBe(200);
    expect(inside.body.days.map((day: { date: string }) => day.date)).toEqual([DAY_A]);
    expect(titlesOf(inside.body)).not.toContain('Fuera por abajo');
    expect(titlesOf(inside.body)).not.toContain('Fuera por arriba');

    const wide = await request(app.getHttpServer())
      .get(
        `${planUrl(calendarSite)}?from=${shiftDay(DAY_A, -1)}&to=${shiftDay(DAY_B, 1)}`,
      )
      .set('Authorization', bearer(ownerA));

    expect(wide.status).toBe(200);
    expect(titlesOf(wide.body)).toContain('Fuera por abajo');
    expect(titlesOf(wide.body)).toContain('Fuera por arriba');
    expect(wide.body.days.map((day: { date: string }) => day.date)).toEqual([
      shiftDay(DAY_A, -1),
      DAY_A,
      DAY_B,
      shiftDay(DAY_B, 1),
    ]);
  });

  it('S2 POST answers 201, stores the day as given and the calendar returns it in that day', async () => {
    const res = await request(app.getHttpServer())
      .post(planUrl(crudSite))
      .set('Authorization', bearer(ownerA))
      .send({
        keywordId: ownKeyword,
        title: 'Tema nuevo',
        scheduledFor: DAY_A,
        articleType: ArticleType.HOW_TO,
        instructions: 'Escribe con datos propios.',
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      keywordId: ownKeyword,
      title: 'Tema nuevo',
      scheduledFor: DAY_A,
      articleType: ArticleType.HOW_TO,
      instructions: 'Escribe con datos propios.',
      planStatus: 'queued',
      articleId: null,
      status: null,
    });
    expect(res.body.id).toEqual(expect.any(String));

    // The `@db.Date` column keeps the wall-clock day: a UTC-shifted write would land on DAY_A-1.
    const stored = await prisma.contentPlanItem.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(dayOf(stored.scheduledFor)).toBe(DAY_A);
    expect(stored.status).toBe(PlanItemStatus.QUEUED);
    expect(stored.websiteId).toBe(crudSite);

    const calendar = await request(app.getHttpServer())
      .get(`${planUrl(crudSite)}?from=${DAY_A}&to=${DAY_A}`)
      .set('Authorization', bearer(ownerA));

    expect(calendar.status).toBe(200);
    expect(calendar.body.days).toHaveLength(1);
    expect(calendar.body.days[0].date).toBe(DAY_A);
    expect(calendar.body.days[0].items.map((row: { id: string }) => row.id)).toContain(res.body.id);
  });

  it('S2 POST accepts the optional fields alone and answers with the EXPLAINER default', async () => {
    const res = await request(app.getHttpServer())
      .post(planUrl(crudSite))
      .set('Authorization', bearer(ownerA))
      .send({ scheduledFor: DAY_B });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      keywordId: null,
      title: null,
      scheduledFor: DAY_B,
      articleType: ArticleType.EXPLAINER,
      instructions: null,
      planStatus: 'queued',
    });

    // A form that clears its optional selects sends nulls; they mean "absent", never an id to
    // look up, and never a 500 from a nullable filter.
    const nulls = await request(app.getHttpServer())
      .post(planUrl(crudSite))
      .set('Authorization', bearer(ownerA))
      .send({ scheduledFor: shiftDay(DAY_B, 1), keywordId: null, title: null, instructions: null });

    expect(nulls.status).toBe(201);
    expect(nulls.body).toMatchObject({ keywordId: null, title: null, instructions: null });
  });

  it('S2 POST with a keyword of another website answers 400 keyword_not_found and inserts nothing', async () => {
    const before = await storedItemCount(crudSite);

    // Both sites belong to the caller's account, so this is the service's scoping check, not the
    // guard's: a plan item of site A must never point at a keyword of site B.
    const res = await request(app.getHttpServer())
      .post(planUrl(crudSite))
      .set('Authorization', bearer(ownerA))
      .send({ keywordId: foreignKeywordSameAccount, scheduledFor: DAY_A });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('keyword_not_found');
    expect(await storedItemCount(crudSite)).toBe(before);

    const otherAccount = await request(app.getHttpServer())
      .post(planUrl(crudSite))
      .set('Authorization', bearer(ownerA))
      .send({ keywordId: foreignKeywordOtherAccount, scheduledFor: DAY_A });

    expect(otherAccount.status).toBe(400);
    expect(otherAccount.body.code).toBe('keyword_not_found');
    expect(await storedItemCount(crudSite)).toBe(before);
  });

  it('S2 PATCH changes title, day and instructions and keeps the derived status', async () => {
    const item = await prisma.contentPlanItem.create({
      data: {
        websiteId: crudSite,
        scheduledFor: atDay(DAY_A),
        status: PlanItemStatus.WRITING,
        title: 'Antes del parche',
        instructions: 'Instrucciones viejas.',
      },
    });

    const res = await request(app.getHttpServer())
      .patch(`${planUrl(crudSite)}/${item.id}`)
      .set('Authorization', bearer(ownerA))
      .send({
        title: 'Después del parche',
        scheduledFor: DAY_B,
        instructions: 'Instrucciones nuevas.',
      });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: item.id,
      title: 'Después del parche',
      scheduledFor: DAY_B,
      instructions: 'Instrucciones nuevas.',
      planStatus: 'writing',
    });

    const stored = await prisma.contentPlanItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(stored.title).toBe('Después del parche');
    expect(dayOf(stored.scheduledFor)).toBe(DAY_B);
    expect(stored.instructions).toBe('Instrucciones nuevas.');
    expect(stored.status).toBe(PlanItemStatus.WRITING);
  });

  it('S2 PATCH a plan item of another website answers 404 plan_item_not_found and keeps the row', async () => {
    const res = await request(app.getHttpServer())
      .patch(`${planUrl(crudSite)}/${foreignItem}`)
      .set('Authorization', bearer(ownerA))
      .send({ title: 'Secuestrado' });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('plan_item_not_found');

    const stored = await prisma.contentPlanItem.findUniqueOrThrow({ where: { id: foreignItem } });
    expect(stored.title).toBe('Ajeno que no se toca');
    expect(stored.websiteId).toBe(foreignSite);
  });

  it('S2 DELETE removes an own plan item with 204 and answers 404 for an unknown id', async () => {
    const created = await request(app.getHttpServer())
      .post(planUrl(crudSite))
      .set('Authorization', bearer(ownerA))
      .send({ title: 'Borrar propio', scheduledFor: DAY_A });
    expect(created.status).toBe(201);

    const res = await request(app.getHttpServer())
      .delete(`${planUrl(crudSite)}/${created.body.id}`)
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(204);
    expect(res.body).toEqual({});
    expect(await prisma.contentPlanItem.findUnique({ where: { id: created.body.id } })).toBeNull();

    // Same id again: the row is gone, so it is an unknown id like any other.
    const again = await request(app.getHttpServer())
      .delete(`${planUrl(crudSite)}/${created.body.id}`)
      .set('Authorization', bearer(ownerA));

    expect(again.status).toBe(404);
    expect(again.body.code).toBe('plan_item_not_found');
  });

  it('S2 DELETE a plan item of another website answers 404 plan_item_not_found and keeps it', async () => {
    const res = await request(app.getHttpServer())
      .delete(`${planUrl(crudSite)}/${foreignItem}`)
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('plan_item_not_found');
    expect(await prisma.contentPlanItem.findUnique({ where: { id: foreignItem } })).not.toBeNull();
  });

  it('S2 GET articles/counts answers the exact S3 numbers for a mixed fixture', async () => {
    const res = await request(app.getHttpServer())
      .get(countsUrl(countsSite))
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(200);
    // review = the two PENDING_REVIEW articles; queued = QUEUED, RESEARCHING, WRITING,
    // SCHEDULED and PUBLISHING — READY, APPROVED, PUBLISHED, FAILED and SKIPPED do not count.
    expect(res.body).toEqual({ review: 2, queued: 5 });
  });

  it('S2 GET rejects an invalid day, an impossible day and an inverted range', async () => {
    const notADay = await request(app.getHttpServer())
      .get(`${planUrl(calendarSite)}?from=ayer&to=${DAY_A}`)
      .set('Authorization', bearer(ownerA));

    expect(notADay.status).toBe(400);
    expect(notADay.body.code).toBe('plan_day_invalid');

    // `2026-02-30` matches the shape and is not a day; a Date would silently roll it to March.
    const impossible = await request(app.getHttpServer())
      .get(`${planUrl(calendarSite)}?from=2026-02-30&to=${DAY_A}`)
      .set('Authorization', bearer(ownerA));

    expect(impossible.status).toBe(400);
    expect(impossible.body.code).toBe('plan_day_invalid');

    const inverted = await request(app.getHttpServer())
      .get(`${planUrl(calendarSite)}?from=${DAY_B}&to=${DAY_A}`)
      .set('Authorization', bearer(ownerA));

    expect(inverted.status).toBe(400);
    expect(inverted.body.code).toBe('plan_range_invalid');

    // The body follows the same rule: `scheduledFor` is a day, not an instant.
    const before = await storedItemCount(crudSite);
    const badBody = await request(app.getHttpServer())
      .post(planUrl(crudSite))
      .set('Authorization', bearer(ownerA))
      .send({ scheduledFor: `${DAY_A}T00:00:00.000Z` });

    expect(badBody.status).toBe(400);
    expect(badBody.body.code).toBe('plan_day_invalid');
    expect(await storedItemCount(crudSite)).toBe(before);
  });

  it('S2 GET without a range defaults to the current week in the site timezone', async () => {
    const res = await request(app.getHttpServer())
      .get(planUrl(weekSite))
      .set('Authorization', bearer(ownerA));

    expect(res.status).toBe(200);
    expect(res.body.timezone).toBe(TZ);

    const today = todayIn(TZ);
    expect(res.body.from <= today).toBe(true);
    expect(today <= res.body.to).toBe(true);
    // Monday-based week: the start is a Monday and the end is its Sunday.
    expect(atDay(res.body.from).getUTCDay()).toBe(1);
    expect(res.body.to).toBe(shiftDay(res.body.from, 6));

    const titles = titlesOf(res.body);
    expect(titles).toContain('Semana actual');
    expect(titles).not.toContain('Mes pasado');
  });

  it('S2 EDITOR may create, patch and delete plan items', async () => {
    const created = await request(app.getHttpServer())
      .post(planUrl(crudSite))
      .set('Authorization', bearer(editorA))
      .send({ title: 'Editor uno', scheduledFor: DAY_A });

    expect(created.status).toBe(201);

    const patched = await request(app.getHttpServer())
      .patch(`${planUrl(crudSite)}/${created.body.id}`)
      .set('Authorization', bearer(editorA))
      .send({ title: 'Editor dos' });

    expect(patched.status).toBe(200);
    expect(patched.body.title).toBe('Editor dos');

    const removed = await request(app.getHttpServer())
      .delete(`${planUrl(crudSite)}/${created.body.id}`)
      .set('Authorization', bearer(editorA));

    expect(removed.status).toBe(204);
    expect(await prisma.contentPlanItem.findUnique({ where: { id: created.body.id } })).toBeNull();
  });
});
