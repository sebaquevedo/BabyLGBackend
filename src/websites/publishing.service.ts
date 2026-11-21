import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Website } from '../prisma/generated/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { Prisma, IntegrationKind } from '../prisma/generated/client.js';
import type {
  PublishingSettingsDto,
  UpdatePublishingSettingsDto,
  WpDefaults,
} from './publishing.dto.js';

/** WP defaults live inside `Integration.meta`, which may also carry other keys. */
type WordPressIntegration = {
  meta: unknown;
} | null;

@Injectable()
export class PublishingService {
  constructor(private readonly prisma: PrismaService) {}

  async getSettings(websiteId: string): Promise<PublishingSettingsDto> {
    const website = await this.prisma.website.findUnique({ where: { id: websiteId } });
    if (!website) throw notFound();

    const integration = await this.findWordPress(websiteId);
    return compose(website, integration);
  }

  /**
   * Partial update with merge semantics: absent keys keep their stored values, both on the
   * `Website` policy columns and inside `meta.wpDefaults`. Validation runs before any write so
   * a rejected body leaves every stored row untouched.
   */
  async updateSettings(
    websiteId: string,
    dto: UpdatePublishingSettingsDto,
  ): Promise<PublishingSettingsDto> {
    assertTimezone(dto.timezone);

    const website = await this.prisma.website.findUnique({ where: { id: websiteId } });
    if (!website) throw notFound();

    // Handled lazily: without a wpDefaults patch there is nothing to read or require.
    const integration = dto.wpDefaults === undefined ? null : await this.findWordPress(websiteId);
    if (dto.wpDefaults !== undefined && !integration) {
      // This slice never creates an Integration row just to host defaults: the site must be
      // connected (T3) before it can hold WP-side defaults.
      throw new BadRequestException({
        code: 'wordpress_not_connected',
        message: 'Connect WordPress before storing publishing defaults.',
      });
    }

    const merged = mergeWpDefaults(integration, dto.wpDefaults);

    return this.prisma.$transaction(async (tx) => {
      if (dto.autoPublish !== undefined || dto.publishHour !== undefined || dto.timezone !== undefined) {
        await tx.website.update({
          where: { id: websiteId },
          data: {
            ...(dto.autoPublish !== undefined ? { autoPublish: dto.autoPublish } : {}),
            ...(dto.publishHour !== undefined ? { publishHour: dto.publishHour } : {}),
            ...(dto.timezone !== undefined ? { timezone: dto.timezone } : {}),
          },
        });
      }

      let wordpress: WordPressIntegration = integration;
      if (merged) {
        const meta = isRecord(integration?.meta) ? integration.meta : {};
        wordpress = await tx.integration.update({
          where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
          // `WpDefaults` has no index signature, which Prisma's JSON input type requires;
          // the meta payload crosses that boundary through one explicit cast.
          data: { meta: { ...meta, wpDefaults: merged } as unknown as Prisma.InputJsonValue },
        });
      }

      // The read-back uses the request's own data, not another query: the transaction has
      // already established exactly these values.
      return compose(
        {
          autoPublish: dto.autoPublish ?? website.autoPublish,
          publishHour: dto.publishHour ?? website.publishHour,
          timezone: dto.timezone ?? website.timezone,
        },
        wordpress,
      );
    });
  }

  private async findWordPress(websiteId: string): Promise<WordPressIntegration> {
    const row = await this.prisma.integration.findUnique({
      where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
    });
    return row ? { meta: row.meta } : null;
  }
}

function compose(
  website: Pick<Website, 'autoPublish' | 'publishHour' | 'timezone'>,
  integration: WordPressIntegration,
): PublishingSettingsDto {
  return {
    autoPublish: website.autoPublish,
    publishHour: website.publishHour,
    timezone: website.timezone,
    // Transport B (citera-connector key) is a later slice; only application passwords exist.
    connector: false,
    wpDefaults: storedWpDefaults(integration),
  };
}

/** Stored garbage is not surfaced and does not block a later clean merge: it reads as null. */
function storedWpDefaults(integration: WordPressIntegration): WpDefaults | null {
  const meta = isRecord(integration?.meta) ? integration.meta : {};
  return isWpDefaults(meta.wpDefaults) ? meta.wpDefaults : null;
}

function mergeWpDefaults(
  integration: WordPressIntegration,
  patch: Record<string, unknown> | undefined,
): WpDefaults | undefined {
  if (patch === undefined) return undefined;

  if (!isWpDefaults(patch)) {
    throw new BadRequestException({
      code: 'wp_defaults_invalid',
      message: 'wpDefaults must only contain category, tags, author, defaultStatus and featuredImage.',
    });
  }

  const meta = isRecord(integration?.meta) ? integration.meta : {};
  const existing = isWpDefaults(meta.wpDefaults) ? meta.wpDefaults : {};

  // Partial merge: `existing` was already shape-checked, so the spread of a valid patch over
  // it can only produce a valid object; re-assert anyway before the write.
  const merged: WpDefaults = { ...existing, ...patch };
  if (!isWpDefaults(merged)) {
    throw new BadRequestException({
      code: 'wp_defaults_invalid',
      message: 'The resulting wpDefaults would be invalid.',
    });
  }
  return merged;
}

function isWpDefaults(value: unknown): value is WpDefaults {
  if (!isRecord(value)) return false;

  return Object.keys(value).every((key) => {
    switch (key) {
      case 'category':
      case 'author':
        return typeof value[key] === 'string';
      case 'tags':
        return Array.isArray(value[key]) && value[key].every((tag) => typeof tag === 'string');
      case 'defaultStatus':
        return value[key] === 'draft' || value[key] === 'publish';
      case 'featuredImage':
        return typeof value[key] === 'boolean';
      default:
        return false;
    }
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Same rule as `WebsitesService.assertTimezone`; duplicated only because that file is not in this work unit. */
function assertTimezone(timezone: string | undefined): void {
  if (!timezone) return;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw new BadRequestException({
      code: 'timezone_invalid',
      message: 'That timezone is not a valid IANA identifier.',
    });
  }
}

function notFound(): NotFoundException {
  return new NotFoundException({
    code: 'website_not_found',
    message: 'The website was not found.',
  });
}
