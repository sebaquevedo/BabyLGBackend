import { IsOptional, IsString } from 'class-validator';

/**
 * The three filters of the article list, all optional and independent.
 *
 * Their values are validated in the service, not here: a bad `status` has to answer the contract's
 * `{ code: 'article_status_invalid' }` and a bad day `article_day_invalid`, while a decorator can
 * only produce Nest's default validation body. The vocabulary itself lives in `plan-status.ts`
 * (S3 owns both state machines), so it is not restated as an `@IsIn([...])` here.
 */
export class ArticleQueryDto {
  /** One derived wire value: `draft`, `review`, `approved`, `published` or `failed`. */
  @IsOptional()
  @IsString()
  status?: string;

  /** `YYYY-MM-DD`, a day in the site's own timezone. A lone bound is a single day. */
  @IsOptional()
  @IsString()
  from?: string;

  /** `YYYY-MM-DD`, a day in the site's own timezone. */
  @IsOptional()
  @IsString()
  to?: string;
}

/**
 * The editor's save (S10): the five fields an edit may change, all optional and independent.
 *
 * Same split as `ArticleQueryDto`: the decorators check **types only**, because every rule the
 * contract names has its own code and the service is what emits it — an empty title is
 * `article_title_invalid`, a bad slug shape is `article_slug_invalid` and a taken slug is
 * `article_slug_taken`. A decorator can only answer Nest's default validation body, so the rules
 * live in the service and this class stays a shape.
 *
 * Nothing else is here on purpose: `status`, `approvedById`/`approvedAt`, `model`/`promptVersion`,
 * `wpPostId`/`publishedAt`, `heroAssetId` and `planItemId` are not editable, and with
 * `forbidNonWhitelisted` on the global pipe a body that carries one of them is refused outright.
 */
export class UpdateArticleDto {
  @IsOptional()
  @IsString()
  title?: string;

  /** The post body as HTML. Its `wordCount` is recomputed from it whenever it changes. */
  @IsOptional()
  @IsString()
  bodyHtml?: string;

  @IsOptional()
  @IsString()
  metaTitle?: string;

  @IsOptional()
  @IsString()
  metaDescription?: string;

  /** Lowercase kebab-case, unique inside the website (`@@unique([websiteId, slug])`). */
  @IsOptional()
  @IsString()
  slug?: string;
}
