import { Test } from '@nestjs/testing';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpException } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { IntegrationsService } from './integrations.service.js';
import { decryptCredentials } from './crypto.js';
import { IntegrationKind, Role } from '../prisma/generated/client.js';

/**
 * Integration tests against the real database: the value of this module is the composition of
 * encryption, the (websiteId, kind) unique row and the status machine, and a mocked Prisma would
 * happily confirm a state machine that never stores anything.
 *
 * External calls are stubbed: the WordPress validation ping is the one true network edge of the
 * service, and every observable is captured through the stored row + returned payload.
 *
 * Every fixture is namespaced under an account whose name ends in `@test.citera.local` and is
 * removed in afterAll.
 */
const TAG = '@int.test.citera.local';
// 32 raw bytes hex-encoded, same shape the env var carries.
const KEY = Buffer.alloc(32, 7).toString('hex');

/** Asserts a rejected promise is the exact typed error: HTTP status plus `{ code }` body. */
async function expectError(promise: Promise<unknown>, status: number, code: string): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HttpException);
  expect((caught as HttpException).getStatus()).toBe(status);
  expect((caught as HttpException).getResponse()).toMatchObject({ code });
}

describe('IntegrationsService — /websites/:id/integrations', () => {
  let service: IntegrationsService;
  let prisma: PrismaService;
  let ownerId: string;
  let websiteId: string;
  let editorId: string; // member of the same account, role EDITOR
  let foreignerId: string; // member of another account only

  beforeEach(async () => {
    process.env.CREDENTIALS_ENCRYPTION_KEY = KEY;
    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule],
      providers: [IntegrationsService],
    }).compile();
    service = moduleRef.get(IntegrationsService);
    prisma = moduleRef.get(PrismaService);
    await prisma.$connect();

    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const owner = await prisma.user.create({
      data: { email: `int-owner-${stamp}${TAG}`, name: 'Owner', passwordHash: 'scrypt$x$y' },
    });
    ownerId = owner.id;
    const editor = await prisma.user.create({
      data: { email: `int-editor-${stamp}${TAG}`, name: 'Editor', passwordHash: 'scrypt$x$y' },
    });
    editorId = editor.id;
    const foreigner = await prisma.user.create({
      data: { email: `int-foreign-${stamp}${TAG}`, name: 'Foreigner', passwordHash: 'scrypt$x$y' },
    });
    foreignerId = foreigner.id;

    const account = await prisma.account.create({ data: { name: `Integraciones ${stamp}` } });
    const foreignAccount = await prisma.account.create({ data: { name: `Otro ${stamp}` } });
    await prisma.membership.create({ data: { accountId: account.id, userId: ownerId, role: Role.OWNER } });
    await prisma.membership.create({ data: { accountId: account.id, userId: editorId, role: Role.EDITOR } });
    await prisma.membership.create({
      data: { accountId: foreignAccount.id, userId: foreignerId, role: Role.OWNER },
    });

    const website = await prisma.website.create({
      data: { accountId: account.id, name: 'Kinesilk', domain: `kinesilk-${stamp}.cl` },
    });
    websiteId = website.id;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await prisma.user.deleteMany({ where: { email: { endsWith: TAG } } });
    await prisma.$disconnect();
  });

  const connectPayload = {
    url: 'https://www.Kinesilk.cl/',
    mode: 'app-password' as const,
    username: 'oli',
    appPassword: 'wp secret 1234',
  };

  describe('connect', () => {
    it('S1 stores app-password credentials encrypted at rest and answers PENDING without leaking anything', async () => {
      const response = await service.connect(ownerId, websiteId, 'wordpress', connectPayload);

      // Connect answers the list row shape plus the normalised url.
      expect(response).toMatchObject({
        kind: 'WORDPRESS',
        status: 'PENDING',
        lastSyncAt: null,
        lastError: null,
        url: 'kinesilk.cl',
      });
      expect(Object.keys(response).sort()).toEqual(['kind', 'lastError', 'lastSyncAt', 'status', 'url'].sort());
      const raw = JSON.stringify(response);
      expect(raw).not.toContain(connectPayload.appPassword);
      expect(raw).not.toContain(connectPayload.username);

      const row = await prisma.integration.findUniqueOrThrow({
        where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
      });
      expect(row.status).toBe('PENDING');
      expect(row.lastError).toBeNull();
      expect(typeof row.credentials).toBe('string');
      const stored = String(row.credentials);
      expect(stored).not.toContain('wp secret 1234');
      expect(decryptCredentials(stored, KEY)).toEqual({
        mode: 'app-password',
        username: 'oli',
        appPassword: 'wp secret 1234',
      });
    });

    it('S6 unknown kind → 400 kind_invalid and nothing stored', async () => {
      await expectError(
        service.connect(ownerId, websiteId, 'google_search_console', { ...connectPayload }),
        400,
        'kind_invalid',
      );
      expect(await prisma.integration.count({ where: { websiteId } })).toBe(0);
    });

    it('S6 a url that is not a site → 400 url_invalid and nothing stored', async () => {
      await expectError(
        service.connect(ownerId, websiteId, 'wordpress', { ...connectPayload, url: 'no es un url' }),
        400,
        'url_invalid',
      );
      expect(await prisma.integration.count({ where: { websiteId } })).toBe(0);
    });

    it('S12 accepts a loopback address as a site, which the bare-domain rule alone refuses', async () => {
      const response = await service.connect(ownerId, websiteId, 'wordpress', {
        ...connectPayload,
        url: 'http://localhost:8090/',
      });

      // Stored in the same bare `host:port` shape the connector builds URLs from.
      expect(response).toMatchObject({ url: 'localhost:8090', status: 'PENDING' });
      const row = await prisma.integration.findUniqueOrThrow({
        where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
      });
      expect(row.meta).toMatchObject({ url: 'localhost:8090' });
    });

    it('S6 unknown mode → 400 mode_invalid and nothing stored', async () => {
      await expectError(
        service.connect(ownerId, websiteId, 'wordpress', { ...connectPayload, mode: 'basic' }),
        400,
        'mode_invalid',
      );
      expect(await prisma.integration.count({ where: { websiteId } })).toBe(0);
    });

    it('S6 app-password mode without username/appPassword → 400 app_password_invalid and nothing stored', async () => {
      await expectError(
        service.connect(ownerId, websiteId, 'wordpress', { url: connectPayload.url, mode: 'app-password' }),
        400,
        'app_password_invalid',
      );
      await expectError(
        service.connect(ownerId, websiteId, 'wordpress', {
          url: connectPayload.url,
          mode: 'app-password',
          username: 'oli',
        }),
        400,
        'app_password_invalid',
      );
      expect(await prisma.integration.count({ where: { websiteId } })).toBe(0);
    });

    it('S6 connector mode without apiKey → 400 connector_body_invalid and nothing stored', async () => {
      await expectError(
        service.connect(ownerId, websiteId, 'wordpress', { url: connectPayload.url, mode: 'connector' }),
        400,
        'connector_body_invalid',
      );
      expect(await prisma.integration.count({ where: { websiteId } })).toBe(0);
    });

    it('S4 reconnecting the same kind upserts the unique row and resets the status machine', async () => {
      const first = await service.connect(ownerId, websiteId, 'wordpress', connectPayload);
      expect(first.status).toBe('PENDING');

      // Simulate a row that went through the machine, so the reset is observable.
      await prisma.integration.update({
        where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
        data: { status: 'ERROR', lastError: 'wp_auth_failed' },
      });

      const again = await service.connect(ownerId, websiteId, 'wordpress', {
        url: 'kinesilk.cl',
        mode: 'app-password',
        username: 'oli',
        appPassword: 'nueva clave 9876',
      });

      expect(again.status).toBe('PENDING');
      expect(again.lastError).toBeNull();
      const rows = await prisma.integration.findMany({ where: { websiteId } });
      expect(rows).toHaveLength(1);
      expect(decryptCredentials(String(rows[0]?.credentials), KEY)).toEqual({
        mode: 'app-password',
        username: 'oli',
        appPassword: 'nueva clave 9876',
      });
    });

    it('R3 reconnect merges meta instead of overwriting it: wpDefaults survive a reconnect', async () => {
      await service.connect(ownerId, websiteId, 'wordpress', connectPayload);

      // The publishing-settings feature stores its defaults here (CRITICAL finding
      // R3-reconnect-wipes-wpdefaults: the old update branch wiped this to { url }).
      await prisma.integration.update({
        where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
        data: { meta: { url: 'kinesilk.cl', wpDefaults: { category: 'news', tags: ['a'] } } },
      });

      await service.connect(ownerId, websiteId, 'wordpress', {
        url: 'kinesilk.cl',
        mode: 'app-password',
        username: 'oli',
        appPassword: 'nueva clave 9876',
      });

      const row = await prisma.integration.findUniqueOrThrow({
        where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
      });
      const meta = row.meta as { url: string; wpDefaults?: unknown };
      expect(meta.url).toBe('kinesilk.cl');
      expect(meta.wpDefaults).toEqual({ category: 'news', tags: ['a'] });
    });
  });

  describe('test', () => {
    let fetchSpy: MockInstance;

    function stubFetch(
      behavior: () => Promise<{ ok?: boolean; status: number; json: () => Promise<unknown> }>,
    ): void {
      fetchSpy = vi.fn(behavior);
      vi.stubGlobal('fetch', fetchSpy);
    }

    it('S6 testing without stored credentials → 409 not_connected', async () => {
      await expectError(service.test(ownerId, websiteId, 'wordpress'), 409, 'not_connected');
    });

    it('S2 a successful validation ping moves PENDING → CONNECTED, sets lastSyncAt and captures canManageOptions', async () => {
      await service.connect(ownerId, websiteId, 'wordpress', connectPayload);

      stubFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ id: 1, capabilities: { level_10: true, manage_options: true } }),
      }));

      const response = await service.test(ownerId, websiteId, 'wordpress');

      expect(response.ok).toBe(true);
      expect(response.latencyMs).toBeGreaterThanOrEqual(0);
      // The ping went to the normalised stored url with Basic auth. Call index 0 is the S11
      // discovery probe (it resolves the REST base once per site), so the ping is found by URL
      // instead of by position.
      expect(String((fetchSpy.mock.calls[0] as unknown as [string])[0])).toContain(
        '/wp-json/wp/v2/posts?per_page=1',
      );
      const [calledUrl, calledInit] = fetchSpy.mock.calls.find(([url]) =>
        String(url).includes('/users/me'),
      ) as unknown as [string, RequestInit];
      expect(calledUrl).toBe('https://kinesilk.cl/wp-json/wp/v2/users/me?context=edit');
      expect((calledInit.headers as Record<string, string>).Authorization).toBe(
        `Basic ${Buffer.from('oli:wp secret 1234').toString('base64')}`,
      );

      const row = await prisma.integration.findUniqueOrThrow({
        where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
      });
      expect(row.status).toBe('CONNECTED');
      expect(row.lastSyncAt).not.toBeNull();
      expect(row.lastError).toBeNull();
      expect(row.meta).toMatchObject({ url: 'kinesilk.cl', canManageOptions: true });
    });

    it('S2 an authentication failure stores ERROR + wp_auth_failed and still answers ok:false', async () => {
      await service.connect(ownerId, websiteId, 'wordpress', connectPayload);
      stubFetch(async () => ({ ok: false, status: 401, json: async () => ({ code: 'rest_cannot_create' }) }));

      const response = await service.test(ownerId, websiteId, 'wordpress');

      expect(response.ok).toBe(false);
      const row = await prisma.integration.findUniqueOrThrow({
        where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
      });
      expect(row.status).toBe('ERROR');
      expect(row.lastError).toBe('wp_auth_failed');
      expect(row.lastSyncAt).toBeNull();
    });

    it('S2 an unreachable site stores ERROR + wp_unreachable and still answers ok:false', async () => {
      await service.connect(ownerId, websiteId, 'wordpress', connectPayload);
      stubFetch(async () => {
        throw new TypeError('fetch failed');
      });

      const response = await service.test(ownerId, websiteId, 'wordpress');

      expect(response.ok).toBe(false);
      const row = await prisma.integration.findUniqueOrThrow({
        where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
      });
      expect(row.status).toBe('ERROR');
      expect(row.lastError).toBe('wp_unreachable');
    });

    it('S2 a timeout stores ERROR + wp_timeout and still answers ok:false', async () => {
      await service.connect(ownerId, websiteId, 'wordpress', connectPayload);
      stubFetch(async () => {
        throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      });

      const response = await service.test(ownerId, websiteId, 'wordpress');

      expect(response.ok).toBe(false);
      const row = await prisma.integration.findUniqueOrThrow({
        where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
      });
      expect(row.status).toBe('ERROR');
      expect(row.lastError).toBe('wp_timeout');
    });

    it('S4 a connector-mode integration answers ok:false without touching the stored PENDING row', async () => {
      await service.connect(ownerId, websiteId, 'wordpress', {
        url: connectPayload.url,
        mode: 'connector',
        apiKey: 'ck_secret',
      });

      const response = await service.test(ownerId, websiteId, 'wordpress');
      expect(response.ok).toBe(false);

      const row = await prisma.integration.findUniqueOrThrow({
        where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
      });
      expect(row.status).toBe('PENDING');
      expect(row.lastError).toBeNull();
    });
  });

  describe('disconnect', () => {
    it('S2 disconnect wipes credentials and meta, answers DISCONNECTED and keeps lastSyncAt', async () => {
      await service.connect(ownerId, websiteId, 'wordpress', connectPayload);
      const row = await prisma.integration.findUniqueOrThrow({
        where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
      });
      const syncAt = new Date('2026-11-20T12:00:00Z');
      await prisma.integration.update({
        where: { id: row.id },
        data: { status: 'CONNECTED', lastSyncAt: syncAt },
      });

      await service.disconnect(ownerId, websiteId, 'wordpress');

      const wiped = await prisma.integration.findUniqueOrThrow({
        where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
      });
      expect(wiped.status).toBe('DISCONNECTED');
      expect(wiped.credentials).toBeNull();
      expect(wiped.meta).toBeNull();
      expect(wiped.lastError).toBeNull();
      expect(wiped.lastSyncAt).toEqual(syncAt);
    });

    it('disconnecting a site that was never connected succeeds silently', async () => {
      await expect(service.disconnect(ownerId, websiteId, 'wordpress')).resolves.toBeUndefined();
      expect(await prisma.integration.count({ where: { websiteId } })).toBe(0);
    });
  });

  describe('list', () => {
    it('S4 lists the rows with the exact documented shape and never credentials', async () => {
      await service.connect(ownerId, websiteId, 'wordpress', connectPayload);

      const rows = await service.list(ownerId, websiteId);
      expect(rows).toHaveLength(1);
      expect(Object.keys(rows[0] as object).sort()).toEqual(
        ['kind', 'status', 'lastSyncAt', 'lastError'].sort(),
      );
      expect(JSON.stringify(rows)).not.toContain('wp secret 1234');
      expect(JSON.stringify(rows)).not.toContain('credentials');
    });
  });

  describe('tenancy and roles (S6)', () => {
    it('every operation on a foreign website answers 404 website_not_found, never 403', async () => {
      const foreignId = foreignerId;
      const payload = { ...connectPayload };
      await expectError(service.list(foreignId, websiteId), 404, 'website_not_found');
      await expectError(service.connect(foreignId, websiteId, 'wordpress', payload), 404, 'website_not_found');
      await expectError(service.test(foreignId, websiteId, 'wordpress'), 404, 'website_not_found');
      await expectError(service.disconnect(foreignId, websiteId, 'wordpress'), 404, 'website_not_found');
      expect(await prisma.integration.count({ where: { websiteId } })).toBe(0);
    });

    it('an EDITOR member can read but is 403 forbidden_role on every mutation', async () => {
      expect(await service.list(editorId, websiteId)).toEqual([]);
      await expectError(
        service.connect(editorId, websiteId, 'wordpress', connectPayload),
        403,
        'forbidden_role',
      );
      await expectError(service.test(editorId, websiteId, 'wordpress'), 403, 'forbidden_role');
      await expectError(service.disconnect(editorId, websiteId, 'wordpress'), 403, 'forbidden_role');
      expect(await prisma.integration.count({ where: { websiteId } })).toBe(0);
    });
  });
});
