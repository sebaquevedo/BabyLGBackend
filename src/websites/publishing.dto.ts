import { IsBoolean, IsInt, IsObject, IsOptional, IsString, Max, Min } from 'class-validator';

/**
 * WP-side defaults stored in `Integration.meta.wpDefaults` (S3): no new table. The DTO only
 * carries the container; the shape (which keys, which types) is validated in the service so a
 * wrong shape answers `400 { code: "wp_defaults_invalid" }` instead of validator noise — the
 * same split the websites module uses for `timezone_invalid`.
 */
export interface WpDefaults {
  category?: string;
  tags?: string[];
  author?: string;
  /** Draft or published post status for WP-only defaults; the queue applies its own policy. */
  defaultStatus?: 'draft' | 'publish';
  featuredImage?: boolean;
}

export interface PublishingSettingsDto {
  autoPublish: boolean;
  publishHour: number;
  timezone: string;
  /** No connector key support in this slice: application passwords only (transport A). */
  connector: boolean;
  wpDefaults: WpDefaults | null;
}

export class UpdatePublishingSettingsDto {
  @IsOptional()
  @IsBoolean()
  autoPublish?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(23)
  publishHour?: number;

  @IsOptional()
  @IsString()
  timezone?: string;

  /**
   * Accepted as an opaque object here; the service validates keys and value shapes and rejects
   * anything unknown under `wp_defaults_invalid`.
   */
  @IsOptional()
  @IsObject()
  wpDefaults?: Record<string, unknown>;
}
