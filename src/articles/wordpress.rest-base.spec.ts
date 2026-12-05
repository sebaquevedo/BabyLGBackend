import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hostOf,
  isLoopbackSiteUrl,
  resetRestStyleCache,
  restBaseUrl,
  schemeFor,
  siteOrigin,
} from '../integrations/wordpress-rest-base.js';
import {
  FetchWordPressTransport,
  WordPressError,
  type WordPressPostInput,
  type WordPressPost,
} from './wordpress.transport.js';

/**
 * S11 — the REST base is discovered, not assumed.
 *
 * Found against `devconcept.cl` (2026-12-05, production, GET-only evidence): the advertised
 * `https://devconcept.cl/wp-json/wp/v2/posts` answers Apache's own HTML 404 while WordPress's
 * documented fallback `https://devconcept.cl/index.php?rest_route=/wp/v2/posts` answers 200 JSON.
 *
 * Every case here is offline: the transport is handed a stub `fetch`, and the same stub is installed
 * globally as a net so a code path that still reached for `globalThis.fetch` could not touch the
 * real site (the stub answers only the URLs a case declares and throws on anything else).
 */
const SITE = 'devconcept.cl';

const PRETTY = `https://${SITE}/wp-json/wp/v2`;
const QUERY = `https://${SITE}/index.php?rest_route=/wp/v2`;
/** The discovery question: public, unauthenticated, one row. */
const PROBE = `${PRETTY}/posts?per_page=1`;

const SLUG = 'hola-mundo';
const LOOKUP_QUERY = `slug=${SLUG}&status=any&context=edit&per_page=1`;

const input = (overrides: Partial<WordPressPostInput> = {}): WordPressPostInput => ({
  credentials: { siteUrl: SITE, username: 'oli', appPassword: 'abcd efgh ijkl mnop' },
  title: 'Hola mundo',
  slug: SLUG,
  contentHtml: '<p>Cuerpo.</p>',
  excerpt: 'Resumen',
  status: 'publish',
  timeoutMs: 5_000,
  ...overrides,
});

const SAVED_POST: WordPressPost = {
  id: 4242,
  slug: SLUG,
  status: 'publish',
  publishedAt: null,
};

interface Reply {
  url: string;
  method: string;
}

type Route = (call: Reply) => Response | Promise<Response>;

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** Apache's own page, as `devconcept.cl` really serves it on `/wp-json/`. */
function htmlNotFound(): Response {
  return {
    ok: false,
    status: 404,
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON');
    },
    text: async () => '<!DOCTYPE HTML><html><head><title>404 - PAGE NOT FOUND</title></head></html>',
  } as unknown as Response;
}

/** WordPress itself answering 404: a real refusal to surface, never a reason to change paths. */
function wordpressNotFound(): Response {
  return jsonResponse(
    { code: 'rest_no_route', message: 'No route was found matching the URL and request method.', data: { status: 404 } },
    404,
  );
}

/**
 * The transport plus a `fetch` that records every call. `route` decides each answer; anything it
 * does not recognise throws with the exact URL, so a wrong path fails loudly instead of silently
 * answering.
 */
function harness(route: Route): {
  transport: FetchWordPressTransport;
  calls: Reply[];
  probeCalls: () => number;
} {
  const calls: Reply[] = [];
  const stub = vi.fn(async (input: unknown, init?: RequestInit) => {
    const call: Reply = {
      url: String(input),
      method: (init?.method ?? 'GET').toUpperCase(),
    };
    calls.push(call);
    return route(call);
  });
  // Belt and braces: even a path that ignored the injected implementation cannot reach the network.
  vi.stubGlobal('fetch', stub);
  return {
    transport: new FetchWordPressTransport(stub as unknown as typeof fetch),
    calls,
    probeCalls: () => calls.filter((call) => call.url === PROBE).length,
  };
}

async function failure(promise: Promise<unknown>): Promise<WordPressError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WordPressError) return error;
    throw error;
  }
  throw new Error('expected the transport to fail, but it resolved');
}

