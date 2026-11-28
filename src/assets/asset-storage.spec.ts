import { describe, expect, it } from 'vitest';
import { buildAssetKey } from './asset-storage.js';

/**
 * Keys are the only thing standing between a public bucket and someone else's file. They carry no
 * meaning (site, kind and a random uuid), so they cannot be enumerated and the alt text or the
 * prompt never leaks into a URL.
 */
describe('buildAssetKey — <websiteId>/<kind>/<uuid>.<ext>', () => {
  it('derives the extension from the mime type', () => {
    expect(buildAssetKey('ws_1', 'HERO', 'image/png')).toMatch(/^ws_1\/hero\/[0-9a-f-]{36}\.png$/);
    expect(buildAssetKey('ws_1', 'HERO', 'image/jpeg')).toMatch(/\.jpg$/);
    expect(buildAssetKey('ws_1', 'HERO', 'image/webp')).toMatch(/\.webp$/);
    expect(buildAssetKey('ws_1', 'HERO', 'application/octet-stream')).toMatch(/\.bin$/);
  });

  it('never repeats a key, so two versions of the same asset cannot overwrite each other', () => {
    const first = buildAssetKey('ws_1', 'HERO', 'image/png');
    const second = buildAssetKey('ws_1', 'HERO', 'image/png');

    expect(first).not.toBe(second);
  });
});
