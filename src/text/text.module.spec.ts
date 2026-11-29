import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeTextProvider } from './providers/fake.provider.js';
import { GlmTextProvider } from './providers/glm.provider.js';
import { TEXT_PROVIDER } from './text-provider.js';
import { TextModule } from './text.module.js';

/**
 * The wiring rule: whoever injects `TEXT_PROVIDER` gets the provider named by the environment at
 * instantiation time. It is the only thing the app module relies on, and it must not depend on
 * `.env` being loaded when the module file is imported — a provider whose constructor takes an
 * options object has to be built by a factory, or Nest tries to inject that parameter and the
 * whole app fails to boot.
 */
describe('TextModule — provider wiring', () => {
  const previous = process.env.TEXT_PROVIDER;

  afterEach(() => {
    if (previous === undefined) delete process.env.TEXT_PROVIDER;
    else process.env.TEXT_PROVIDER = previous;
  });

  it('exposes the provider selected by TEXT_PROVIDER', async () => {
    process.env.TEXT_PROVIDER = 'fake';

    const moduleRef = await Test.createTestingModule({ imports: [TextModule] }).compile();

    expect(moduleRef.get(TEXT_PROVIDER)).toBeInstanceOf(FakeTextProvider);
  });

  it('exposes GLM by default, reading the environment at instantiation time', async () => {
    delete process.env.TEXT_PROVIDER;

    const moduleRef = await Test.createTestingModule({ imports: [TextModule] }).compile();

    expect(moduleRef.get(TEXT_PROVIDER)).toBeInstanceOf(GlmTextProvider);
  });
});
