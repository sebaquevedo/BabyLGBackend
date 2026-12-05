import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Integration } from '../prisma/generated/client.js';
import { Prisma, IntegrationKind, IntegrationStatus, Role } from '../prisma/generated/client.js';
import { decryptCredentials, encryptCredentials } from './crypto.js';
import { appendQuery, isLoopbackSiteUrl, restBaseUrl, resolveRestStyle } from './wordpress-rest-base.js';
import type { ConnectIntegrationDto } from './dto/integration.dto.js';

/** Roles allowed to mutate an integration. EDITOR reads the list only. */
const WRITE_ROLES: Role[] = [Role.OWNER, Role.ADMIN];

/**
 * Encrypted shape of `Integration.credentials`. Transport A (application passwords) is the only
 * implemented protocol in this slice; transport B is stored but its protocol is a later slice.
 */
interface StoredCredentials {
  mode: 'app-password' | 'connector';
  username?: string;
  appPassword?: string;
  apiKey?: string;
}

/** Public row shape — deliberately excludes anything derived from the credentials. */
export interface IntegrationRow {
  kind: IntegrationKind;
  status: IntegrationStatus;
  lastSyncAt: Date | null;
  lastError: string | null;
}

export interface TestResult {
  ok: boolean;
  latencyMs: number;
}

