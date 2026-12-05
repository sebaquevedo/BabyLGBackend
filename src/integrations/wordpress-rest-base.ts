/**
 * Where a site's WordPress REST API actually lives (S11).
 *
 * WordPress advertises `https://{site}/wp-json/` as its REST root (`<link rel="https://api.w.org/">`),
 * but that path only answers when the web server rewrites it to `index.php`. With plain permalinks,
 * or a host whose `.htaccess` lost the rule, Apache answers **its own HTML 404** while core's own
 * documented fallback (`/index.php?rest_route=/wp/v2/...`) answers normally. Found against
 * `devconcept.cl` (2026-12-05): `/wp-json/wp/v2/posts` → 404 `text/html` (Apache "404 - PAGE NOT
 * FOUND"), `/index.php?rest_route=/wp/v2/posts` → 200 `application/json`.
 *
 * A transport that hardcodes `wp-json` cannot connect to those sites at all, and the failure it
 * reports is untrue: `wp_unreachable` although the network and the credentials are perfect.
 *
 * So the base is *discovered*, once per site, by asking the pretty form a public question. The one
 * rule that matters: fall back **only** on a 404 whose body is not WordPress JSON. A 404 that carries
 * JSON is WordPress itself answering (`rest_no_route`, `rest_forbidden`, …) — a real refusal to
 * surface, never a reason to change paths. Anything but 404 is likewise a WordPress answer.
 *
 * This module is deliberately Nest-free and dependency-free apart from `fetch` handed in by the
 * caller, so both the publishing transport and `IntegrationsService`'s connect ping resolve the same
 * way and can be tested offline.
 */

/**
 * `pretty` is `/{site}/wp-json/wp/v2` (what WordPress advertises, what a rewriting host serves);
 * `query` is core's own fallback `/{site}/index.php?rest_route=/wp/v2`, which needs no rewrite.
 */
export type WordPressRestStyle = 'pretty' | 'query';

/**
 * The resolved style per site, keyed by the bare host every caller already stores
 * (`Integration.meta.url`, `WordPressCredentials.siteUrl`): no scheme, no path.
 */
const CACHE = new Map<string, WordPressRestStyle>();

/**
 * The REST base for a site in a given style, without a trailing resource path.
 *
 * The query style already carries a `?`, so callers must join further parameters with
 * {@link appendQuery}, never with a second `?`.
 */
export function restBaseUrl(siteUrl: string, style: WordPressRestStyle): string {
  return style === 'query'
    ? `https://${siteUrl}/index.php?rest_route=/wp/v2`
    : `https://${siteUrl}/wp-json/wp/v2`;
}

/**
 * Join a query string onto a REST base: `?` when the base has no query yet (`wp-json`), `&` when it
 * already carries `rest_route` (`index.php?rest_route=…`). One definition, so neither caller can get
 * the separator wrong.
 */
export function appendQuery(base: string, query: string): string {
  return `${base}${base.includes('?') ? '&' : '?'}${query}`;
}

/**
 * Probe the pretty base once per site and remember the answer.
 *
 * The question is the public `posts?per_page=1` GET: it needs no credentials, so a bad application
 * password cannot be mistaken for a routing difference. Network errors and timeouts are **not**
 * swallowed into a style — they reach the caller, which already maps them to
 * `wp_unreachable` / `wp_timeout`.
 */
export async function resolveRestStyle(
  siteUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<WordPressRestStyle> {
  const cached = CACHE.get(siteUrl);
  if (cached !== undefined) return cached;

  const style = await probe(siteUrl, fetchImpl, timeoutMs);
  CACHE.set(siteUrl, style);
  return style;
}

/** Tests own the cache's lifecycle: a site resolved by one case must not leak into the next. */
export function resetRestStyleCache(): void {
  CACHE.clear();
}

async function probe(
  siteUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<WordPressRestStyle> {
  const response = await fetchImpl(appendQuery(`${restBaseUrl(siteUrl, 'pretty')}/posts`, 'per_page=1'), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });

  // Only "404 and nothing WordPress-shaped came back" means "this server does not route the path".
  if (response.status !== 404) return 'pretty';

  // A body that cannot be read is not evidence of a missing route, so it propagates as the network
  // problem it is instead of silently switching paths.
  const body = await response.text();
  return isWordPressJson(body) ? 'pretty' : 'query';
}

/**
 * Did WordPress answer here? Any JSON body counts: core answers errors as
 * `{ code, message, data: { status } }` and successes as objects/arrays, while a web server's 404 is
 * an HTML page (Apache's "404 - PAGE NOT FOUND", nginx's default page).
 */
function isWordPressJson(body: string): boolean {
  const trimmed = body.trim();
  if (trimmed === '') return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}
