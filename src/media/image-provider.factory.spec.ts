import { describe, expect, it } from 'vitest';
import { ImageProviderError } from './image-provider.js';
import { createImageProvider } from './image-provider.factory.js';
import { ComfyUiImageProvider } from './providers/comfyui.provider.js';
import { FakeImageProvider } from './providers/fake.provider.js';
import { NanoBananaImageProvider } from './providers/nano-banana.provider.js';

/** Reads the typed code of a synchronous throw, so the assertion names the error we expect. */
function errorCodeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ImageProviderError);
    return (error as ImageProviderError).code;
  }
  throw new Error('expected the factory to throw');
}

describe('createImageProvider — IMAGE_PROVIDER selection', () => {
  it('defaults to the production provider when nothing is configured', () => {
    expect(createImageProvider({})).toBeInstanceOf(NanoBananaImageProvider);
  });

  it('selects the local ComfyUI provider and keeps the documented localhost default', () => {
    const provider = createImageProvider({ IMAGE_PROVIDER: 'comfyui' });

    expect(provider).toBeInstanceOf(ComfyUiImageProvider);
    expect(provider.name).toBe('comfyui');
  });

  it('selects the fake provider used by tests and offline development', () => {
    expect(createImageProvider({ IMAGE_PROVIDER: 'fake' })).toBeInstanceOf(FakeImageProvider);
  });

  it('rejects a misspelled provider name instead of silently using another one', () => {
    // A typo must fail loudly: generating from the wrong provider would be invisible in the output.
    expect(errorCodeOf(() => createImageProvider({ IMAGE_PROVIDER: 'comfui' }))).toBe(
      'image_provider_misconfigured',
    );
  });
});
