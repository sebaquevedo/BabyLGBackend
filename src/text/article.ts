import { ASPECT_SIZES, type ImageAspect, type ImageSpec } from '../media/image-provider.js';

/**
 * The article contract (S5): the shape the model must return, what the rest of the slice consumes,
 * and the validation pass that decides whether a draft is publishable. Correctness is checked here,
 * in code, and never trusted to the model — a draft that misses its word range, its two headings,
 * its meta lengths or its image spec fails typed instead of shipping.
 *
 * Validation is plain TypeScript on purpose. The rules (kebab slug, word counts of visible text,
 * `<h2>`s agreeing with the declared headings) are prose requirements, not a type system's job, and
 * no schema library is worth a new dependency for them.
 */

/** What one draft must contain. `imageSpec` is `ImageSpec` verbatim, so rendering is a pass-through. */
export interface ArticleDraft {
  title: string;
  slug: string;
  metaTitle: string;
  metaDescription: string;
  /** The text of every `<h2>` in `bodyHtml`, in order. At least two. */
  headings: string[];
  bodyHtml: string;
  imageSpec: ImageSpec;
}

export interface ArticleValidationOptions {
  /** The brief's keyword: the body has to say it at least once, case-insensitively. */
  targetKeyword: string;
  minWords: number;
  maxWords: number;
  /**
   * BCP-47 tag of the site (`Website.language`). Every rule here is language-independent today —
   * the tag travels with the brief for provenance, and the validator accepts it instead of making
   * the caller strip it.
   */
  language: string;
}

/** A validated draft plus the count the rules agreed on, so storage never recomputes it. */
export interface ValidatedArticle extends ArticleDraft {
  wordCount: number;
}

export type ArticleReasonCode =
  | 'article_not_object'
  | 'article_field_missing'
  | 'article_word_count'
  | 'article_meta_too_long'
  | 'article_slug_invalid'
  | 'article_headings_invalid'
  | 'article_image_spec_invalid'
  | 'article_keyword_missing';

export interface ArticleValidationReason {
  code: ArticleReasonCode;
  /** The field the reason is about, so a job log names one thing instead of "article invalid". */
  field: string;
  message: string;
}

/** Typed rejection: the `writing` job fails with `code` and logs every reason it carries. */
export class ArticleValidationError extends Error {
  readonly code = 'article_invalid';

  constructor(readonly reasons: ArticleValidationReason[]) {
    super(`article rejected: ${reasons.map((reason) => `${reason.field} (${reason.code})`).join('; ')}`);
    this.name = 'ArticleValidationError';
  }
}

/** Search results truncate these lengths; the contract fixes them so the model is not trusted. */
export const META_TITLE_MAX_LENGTH = 60;
export const META_DESCRIPTION_MAX_LENGTH = 160;

/** The contract asks every article for at least two `<h2>`, matching the declared `headings`. */
export const MIN_H2_COUNT = 2;

/**
 * Lowercase kebab-case: ASCII words joined by single hyphens, no leading or trailing hyphen.
 *
 * Exported because the rule has exactly one definition: the generator's validation below and the
 * editor's save (S10) both refuse a slug this pattern rejects, and a second copy could drift.
 */
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Visible text of `bodyHtml`: tags dropped, the handful of entities a generated body actually uses
 * decoded, whitespace collapsed. Word counts and the keyword check read this, never the markup.
 */
export function plainText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Word count of the visible text — the number the word-range rule compares to the brief. */
export function articleWordCount(bodyHtml: string): number {
  const text = plainText(bodyHtml);
  return text ? text.split(' ').length : 0;
}

/** The text of every `<h2>`, in document order — what the declared `headings` must match. */
export function bodyHeadings(bodyHtml: string): string[] {
  return [...bodyHtml.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi)].map((match) => plainText(match[1]));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a required string, trimmed; records `article_field_missing` when it is absent or blank. */
function requiredText(value: unknown, field: string, reasons: ArticleValidationReason[]): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) {
    reasons.push({
      code: 'article_field_missing',
      field,
      message: `${field} must be a non-empty string`,
    });
    return null;
  }
  return text;
}

function headingList(value: unknown, reasons: ArticleValidationReason[]): string[] | null {
  if (!Array.isArray(value) || value.length === 0) {
    reasons.push({
      code: 'article_field_missing',
      field: 'headings',
      message: 'headings must be a non-empty array of <h2> texts',
    });
    return null;
  }

  const headings = value.map((entry) => (typeof entry === 'string' ? entry.trim() : ''));
  if (headings.some((heading) => heading.length === 0)) {
    reasons.push({
      code: 'article_field_missing',
      field: 'headings',
      message: 'every entry of headings must be a non-empty string',
    });
    return null;
  }
  return headings;
}

/**
 * `imageSpec` is the render seam's own `ImageSpec`, so an aspect the image provider cannot render is
 * rejected here instead of failing inside the hero step with the article already half-written.
 */
