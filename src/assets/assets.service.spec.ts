import { Test } from '@nestjs/testing';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AssetKind } from '../prisma/generated/client.js';
import { ASSET_STORAGE, type AssetStorage } from './asset-storage.js';
import { AssetsService } from './assets.service.js';
import { FakeAssetStorage } from './providers/fake.asset-storage.js';

/**
 * Integration test against the real database: the value of this service is the *order* between the
 * upload and the row, and a mocked Prisma would happily confirm an ordering that never happened.
 *
 * The bytes are the expensive, irreplaceable artifact, so the two failure rules are the point:
 * a failed upload must leave no row, and a failed row must leave no orphaned object.
 *
 * Fixtures use the `@assets.test.citera.local` suffix and are removed in afterAll.
 */
const TAG = '@assets.test.citera.local';
const BYTES = Buffer.from('89504e470d0a1a0a', 'hex');

describe('AssetsService — upload first, then record', () => {
  let service: AssetsService;
  let prisma: PrismaService;
  let storage: FakeAssetStorage;
  let websiteId: string;
  let accountId: string;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule],
      providers: [AssetsService, { provide: ASSET_STORAGE, useClass: FakeAssetStorage }],
    }).compile();
    service = moduleRef.get(AssetsService);
    prisma = moduleRef.get(PrismaService);
    storage = moduleRef.get(ASSET_STORAGE);
    await prisma.$connect();

    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await prisma.user.create({
      data: { email: `assets-owner-${stamp}${TAG}`, name: 'Owner', passwordHash: 'scrypt$x$y' },
    });
    const account = await prisma.account.create({ data: { name: `Assets ${stamp}` } });
    accountId = account.id;
    const website = await prisma.website.create({
      data: { accountId: account.id, name: 'Sitio', domain: `assets-${stamp}.cl` },
    });
    websiteId = website.id;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: { endsWith: TAG } } });
    await prisma.account.deleteMany({ where: { id: accountId } });
    await prisma.$disconnect();
  });

  it('uploads the bytes under an unguessable key and records the asset that points at them', async () => {
    const result = await service.create({
      websiteId,
      kind: AssetKind.HERO,
      bytes: BYTES,
      mimeType: 'image/png',
      alt: 'Faro al atardecer',
      meta: { provider: 'comfyui', model: 'juggernaut-xl-v9', seed: 42 },
    });

    const [key] = [...storage.puts.keys()];
    expect(key).toMatch(new RegExp(`^${websiteId}/hero/[0-9a-f-]{36}\\.png$`));
    expect(result.url).toBe(`https://assets.test/${key}`);
    expect(result).toMatchObject({ kind: AssetKind.HERO, alt: 'Faro al atardecer', source: 'generated' });
    expect(result.meta).toMatchObject({ provider: 'comfyui', seed: 42 });
    expect(await prisma.asset.count({ where: { websiteId } })).toBe(1);
  });

  it('records nothing when the upload fails, because a row without bytes is a broken asset', async () => {
    const failing: AssetStorage = {
      name: 'fake',
      put: async () => {
        throw new Error('bucket down');
      },
      remove: async () => undefined,
    };

    await expect(
      new AssetsService(prisma, failing).create({
        websiteId,
        kind: AssetKind.HERO,
        bytes: BYTES,
        mimeType: 'image/png',
        alt: 'Faro al atardecer',
      }),
    ).rejects.toThrow('bucket down');
    expect(await prisma.asset.count({ where: { websiteId } })).toBe(0);
  });

  it('removes the uploaded object when the row cannot be written, instead of leaving it orphaned', async () => {
    await expect(
      service.create({
        websiteId: 'website-that-does-not-exist',
        kind: AssetKind.HERO,
        bytes: BYTES,
        mimeType: 'image/png',
        alt: 'Faro al atardecer',
      }),
    ).rejects.toBeInstanceOf(Error);

    const [key] = [...storage.removals];
    expect(storage.removals).toHaveLength(1);
    expect(key).toMatch(new RegExp(`^website-that-does-not-exist/hero/[0-9a-f-]{36}\\.png$`));
    expect([...storage.puts.keys()]).toEqual([]);
  });
});