describe('FetchWordPressTransport — REST base discovery (S11)', () => {
  beforeEach(() => {
    // A site resolved by one case must never leak into the next.
    resetRestStyleCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetRestStyleCache();
  });

  it('S11 an answering pretty base keeps every call on /wp-json/ and creates the post', async () => {
    const { transport, calls } = harness(({ url, method }) => {
      if (url === PROBE) return jsonResponse([{ id: 900 }]);
      if (method === 'GET' && url === `${PRETTY}/posts?${LOOKUP_QUERY}`) return jsonResponse([]);
      if (method === 'POST' && url === `${PRETTY}/posts`) return jsonResponse({ id: 4242, slug: SLUG, status: 'publish', date_gmt: '2026-12-05T12:00:00' });
      throw new Error(`unexpected ${method} ${url}`);
    });

    const created = await transport.upsertPost(input());

    expect(created).toEqual({
      id: 4242,
      slug: SLUG,
      status: 'publish',
      publishedAt: new Date('2026-12-05T12:00:00.000Z'),
    });
    // Discovery, lookup, create — nothing else, and nothing on the query form.
    expect(calls).toEqual([
      { url: PROBE, method: 'GET' },
      { url: `${PRETTY}/posts?${LOOKUP_QUERY}`, method: 'GET' },
      { url: `${PRETTY}/posts`, method: 'POST' },
    ]);
    expect(calls.every((call) => call.url.startsWith(`${PRETTY}/posts`))).toBe(true);
  });

  it('S11 a 404 with an HTML body means "not routed": lookup and create move to ?rest_route=/wp/v2/', async () => {
    const { transport, calls } = harness(({ url, method }) => {
      if (url === PROBE) return htmlNotFound();
      if (method === 'GET' && url === `${QUERY}/posts&${LOOKUP_QUERY}`) return jsonResponse([]);
      if (method === 'POST' && url === `${QUERY}/posts`) return jsonResponse({ id: 4242, slug: SLUG, status: 'publish' });
      throw new Error(`unexpected ${method} ${url}`);
    });

    const created = await transport.upsertPost(input());

    expect(created.id).toBe(4242);
    expect(created.publishedAt).toBeNull();
    expect(calls).toEqual([
      { url: PROBE, method: 'GET' },
      {
        url: `${QUERY}/posts&${LOOKUP_QUERY}`,
        method: 'GET',
      },
      { url: `${QUERY}/posts`, method: 'POST' },
    ]);
    // The Apache page is the only answer that came from the pretty path.
    expect(calls.filter((call) => call.url.includes('/wp-json/'))).toEqual([
      { url: PROBE, method: 'GET' },
    ]);
  });

  it('S11 a 404 that IS WordPress JSON is a refusal to surface, never a reason to fall back', async () => {
    const { transport, calls } = harness(({ url }) => {
      if (url === PROBE) return wordpressNotFound();
      // WordPress answered the probe, so the real request goes to the pretty path and is refused.
      return wordpressNotFound();
    });

    const error = await failure(transport.upsertPost(input()));

    expect(error.code).toBe('wp_rejected');
    expect(error.status).toBe(404);
    expect(calls).toEqual([
      { url: PROBE, method: 'GET' },
      { url: `${PRETTY}/posts?${LOOKUP_QUERY}`, method: 'GET' },
    ]);
    expect(calls.some((call) => call.url.includes('rest_route'))).toBe(false);
  });

  it('S11 a 401 stays wp_auth_failed, on either form', async () => {
    const { transport, calls } = harness(({ url }) => {
      if (url === PROBE) {
        return jsonResponse({ code: 'rest_not_logged_in', message: 'You are not currently logged in.' }, 401);
      }
      return jsonResponse({ code: 'rest_not_logged_in', message: 'You are not currently logged in.' }, 401);
    });

    const error = await failure(transport.upsertPost(input()));

    expect(error.code).toBe('wp_auth_failed');
    expect(error.status).toBe(401);
    expect(calls).toHaveLength(2);
  });

  it.each(['TimeoutError', 'AbortError'])(
    'S11 a %s during discovery is wp_timeout, never a style',
    async (name) => {
      const { transport, calls } = harness(() => {
        throw Object.assign(new Error('the operation was aborted'), { name });
      });

      const error = await failure(transport.upsertPost(input({ timeoutMs: 25 })));

      expect(error.code).toBe('wp_timeout');
      expect(error.message).toContain('25 ms');
      // One attempt: a timeout must not be remembered as "needs the query form".
      expect(calls).toHaveLength(1);
    },
  );

  it('S11 a thrown network error during discovery is wp_unreachable, never a style', async () => {
    const { transport } = harness(() => {
      throw new TypeError('fetch failed');
    });

    const error = await failure(transport.upsertPost(input()));

    expect(error.code).toBe('wp_unreachable');
  });

  it('S11 two upserts for the same site probe once', async () => {
    const { transport, calls, probeCalls } = harness(({ url, method }) => {
      if (url === PROBE) return jsonResponse([{ id: 900 }]);
      if (method === 'GET' && url === `${PRETTY}/posts?${LOOKUP_QUERY}`) return jsonResponse([]);
      if (method === 'POST' && url === `${PRETTY}/posts`) return jsonResponse({ id: 4242, slug: SLUG, status: SAVED_POST.status });
      throw new Error(`unexpected ${method} ${url}`);
    });

    await transport.upsertPost(input());
    await transport.upsertPost(input({ title: 'Hola mundo (editado)' }));

    expect(probeCalls()).toBe(1);
    // probe + (lookup, create) twice
    expect(calls).toHaveLength(5);
  });
});

