import { AssetStorageError, type AssetStorage } from './asset-storage.js';
import { FakeAssetStorage } from './providers/fake.asset-storage.js';
import { S3AssetStorage } from './providers/s3.asset-storage.js';

type Env = Record<string, string | undefined>;

/**
 * `ASSET_STORAGE` decides where bytes live: `s3` (MinIO locally, Backblaze B2 in production, the
 * default) or `fake` (tests and offline work). A misspelled value throws instead of silently
 * writing somewhere else — a stray asset in the wrong bucket is invisible until a site breaks.
 */
export function createAssetStorage(env: Env = process.env): AssetStorage {
  const configured = (env.ASSET_STORAGE ?? 's3').trim().toLowerCase();

  switch (configured) {
    case 's3':
      return new S3AssetStorage({ env });
    case 'fake':
      return new FakeAssetStorage();
    default:
      throw new AssetStorageError(
        'asset_storage_misconfigured',
        `ASSET_STORAGE=${configured} is not a known backend (s3 | fake)`,
      );
  }
}
