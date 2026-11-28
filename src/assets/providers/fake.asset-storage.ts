import type { AssetStorage, AssetStorageName, AssetStoragePutInput } from '../asset-storage.js';

/**
 * In-memory backend for tests and offline work (`ASSET_STORAGE=fake`). It keeps what it stored and
 * what it removed, which is exactly what the failure rules of `AssetsService` need to be asserted.
 */
export class FakeAssetStorage implements AssetStorage {
  readonly name: AssetStorageName = 'fake';
  readonly puts = new Map<string, { bytes: Buffer; contentType: string }>();
  readonly removals: string[] = [];

  put(input: AssetStoragePutInput): Promise<{ url: string }> {
    this.puts.set(input.key, { bytes: input.bytes, contentType: input.contentType });
    return Promise.resolve({ url: `https://assets.test/${input.key}` });
  }

  remove(key: string): Promise<void> {
    this.puts.delete(key);
    this.removals.push(key);
    return Promise.resolve();
  }
}
