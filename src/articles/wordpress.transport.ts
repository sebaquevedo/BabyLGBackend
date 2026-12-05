/**
 * The WordPress side of publishing, as a seam — the same shape as `ImageProvider` and
 * `TextProvider` (S4): one interface, an env-selected implementation, and a transport that is
 * injectable so tests never reach the network.
 *
 * Why a seam at all: publishing is the only place where Citera writes to somebody else's site. The
 * rules that matter (which article may go out, what lands in the feed) must be testable without a
 * real WordPress, and the HTTP details must be replaceable when transport B (the `citera-connector`
 * plugin, §WordPress connector) arrives.
 */

/** The bare host `Integration.meta.url` stores, never a URL with a scheme or a path. */
export interface WordPressCredentials {
  siteUrl: string;
  username: string;
  appPassword: string;
}

export interface WordPressPostInput {
  credentials: WordPressCredentials;
  title: string;
  /** The article's slug: the upsert key, both on our side (`@@unique([websiteId, slug])`) and here. */
  slug: string;
  contentHtml: string;
  /** `metaDescription`; WordPress happily stores an empty excerpt. */
  excerpt: string | null;
  /** `wpDefaults.defaultStatus`, or `publish` when the site set none. */
  status: 'publish' | 'draft';
  timeoutMs: number;
}

export interface WordPressPost {
  id: number;
  slug: string;
  /** The status WordPress reports back, which is what decides whether the article is live. */
  status: string;
  /** `date_gmt` when the post has one; null for a draft, which has no publication instant. */
  publishedAt: Date | null;
}

export type WordPressFailureCode =
  | 'wp_auth_failed'
  | 'wp_unreachable'
  | 'wp_timeout'
  | 'wp_rejected';

/**
 * A refusal the activity feed can name without leaking anything: `message` carries the HTTP status
 * and the code, never the credentials and never the request body. The contract's rule is that
 * rejected attempts are logged "without raw IPs"; the same instinct applies to secrets.
 */
export class WordPressError extends Error {
  constructor(
    readonly code: WordPressFailureCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'WordPressError';
  }
}

export const WORDPRESS_TRANSPORT = 'WORDPRESS_TRANSPORT';

export interface WordPressTransport {
  /** Create the post, or update the one WordPress already has under this slug. */
  upsertPost(input: WordPressPostInput): Promise<WordPressPost>;
}

/**
 * The real transport: WordPress core's REST API with transport-A application passwords.
 *
 * The upsert is two calls because core offers no "create or update by slug": a lookup by slug
 * (`status=any&context=edit`, which is what makes drafts visible too) and then a create or an
 * update. Both are idempotent from Citera's point of view, which is what lets the queue retry a
 * claim that died between the two calls.
 */
export class FetchWordPressTransport implements WordPressTransport {
  async upsertPost(input: WordPressPostInput): Promise<WordPressPost> {
    const base = `https://${input.credentials.siteUrl}/wp-json/wp/v2/posts`;
    const authorization = `Basic ${Buffer.from(
      `${input.credentials.username}:${input.credentials.appPassword}`,
    ).toString('base64')}`;

    const existingId = await this.findBySlug(base, input, authorization);
    const body = {
      title: input.title,
      slug: input.slug,
      content: input.contentHtml,
      ...(input.excerpt !== null && input.excerpt !== '' ? { excerpt: input.excerpt } : {}),
      status: input.status,
    };

    const raw =
      existingId === null
        ? await this.send(base, 'POST', body, authorization, input.timeoutMs)
        : await this.send(`${base}/${existingId}`, 'POST', body, authorization, input.timeoutMs);

    return toPost(raw);
  }

  /** The post WordPress already stores under this slug, or null when there is none. */
  private async findBySlug(
    base: string,
    input: WordPressPostInput,
    authorization: string,
  ): Promise<number | null> {
    // `status=any` needs `context=edit`; without it core refuses the query outright.
    const url = `${base}?slug=${encodeURIComponent(input.slug)}&status=any&context=edit&per_page=1`;
    const found = await this.send(url, 'GET', null, authorization, input.timeoutMs);

    if (!Array.isArray(found)) {
      throw new WordPressError('wp_rejected', 'wordpress answered the slug lookup with no post list');
    }
    const first = found[0] as { id?: unknown } | undefined;
    if (first === undefined) return null;
    if (typeof first.id !== 'number') {
      throw new WordPressError('wp_rejected', 'wordpress answered a post with no numeric id');
    }
    return first.id;
  }

  private async send(
    url: string,
    method: 'GET' | 'POST',
    body: Record<string, unknown> | null,
    authorization: string,
    timeoutMs: number,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: authorization,
          ...(body === null ? {} : { 'Content-Type': 'application/json' }),
          Accept: 'application/json',
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const name = (error as { name?: string })?.name;
      throw new WordPressError(
        name === 'TimeoutError' || name === 'AbortError' ? 'wp_timeout' : 'wp_unreachable',
        name === 'TimeoutError' || name === 'AbortError'
          ? `wordpress did not answer within ${timeoutMs} ms`
          : 'wordpress is unreachable',
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new WordPressError(
        'wp_auth_failed',
        `wordpress rejected the application password (HTTP ${response.status})`,
        response.status,
      );
    }
    if (!response.ok) {
      throw new WordPressError(
        'wp_rejected',
        `wordpress rejected the request (HTTP ${response.status})`,
        response.status,
      );
    }

    try {
      return (await response.json()) as unknown;
    } catch {
      throw new WordPressError('wp_rejected', 'wordpress answered with a body that is not JSON');
    }
  }
}

/** `date_gmt` is a naive instant ("2026-12-05T12:00:00"); `Date` parses it as UTC only with the Z. */
function toPost(raw: unknown): WordPressPost {
  const post = raw as { id?: unknown; slug?: unknown; status?: unknown; date_gmt?: unknown } | null;
  if (!post || typeof post.id !== 'number') {
    throw new WordPressError('wp_rejected', 'wordpress answered a saved post with no numeric id');
  }

  const status = typeof post.status === 'string' ? post.status : 'draft';
  const publishedAt =
    status === 'publish' && typeof post.date_gmt === 'string' && post.date_gmt !== ''
      ? new Date(`${post.date_gmt}Z`)
      : null;

  return {
    id: post.id,
    slug: typeof post.slug === 'string' ? post.slug : '',
    status,
    publishedAt: publishedAt && !Number.isNaN(publishedAt.getTime()) ? publishedAt : null,
  };
}

/**
 * Built by a factory for the same reason the queue and the text provider are: the constructor takes
 * an options object, and Nest would try to inject it if the class were a provider directly.
 */
export function createWordPressTransport(): WordPressTransport {
  return new FetchWordPressTransport();
}

/** The same budget the connector's ping uses: one env knob for every WordPress call we make. */
export function wordpressTimeoutMs(): number {
  const parsed = Number(process.env.WORDPRESS_CONNECTOR_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10_000;
}
