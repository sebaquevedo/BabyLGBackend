import {
  composePrompt,
  sizeFor,
  type ImageProvider,
  type ImageProviderName,
  type ImageSpec,
  type RenderedImage,
} from '../image-provider.js';

/** A real 1x1 PNG, so every consumer gets decodable bytes without a network call. */
const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/wFq1QAAAAAASUVORK5CYII=',
  'base64',
);

/**
 * Deterministic provider for tests and offline development (`IMAGE_PROVIDER=fake`). It echoes the
 * composed prompt and the requested size but never varies its bytes, so assertions stay stable
 * and nothing reaches a model provider by accident.
 */
export class FakeImageProvider implements ImageProvider {
  readonly name: ImageProviderName = 'fake';

  render(spec: ImageSpec): Promise<RenderedImage> {
    const { width, height } = sizeFor(spec.aspect);
    return Promise.resolve({
      bytes: PIXEL_PNG,
      mimeType: 'image/png',
      width,
      height,
      provider: this.name,
      model: 'fake-deterministic',
      prompt: composePrompt(spec),
      seed: 0,
    });
  }
}