@Injectable()
export class IntegrationsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(userId: string, websiteId: string): Promise<IntegrationRow[]> {
    await this.assertAccess(userId, websiteId, false);
    const rows = await this.prisma.integration.findMany({
      where: { websiteId },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(toRow);
  }

  /**
   * Upsert of the unique `(websiteId, kind)` row. Reconnecting always resets the status machine:
   * the new credentials are different, so the previous validation no longer applies.
   */
  async connect(
    userId: string,
    websiteId: string,
    kindName: string,
    dto: ConnectIntegrationDto,
  ): Promise<IntegrationRow & { url: string }> {
    await this.assertAccess(userId, websiteId, true);

    const kind = assertWordPressKind(kindName);

    const url = normalizeSiteUrl(dto.url ?? '');
    // A real site is a bare domain. A loopback address (`localhost:8080`, `127.0.0.1`) is not — it
    // has no dot to speak of — and is accepted so a local WordPress can be connected to at all;
    // `schemeFor` is what then decides it may only ever be reached over plain http when
    // `WORDPRESS_ALLOW_INSECURE=1` says so for this machine, and never for a public host.
    if (!isBareDomain(url) && !isLoopbackSiteUrl(url)) {
      throw badRequest('url_invalid', 'That does not look like a website URL.');
    }

    if (dto.mode !== 'app-password' && dto.mode !== 'connector') {
      throw badRequest('mode_invalid', 'The mode must be app-password or connector.');
    }

    let credentials: StoredCredentials;
    if (dto.mode === 'app-password') {
      if (isEmpty(dto.username) || isEmpty(dto.appPassword)) {
        throw badRequest(
          'app_password_invalid',
          'App-password mode requires a username and an application password.',
        );
      }
      credentials = { mode: 'app-password', username: dto.username, appPassword: dto.appPassword };
    } else {
      if (isEmpty(dto.apiKey)) {
        throw badRequest('connector_body_invalid', 'Connector mode requires an apiKey.');
      }
      // Stored like transport A; the connector protocol itself is a later slice.
      credentials = { mode: 'connector', apiKey: dto.apiKey };
    }

    const envelope = encryptCredentials(
      credentials as unknown as Record<string, unknown>,
      encryptionKey(),
    );

    // Reconnect must never wipe meta managed by other features (publishing wpDefaults,
    // canManageOptions from the validation ping): merge into the existing meta, only the
    // url is owned by connect.
    const existing = await this.prisma.integration.findUnique({
      where: { websiteId_kind: { websiteId, kind } },
    });
    const meta = { ...((existing?.meta ?? {}) as Record<string, unknown>), url };

    const row = await this.prisma.integration.upsert({
      where: { websiteId_kind: { websiteId, kind } },
      create: {
        websiteId,
        kind,
        status: IntegrationStatus.PENDING,
        credentials: envelope,
        meta,
      },
      update: {
        status: IntegrationStatus.PENDING,
        credentials: envelope,
        meta,
        lastError: null,
      },
    });

    return { ...toRow(row), url };
  }

  /**
   * The validation ping (transport A): a plain HTTPS call to the WordPress REST `users/me` endpoint
   * with Basic auth. Reachable failures are mapped to `ok:false` — they must never bubble up as
   * a 500, because a bad application password is a normal, expected user situation.
   *
   * The REST base comes from the same discovery the publishing transport uses (S11), so a site that
   * only answers `index.php?rest_route=` connects here too instead of failing as `wp_unreachable`
   * for a routing reason. Discovery happens inside this `try`: a probe that times out or cannot
   * reach the host is exactly the `wp_timeout`/`wp_unreachable` this method already reports.
   */
  async test(userId: string, websiteId: string, kindName: string): Promise<TestResult> {
    await this.assertAccess(userId, websiteId, true);

    const kind = assertWordPressKind(kindName);
    const row = await this.prisma.integration.findUnique({
      where: { websiteId_kind: { websiteId, kind } },
    });

    const stored = row?.credentials;
    if (typeof stored !== 'string') {
      throw new ConflictException({
        code: 'not_connected',
        message: 'There are no stored credentials to test. Connect first.',
      });
    }

    const credentials = decryptCredentials(stored, encryptionKey()) as unknown as StoredCredentials;
    const meta = (row?.meta ?? {}) as Record<string, unknown>;

    if (credentials.mode === 'connector') {
      // The plugin protocol is a later slice: do not fake a result, do not move the row.
      return { ok: false, latencyMs: 0 };
    }

    const started = Date.now();
    let ok = false;
    let canManageOptions = false;
    let reason = 'wp_unreachable';

    try {
      const host = siteUrl(meta);
      const timeoutMs = pingTimeoutMs();
      const base = restBaseUrl(host, await resolveRestStyle(host, fetch, timeoutMs));
      const response = await fetch(appendQuery(`${base}/users/me`, 'context=edit'), {
        headers: {
          Authorization: `Basic ${Buffer.from(
            `${String(credentials.username ?? '')}:${String(credentials.appPassword ?? '')}`,
          ).toString('base64')}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      reason =
        response.status === 401 || response.status === 403 ? 'wp_auth_failed' : 'wp_unreachable';
      if (response.ok) {
        // Success means 2xx with a JSON body; `capabilities.level_10` marks a site admin.
        const body = (await response.json().catch(() => null)) as
          | { capabilities?: Record<string, unknown> }
          | null;
        if (body) {
          ok = true;
          canManageOptions = Boolean(body.capabilities && 'level_10' in body.capabilities);
        }
      }
    } catch (error) {
      reason = isTimeout(error) ? 'wp_timeout' : 'wp_unreachable';
    }

    const latencyMs = Date.now() - started;

    if (ok) {
      await this.prisma.integration.update({
        where: { id: row!.id },
        data: {
          status: IntegrationStatus.CONNECTED,
          lastSyncAt: new Date(),
          lastError: null,
          meta: { ...meta, canManageOptions },
        },
      });
    } else {
      await this.prisma.integration.update({
        where: { id: row!.id },
        data: { status: IntegrationStatus.ERROR, lastError: reason },
      });
    }

    return { ok, latencyMs };
  }

  /** Wipe everything secret, keep `lastSyncAt` (it already happened, disconnected or not). */
  async disconnect(userId: string, websiteId: string, kindName: string): Promise<void> {
    await this.assertAccess(userId, websiteId, true);

    const kind = assertWordPressKind(kindName);
    await this.prisma.integration.updateMany({
      where: { websiteId, kind },
      data: {
        status: IntegrationStatus.DISCONNECTED,
        credentials: Prisma.DbNull,
        meta: Prisma.DbNull,
        lastError: null,
      },
    });
  }

  /**
   * Service-level mirror of `WebsiteGuard` + `RolesGuard`, so the tenancy and role rules are
   * enforceable (and testable) below the HTTP layer as well: a foreign site answers 404 —
   * never 403 — and mutations require OWNER/ADMIN.
   */
  private async assertAccess(userId: string, websiteId: string, write: boolean): Promise<void> {
    const website = await this.prisma.website.findFirst({
      where: { id: websiteId, account: { memberships: { some: { userId } } } },
    });
    if (!website) {
      throw new NotFoundException({
        code: 'website_not_found',
        message: 'The website was not found.',
      });
    }

    if (!write) return;

    const membership = await this.prisma.membership.findFirst({
      where: { accountId: website.accountId, userId },
    });
    if (!membership || !WRITE_ROLES.includes(membership.role)) {
      throw new ForbiddenException({
        code: 'forbidden_role',
        message: 'Only an owner or admin can manage integrations.',
      });
    }
  }
}

function toRow(row: Integration): IntegrationRow {
  return {
    kind: row.kind,
    status: row.status,
    lastSyncAt: row.lastSyncAt,
    lastError: row.lastError,
  };
}

function siteUrl(meta: Record<string, unknown>): string {
  return String(meta.url ?? '');
}

function assertWordPressKind(kindName: string): IntegrationKind {
  const match = Object.values(IntegrationKind).find(
    (k) => k.toLowerCase() === kindName.toLowerCase(),
  );
  if (!match || match !== IntegrationKind.WORDPRESS) {
    throw badRequest('kind_invalid', 'That integration kind does not exist.');
  }
  return match;
}

/**
 * `https://WWW.Kinesilk.cl/`, `kinesilk.cl/` and `WWW.kinesilk.cl` are the same site; the URL is
 * stored in the same bare-domain shape the websites module stores its `domain` column, because
 * the connector builds URLs from it.
 */
export function normalizeSiteUrl(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/.*$/, '');
}

/** The stored shape: bare host, at least one dot, no scheme, no path, no trailing slash. */
const BARE_DOMAIN = /^(?=.{3,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

function isBareDomain(domain: string): boolean {
  return BARE_DOMAIN.test(domain);
}

function isEmpty(value: string | undefined): boolean {
  return typeof value !== 'string' || value.trim().length === 0;
}

function badRequest(code: string, message: string): BadRequestException {
  return new BadRequestException({ code, message });
}

function encryptionKey(): string {
  const key = process.env.CREDENTIALS_ENCRYPTION_KEY;
  if (!key) {
    throw new Error(
      'credentials_encryption_key_invalid: CREDENTIALS_ENCRYPTION_KEY must be 32 hex-encoded bytes',
    );
  }
  return key;
}

function pingTimeoutMs(): number {
  const parsed = Number(process.env.WORDPRESS_CONNECTOR_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10_000;
}

function isTimeout(error: unknown): boolean {
  const name = (error as { name?: string })?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}
