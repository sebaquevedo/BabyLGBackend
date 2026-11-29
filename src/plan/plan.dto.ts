import { Transform, type TransformFnParams } from 'class-transformer';
import { IsEnum, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { ArticleType } from '../prisma/generated/client.js';

/** Same trim-then-reject-empty rule the keywords module applies to a term. */
const trimmed = ({ value }: TransformFnParams): unknown =>
  typeof value === 'string' ? value.trim() : value;

/**
 * The range is optional as a pair: absent, it defaults to the current week in the site's timezone;
 * a lone bound is a single day. The shape of a day is checked by the service (`plan_day_invalid`),
 * because it is the same `YYYY-MM-DD` rule the body follows and duplicating it in a decorator would
 * let `2026-02-30` through.
 */
export class PlanQueryDto {
  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;
}

/**
 * A plan item is a topic plus the day it is due. `title` is optional because a keyword can carry
 * the topic on its own, and `instructions` is the free-text brief the writer job receives.
 */
export class CreatePlanItemDto {
  /** `null` and an absent key mean the same thing: a topic without a keyword yet. */
  @IsOptional()
  @IsString()
  keywordId?: string | null;

  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title?: string;

  /** `YYYY-MM-DD`, a day in the site's timezone. */
  @IsString()
  scheduledFor!: string;

  @IsOptional()
  @IsEnum(ArticleType)
  articleType?: ArticleType;

  @IsOptional()
  @IsString()
  instructions?: string | null;
}

/**
 * Only the three things a planner moves: the topic, the day and the brief. `null` clears the
 * text fields, which is what the UI sends when a title or a brief is removed.
 */
export class UpdatePlanItemDto {
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title?: string | null;

  /** `YYYY-MM-DD`, a day in the site's timezone. */
  @IsOptional()
  @IsString()
  scheduledFor?: string;

  @IsOptional()
  @IsString()
  instructions?: string | null;
}
