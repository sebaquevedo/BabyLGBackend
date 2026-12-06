import { describe, expect, it, afterAll, beforeAll } from 'vitest';
import { FetchWordPressTransport } from './wordpress.transport.js';
import { resolveRestStyle, restBaseUrl } from '../integrations/wordpress-rest-base.js';

/**
 * The one test that talks to a **real** WordPress, and only when it is told where one is. It is the
 * counterpart of the seam: every other spec fakes `WORDPRESS_TRANSPORT`, which proves the rules but
 * never proves that the two HTTP calls core actually wants (lookup by slug with
 * `status=any&context=edit`, then create or update) are the right ones.
 *
 * It is skipped unless the environment names a site, so a normal `vitest run` stays offline:
 *
 * ```bash
 * WP_SMOKE_URL=localhost:8080 \
 * WP_SMOKE_USER=admin \
 * WP_SMOKE_APP_PASSWORD='abcd efgh ijkl mnop qrst uvwx' \
 * node --env-file=.env ./node_modules/vitest/vitest.mjs run src/articles/wordpress.transport.smoke.spec.ts
 * ```
 *
 * `WP_SMOKE_URL` is the bare host the integration stores (`host` or `host:port`, no scheme), and
 * `WP_SMOKE_INSECURE=1` is the local-only escape hatch for a WordPress served over plain HTTP. It
 * sets `WORDPRESS_ALLOW_INSECURE` — the same variable the app reads — instead of keeping a scheme of
 * its own, because the transport is what has to prove it can reach the site; a flag that only
 * changed a local variable would leave the call under test on `https` and prove nothing.
 *
 * What it proves, in order: a post is created under a slug nobody has used; running the same slug
 * again **updates that post instead of creating a second one**; and both answers carry a real id and
 * a real status. It leaves nothing behind: the post is deleted with `force=true` at the end.
 */
const siteUrl = process.env.WP_SMOKE_URL;
const username = process.env.WP_SMOKE_USER;
const appPassword = process.env.WP_SMOKE_APP_PASSWORD;
const insecure = process.env.WP_SMOKE_INSECURE === '1';

const configured = Boolean(siteUrl && username && appPassword);

