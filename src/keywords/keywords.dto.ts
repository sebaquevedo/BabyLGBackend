import { BadRequestException, Injectable, type PipeTransform } from '@nestjs/common';
import { Transform, plainToInstance, type TransformFnParams } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
  validate,
  type ValidationError,
} from 'class-validator';
import { KeywordSource } from '../prisma/generated/client.js';

/** Same trim-then-reject-empty rule the websites module applies to a site name. */
const trimmed = ({ value }: TransformFnParams): unknown =>
  typeof value === 'string' ? value.trim() : value;

/**
 * One keyword of a manual intake. `source` defaults to `MANUAL` in the service, because
 * Prisma's own default is `RESEARCH` (rows that come from the research job).
 */
export class CreateKeywordDto {
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  term!: string;

  @IsOptional()
  @IsString()
  clusterId?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  volume?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  difficulty?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  intent?: string;

  @IsOptional()
  @IsEnum(KeywordSource)
  source?: KeywordSource;
}

/**
 * Every filter is optional and they compose: the query is one `where` clause, so an absent
 * filter is an absent condition, never a default that narrows the list.
 */
export class KeywordQueryDto {
  @IsOptional()
  @IsString()
  clusterId?: string;

  @IsOptional()
  @IsEnum(KeywordSource)
  source?: KeywordSource;

  /** `volume >= minVolume`. */
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? Number(value) : value))
  @IsInt()
  @Min(0)
  minVolume?: number;

  /** `difficulty <= maxDifficulty`. */
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? Number(value) : value))
  @IsInt()
  @Min(0)
  maxDifficulty?: number;

  /** Case-insensitive "contains" on the term. */
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MaxLength(200)
  q?: string;
}

/** Mirrors `main.ts`: unknown keys in a keyword payload are a 400, not silently ignored. */
const VALIDATION_OPTIONS = { whitelist: true, forbidNonWhitelisted: true } as const;

/**
 * The contract accepts **either** a single object or a bare array. A Nest `ValidationPipe`
 * skips a body whose reflected metatype is `Array` (it treats arrays like primitives), so an
 * array would reach the database unvalidated; and a single-item body has to be normalised to
 * the same shape. This pipe is that seam: it validates every element — rejecting the whole
 * request on the first bad one, before any write — and hands the service `CreateKeywordDto[]`.
 */
@Injectable()
export class CreateKeywordsPipe implements PipeTransform<unknown, Promise<CreateKeywordDto[]>> {
  async transform(value: unknown): Promise<CreateKeywordDto[]> {
    const items = Array.isArray(value) ? value : [value];

    if (items.length === 0) {
      throw invalidBody('Send one keyword object or a non-empty array of them.');
    }
    if (!items.every(isPlainObject)) {
      throw invalidBody('Every item must be an object with at least a term.');
    }

    const dtos = items.map((item) => plainToInstance(CreateKeywordDto, item));
    const results = await Promise.all(dtos.map((dto) => validate(dto, VALIDATION_OPTIONS)));
    const problems = results.flatMap((errors, index) =>
      constraintsOf(errors).map((message) => `[${index}] ${message}`),
    );

    if (problems.length > 0) {
      throw invalidBody(problems.join(' '));
    }
    return dtos;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function constraintsOf(errors: ValidationError[], path = ''): string[] {
  return errors.flatMap((error) => [
    ...Object.values(error.constraints ?? {}).map(
      (message) => `${path}${error.property}: ${message}`,
    ),
    ...constraintsOf(error.children ?? [], `${path}${error.property}.`),
  ]);
}

function invalidBody(message: string): BadRequestException {
  return new BadRequestException({ code: 'keyword_body_invalid', message });
}
