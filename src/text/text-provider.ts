/**
 * Article text generation contract. The publisher (plan → article → hero image) talks to this,
 * never to a model directly, so local development can write offline while production calls GLM
 * through the nan gateway — same brief in, same shaped result out.
 *
 * S5 is the reason a provider returns `raw` and not an article: the model transports text, and
 * `validateArticle` (`article.ts`) is the only thing that decides whether that text is
 * publishable. Word range, headings, meta lengths and the image spec are checked in code, never
 * trusted to the model.
 */

export type TextProviderName = 'glm' | 'fake';

/**
 * The brief a plan item turns into: what to write about and how long. Everything here is also
 * something the validation pass checks afterwards, so a brief that cannot be validated is not
 * worth sending.
 */
export interface ArticleBrief {
  /** The keyword the article must rank for; the validator refuses a body that never says it. */
  targetKeyword: string;
  /** The plan item's working title. A hint, not a promise: the model may improve on it. */
  titleHint?: string;
  /**
   * `ContentPlanItem.articleType` (`HOW_TO | EXPLAINER | LISTICLE | COMPARISON | NEWS`) as a plain
   * string, so this seam stays free of the database and the prompt stays provider-agnostic.
   */
  articleType: string;
  /** Free-form editorial instructions, passed through untouched. */
  instructions?: string | null;
  minWords: number;
  maxWords: number;
  /** BCP-47 tag the site writes in (`Website.language`), e.g. `es`. */
  language: string;
}

/**
 * Provenance for `Article.promptVersion`. Bump it whenever the prompt contract changes meaning:
 * two drafts under the same version were asked the same thing, and a regeneration can name which
 * version it replaced.
 */
export const PROMPT_VERSION = 'article-v1';

export interface GeneratedText {
  /**
   * The model's output, already JSON-parsed but **not** validated: `validateArticle` is what turns
   * it into an article. `unknown` is deliberate — a type annotation here would pretend the model
   * honoured the contract.
   */
  raw: unknown;
  /** The model id that produced it (`Article.model`), for provenance and cost accounting. */
  model: string;
  /** `PROMPT_VERSION` at generation time (`Article.promptVersion`). */
  promptVersion: string;
}

export interface TextProvider {
  readonly name: TextProviderName;
  /** Writes one article draft. Never validates: see `GeneratedText.raw`. */
  generate(brief: ArticleBrief): Promise<GeneratedText>;
}

export type TextErrorCode =
  | 'text_provider_misconfigured'
  | 'text_provider_unreachable'
  | 'text_provider_timeout'
  | 'text_provider_rejected'
  | 'text_provider_invalid_response';

/** Typed failure: the job maps codes to typed reasons instead of parsing messages. */
export class TextProviderError extends Error {
  constructor(
    readonly code: TextErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'TextProviderError';
  }
}

/** DI token for the selected provider. */
export const TEXT_PROVIDER = 'TEXT_PROVIDER';

/** Timeouts surface as TimeoutError or AbortError depending on the runtime path. */
export function isTimeoutError(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}
