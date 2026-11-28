import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { IMAGE_PROVIDER } from './image-provider.js';
import { FakeImageProvider } from './providers/fake.provider.js';
import { MediaModule } from './media.module.js';

/**
 * The wiring rule: whoever injects `IMAGE_PROVIDER` gets the provider named by the environment at
 * instantiation time. It is the only thing the app module relies on, and it must not depend on
 * `.env` being loaded when the module file is imported.
 */
describe('MediaModule — provider wiring', () => {
  const previous = process.env.IMAGE_PROVIDER;

  afterEach(() => {
    if (previous === undefined) delete process.env.IMAGE_PROVIDER;
    else process.env.IMAGE_PROVIDER = previous;
  });

  it('exposes the provider selected by IMAGE_PROVIDER', async () => {
    process.env.IMAGE_PROVIDER = 'fake';

    const moduleRef = await Test.createTestingModule({ imports: [MediaModule] }).compile();

    expect(moduleRef.get(IMAGE_PROVIDER)).toBeInstanceOf(FakeImageProvider);
  });
});