describe.skipIf(!configured)('FetchWordPressTransport — a live WordPress', () => {
  // The transport takes its scheme from the same switch the app reads, so an insecure smoke turns
  // that one on for the length of this file and puts it back afterwards.
  beforeAll(() => {
    if (insecure) process.env.WORDPRESS_ALLOW_INSECURE = '1';
  });

  afterAll(() => {
    delete process.env.WORDPRESS_ALLOW_INSECURE;
  });

  const credentials = {
    siteUrl: siteUrl ?? '',
    username: username ?? '',
    appPassword: appPassword ?? '',
  };

  /** One slug per run: the smoke must never adopt a post it did not create. */
  const slug = `citera-smoke-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const authorization = `Basic ${Buffer.from(
    `${credentials.username}:${credentials.appPassword}`,
  ).toString('base64')}`;

  it('creates the post under a new slug and then updates that same post', async () => {
    const transport = new FetchWordPressTransport();

    const created = await transport.upsertPost({
      credentials,
      title: 'Citera smoke post',
      slug,
      contentHtml: '<p>Primera versión.</p>',
      excerpt: 'Smoke test',
      // A draft on purpose: the smoke must not leave a live post on somebody's site.
      status: 'draft',
      timeoutMs: 20_000,
    });

    expect(created.id).toBeGreaterThan(0);
    expect(created.slug).toBe(slug);
    expect(created.status).toBe('draft');
    expect(created.publishedAt).toBeNull();

    const updated = await transport.upsertPost({
      credentials,
      title: 'Citera smoke post (edited)',
      slug,
      contentHtml: '<p>Segunda versión.</p>',
      excerpt: 'Smoke test, edited',
      status: 'draft',
      timeoutMs: 20_000,
    });

    // The upsert is the whole point: same slug, same post, no duplicate.
    expect(updated.id).toBe(created.id);

    // The base the site actually answers, resolved by the production helper: the read-back and the
    // cleanup must hit the same path the transport used, whichever style this site serves.
    const base = restBaseUrl(
      credentials.siteUrl,
      await resolveRestStyle(credentials.siteUrl, fetch, 20_000),
    );

    const stored = await fetch(`${base}/posts/${created.id}?context=edit`, {
      headers: { Authorization: authorization },
    });
    expect(stored.ok).toBe(true);
    const body = (await stored.json()) as {
      title?: { raw?: string };
      content?: { raw?: string };
    };
    expect(body.title?.raw).toBe('Citera smoke post (edited)');
    expect(body.content?.raw).toBe('<p>Segunda versión.</p>');

    // Clean up: the site is the owner's, not the test's.
    const deleted = await fetch(`${base}/posts/${created.id}?force=true`, {
      method: 'DELETE',
      headers: { Authorization: authorization },
    });
    expect(deleted.ok).toBe(true);
  }, 60_000);
});

/**
 * S13's own HTTP shape, against the same real site: a media upload (raw body, `Content-Disposition`
 * filename, basic auth) and a post that points at it with `featured_media`. Offline specs prove our
 * request objects; only a real WordPress proves core **accepts** them, which is the part that was
 * never exercised before the hero became the featured image.
 *
 * Like the post smoke it leaves nothing behind: the post and the media item are deleted with
 * `force=true`, so a customer's library never accumulates test uploads.
 */
describe.skipIf(!configured)('FetchWordPressTransport — the hero as a real media item', () => {
  // A real 1x1 PNG: core decodes the upload, so a placeholder that is not an image would prove nothing.
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );

  beforeAll(() => {
    if (insecure) process.env.WORDPRESS_ALLOW_INSECURE = '1';
  });

  afterAll(() => {
    delete process.env.WORDPRESS_ALLOW_INSECURE;
  });

  it('uploads the bytes and the post core stores points at them as featured_media', async () => {
    const transport = new FetchWordPressTransport();
    const credentials = {
      siteUrl: siteUrl ?? '',
      username: username ?? '',
      appPassword: appPassword ?? '',
    };
    const authorization = `Basic ${Buffer.from(
      `${credentials.username}:${credentials.appPassword}`,
    ).toString('base64')}`;
    const base = restBaseUrl(
      credentials.siteUrl,
      await resolveRestStyle(credentials.siteUrl, fetch, 20_000),
    );
    const slug = `citera-hero-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const media = await transport.uploadMedia({
      credentials,
      bytes: PNG,
      contentType: 'image/png',
      filename: `${slug}.png`,
      timeoutMs: 20_000,
    });
    expect(media.id).toBeGreaterThan(0);

    let postId: number | null = null;
    try {
      const post = await transport.upsertPost({
        credentials,
        title: 'Citera hero smoke',
        slug,
        contentHtml: '<p>Con imagen destacada.</p>',
        excerpt: null,
        status: 'draft',
        featuredMedia: media.id,
        timeoutMs: 20_000,
      });
      postId = post.id;

      // `featured_media` is only reported with `context=edit`, which is also how it is written.
      const stored = await fetch(`${base}/posts/${post.id}?context=edit`, {
        headers: { Authorization: authorization },
      });
      expect(stored.ok).toBe(true);
      expect(((await stored.json()) as { featured_media?: unknown }).featured_media).toBe(media.id);
    } finally {
      if (postId !== null) {
        await fetch(`${base}/posts/${postId}?force=true`, {
          method: 'DELETE',
          headers: { Authorization: authorization },
        });
      }
      await fetch(`${base}/media/${media.id}?force=true`, {
        method: 'DELETE',
        headers: { Authorization: authorization },
      });
    }
  }, 60_000);
});
