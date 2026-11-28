/**
 * Image generation contract. The publisher (plan → article → hero image) talks to this, never to
 * a provider directly, so local development can render on a ComfyUI instance while production
 * calls the hosted model — same spec in, same shaped result out.
 *
 * The aspect table is the parity anchor: Gemini 2.5 Flash Image documents 16:9 as 1344x768, and
 * SDXL has a matching bucket, so an image approved locally is the same size production emits.
 */

/** Every aspect both providers can produce, with the pixel size we ask each of them for. */
export const ASPECT_SIZES = {
  '1:1': { width: 1024, height: 1024 },
  '4:3': { width: 1184, height: 864 },
  '3:2': { width: 1248, height: 832 },
  '16:9': { width: 1344, height: 768 },
  '9:16': { width: 768, height: 1344 },
  '21:9': { width: 1536, height: 672 },
} as const;

export type ImageAspect = keyof typeof ASPECT_SIZES;

export type ImageProviderName = 'nano-banana' | 'comfyui' | 'fake';

/** What the product asks for. `prompt` is the human-visible text stored with the asset. */
export interface ImageSpec {
  prompt: string;
  alt: string;
  aspect: ImageAspect;
  /** Brand look appended to the prompt, so the exact text sent stays reproducible. */
  style?: string;
}

export interface RenderedImage {
  bytes: Buffer;
  mimeType: string;
  width: number;
  height: number;
  provider: ImageProviderName;
  model: string;
  /** The composed prompt that was actually sent, for provenance and regeneration. */
  prompt: string;
  /** Null when the provider accepts no seed; never a fake value. */
  seed: number | null;
}

export interface ImageProvider {
  readonly name: ImageProviderName;
  render(spec: ImageSpec): Promise<RenderedImage>;
}

export type ImageErrorCode =
  | 'image_provider_misconfigured'
  | 'image_workflow_invalid'
  | 'image_timeout'
  | 'image_unreachable'
  | 'image_rejected'
  | 'image_invalid_response';

/** Typed failure: the caller maps codes to responses instead of parsing messages. */
export class ImageProviderError extends Error {
  constructor(
    readonly code: ImageErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ImageProviderError';
  }
}

/** DI token for the selected provider. */
export const IMAGE_PROVIDER = 'IMAGE_PROVIDER';

export function sizeFor(aspect: ImageAspect): { width: number; height: number } {
  return ASPECT_SIZES[aspect];
}

/** Brand style is part of the request, never hidden provider configuration. */
export function composePrompt(spec: ImageSpec): string {
  const prompt = spec.prompt.trim();
  const style = spec.style?.trim();
  return style ? `${prompt}. Style: ${style}` : prompt;
}

/** Timeouts surface as TimeoutError or AbortError depending on the runtime path. */
export function isTimeoutError(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}
