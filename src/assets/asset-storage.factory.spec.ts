import { describe, expect, it } from 'vitest';
import { AssetStorageError } from './asset-storage.js';
import { createAssetStorage } from './asset-storage.factory.js';
import { FakeAssetStorage } from './providers/fake.asset-storage.js';
import { S3AssetStorage } from './providers/s3.asset-storage.js';

/** Reads the typed code of a synchronous throw, so the assertion names the error we expect. */
function errorCodeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(AssetStorageError);
    return (error as AssetStorageError).code;
  }
  throw new Error('expected the factory to throw');
}

describe('createAssetStorage — ASSET_STORAGE selection', () => {
  it('defaults to the S3-compatible backend used by MinIO and Backblaze', () => {
    expect(createAssetStorage({})).toBeInstanceOf(S3AssetStorage);
  });

  it('selects the in-memory fake so tests and offline work never need credentials', () => {
    const storage = createAssetStorage({ ASSET_STORAGE: 'fake' });

    expect(storage).toBeInstanceOf(FakeAssetStorage);
    expect(storage.name).toBe('fake');
  });

  it('rejects a misspelled backend instead of silently writing somewhere else', () => {
    expect(errorCodeOf(() => createAssetStorage({ ASSET_STORAGE: 's4' }))).toBe(
      'asset_storage_misconfigured',
    );
  });
});
