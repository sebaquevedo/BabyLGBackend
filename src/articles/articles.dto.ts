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