function imageSpecOf(value: unknown, reasons: ArticleValidationReason[]): ImageSpec | null {
  if (!isRecord(value)) {
    reasons.push({
      code: 'article_image_spec_invalid',
      field: 'imageSpec',
      message: 'imageSpec must be an object with prompt, alt and aspect',
    });
    return null;
  }

  const prompt = typeof value.prompt === 'string' ? value.prompt.trim() : '';
  const alt = typeof value.alt === 'string' ? value.alt.trim() : '';
  const aspect = typeof value.aspect === 'string' ? value.aspect.trim() : '';
  const style = typeof value.style === 'string' ? value.style.trim() : '';
  const renderable = Object.hasOwn(ASPECT_SIZES, aspect);

  if (!prompt) {
    reasons.push({
      code: 'article_image_spec_invalid',
      field: 'imageSpec.prompt',
      message: 'imageSpec.prompt must describe the image',
    });
  }
  if (!alt) {
    reasons.push({
      code: 'article_image_spec_invalid',
      field: 'imageSpec.alt',
      message: 'imageSpec.alt must describe the image for a screen reader',
    });
  }
  if (!renderable) {
    reasons.push({
      code: 'article_image_spec_invalid',
      field: 'imageSpec.aspect',
      message: `imageSpec.aspect=${aspect || '(missing)'} is not one the image provider renders (${Object.keys(ASPECT_SIZES).join(' | ')})`,
    });
  }
  if (!prompt || !alt || !renderable) return null;

  return { prompt, alt, aspect: aspect as ImageAspect, ...(style ? { style } : {}) };
}

function sameHeadings(declared: string[], body: string[]): boolean {
  return declared.length === body.length && declared.every((heading, index) => heading === body[index]);
}

/**
 * Turns model output into an article, or throws `ArticleValidationError` listing every reason it
 * found — not just the first, so one retry can fix everything instead of rediscovering it one
 * rejection at a time.
 */
export function validateArticle(raw: unknown, options: ArticleValidationOptions): ValidatedArticle {
  if (!isRecord(raw)) {
    throw new ArticleValidationError([
      { code: 'article_not_object', field: 'article', message: 'the model output must be a JSON object' },
    ]);
  }

  const reasons: ArticleValidationReason[] = [];

  const title = requiredText(raw.title, 'title', reasons);
  const slug = requiredText(raw.slug, 'slug', reasons);
  const metaTitle = requiredText(raw.metaTitle, 'metaTitle', reasons);
  const metaDescription = requiredText(raw.metaDescription, 'metaDescription', reasons);
  const bodyHtml = requiredText(raw.bodyHtml, 'bodyHtml', reasons);
  const headings = headingList(raw.headings, reasons);
  const imageSpec = imageSpecOf(raw.imageSpec, reasons);

  const wordCount = bodyHtml ? articleWordCount(bodyHtml) : 0;

  if (slug && !SLUG_PATTERN.test(slug)) {
    reasons.push({
      code: 'article_slug_invalid',
      field: 'slug',
      message: `slug "${slug}" is not lowercase kebab-case (a-z, 0-9 and single hyphens)`,
    });
  }

  if (metaTitle && metaTitle.length > META_TITLE_MAX_LENGTH) {
    reasons.push({
      code: 'article_meta_too_long',
      field: 'metaTitle',
      message: `${metaTitle.length} characters, the limit is ${META_TITLE_MAX_LENGTH}`,
    });
  }

  if (metaDescription && metaDescription.length > META_DESCRIPTION_MAX_LENGTH) {
    reasons.push({
      code: 'article_meta_too_long',
      field: 'metaDescription',
      message: `${metaDescription.length} characters, the limit is ${META_DESCRIPTION_MAX_LENGTH}`,
    });
  }

  if (bodyHtml && (wordCount < options.minWords || wordCount > options.maxWords)) {
    reasons.push({
      code: 'article_word_count',
      field: 'bodyHtml',
      message: `${wordCount} words of visible text, the brief asks for ${options.minWords}-${options.maxWords}`,
    });
  }

  if (bodyHtml && headings) {
    const inBody = bodyHeadings(bodyHtml);
    if (inBody.length < MIN_H2_COUNT) {
      reasons.push({
        code: 'article_headings_invalid',
        field: 'headings',
        message: `bodyHtml has ${inBody.length} <h2>, the contract asks for at least ${MIN_H2_COUNT}`,
      });
    } else if (!sameHeadings(headings, inBody)) {
      reasons.push({
        code: 'article_headings_invalid',
        field: 'headings',
        message: `headings do not match the <h2> in bodyHtml: declared ${JSON.stringify(headings)}, body ${JSON.stringify(inBody)}`,
      });
    }
  }

  const keyword = options.targetKeyword.trim().replace(/\s+/g, ' ');
  if (bodyHtml && keyword && !plainText(bodyHtml).toLowerCase().includes(keyword.toLowerCase())) {
    reasons.push({
      code: 'article_keyword_missing',
      field: 'bodyHtml',
      message: `bodyHtml never mentions the target keyword "${keyword}"`,
    });
  }

  if (reasons.length > 0) throw new ArticleValidationError(reasons);

  // No reasons means every required value is present and non-empty: the rules above proved it, and
  // these assertions carry that invariant past the type system.
  return {
    title: title!,
    slug: slug!,
    metaTitle: metaTitle!,
    metaDescription: metaDescription!,
    headings: headings!,
    bodyHtml: bodyHtml!,
    imageSpec: imageSpec!,
    wordCount,
  };
}