/**
 * The other half of the same module: the scheme. `https` is what a connected site is, and plain
 * `http` is allowed **only** for a loopback host when `WORDPRESS_ALLOW_INSECURE=1` explicitly asks
 * for it — the point of the narrow exception is what it refuses. A production site cannot lose TLS
 * by setting a variable, because the host decides, not the variable.
 *
 * The env object is passed in (never read from the process environment) so a case cannot leak into
 * the next one and the suite stays independent of the developer's own settings.
 */
const INSECURE = { WORDPRESS_ALLOW_INSECURE: '1' };
const OFF = {} as Record<string, string | undefined>;

describe('schemeFor — the local-only insecure exception', () => {
  it('uses http for localhost:8080 when WORDPRESS_ALLOW_INSECURE=1', () => {
    expect(schemeFor('localhost:8080', INSECURE)).toBe('http');
    expect(siteOrigin('localhost:8080', INSECURE)).toBe('http://localhost:8080');
    expect(restBaseUrl('localhost:8080', 'pretty', INSECURE)).toBe(
      'http://localhost:8080/wp-json/wp/v2',
    );
  });

  it('uses http for 127.0.0.1 when WORDPRESS_ALLOW_INSECURE=1', () => {
    expect(schemeFor('127.0.0.1', INSECURE)).toBe('http');
    expect(restBaseUrl('127.0.0.1:8090', 'pretty', INSECURE)).toBe(
      'http://127.0.0.1:8090/wp-json/wp/v2',
    );
  });

  it('ignores the switch for a real host: midominio.cl stays on https', () => {
    expect(schemeFor('midominio.cl', INSECURE)).toBe('https');
    expect(siteOrigin('midominio.cl', INSECURE)).toBe('https://midominio.cl');
    expect(restBaseUrl('midominio.cl', 'pretty', INSECURE)).toBe('https://midominio.cl/wp-json/wp/v2');
  });

  it('keeps localhost on https when the switch is unset', () => {
    expect(schemeFor('localhost', OFF)).toBe('https');
    expect(restBaseUrl('localhost:8080', 'pretty', OFF)).toBe(
      'https://localhost:8080/wp-json/wp/v2',
    );
  });

  it('treats only the exact value 1 as the switch being on', () => {
    expect(schemeFor('localhost', { WORDPRESS_ALLOW_INSECURE: 'true' })).toBe('https');
    expect(schemeFor('localhost', { WORDPRESS_ALLOW_INSECURE: '0' })).toBe('https');
    expect(schemeFor('localhost', { WORDPRESS_ALLOW_INSECURE: '' })).toBe('https');
  });

  it('recognises the IPv6 loopback with and without brackets', () => {
    expect(schemeFor('::1', INSECURE)).toBe('http');
    expect(schemeFor('[::1]:8080', INSECURE)).toBe('http');
    expect(siteOrigin('[::1]:8080', INSECURE)).toBe('http://[::1]:8080');
  });

  it('does not mistake a public host that merely starts with localhost for loopback', () => {
    expect(schemeFor('localhost.example.com', INSECURE)).toBe('https');
    expect(schemeFor('127.0.0.1.example.com', INSECURE)).toBe('https');
  });
});

describe('isLoopbackSiteUrl / hostOf', () => {
  it('splits the stored host from its port', () => {
    expect(hostOf('localhost:8080')).toBe('localhost');
    expect(hostOf('127.0.0.1:8090')).toBe('127.0.0.1');
    expect(hostOf('midominio.cl')).toBe('midominio.cl');
    expect(hostOf('[::1]:8080')).toBe('::1');
    // A bare IPv6 literal carries several colons and no port.
    expect(hostOf('::1')).toBe('::1');
  });

  it('is the single definition of "this can only be this machine"', () => {
    expect(isLoopbackSiteUrl('localhost')).toBe(true);
    expect(isLoopbackSiteUrl('localhost:8080')).toBe(true);
    expect(isLoopbackSiteUrl('127.0.0.1:8090')).toBe(true);
    expect(isLoopbackSiteUrl('::1')).toBe(true);
    expect(isLoopbackSiteUrl('[::1]:8080')).toBe(true);
    expect(isLoopbackSiteUrl('midominio.cl')).toBe(false);
    expect(isLoopbackSiteUrl('localhost.example.com')).toBe(false);
  });
});
