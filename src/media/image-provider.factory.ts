import { ImageProviderError, type ImageProvider } from './image-provider.js';
import { ComfyUiImageProvider } from './providers/comfyui.provider.js';
import { FakeImageProvider } from './providers/fake.provider.js';
import { NanoBananaImageProvider } from './providers/nano-banana.provider.js';

type Env = Record<string, string | undefined>;

function numberFromEnv(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * `IMAGE_PROVIDER` decides where images come from: `nano-banana` (production, the default),
 * `comfyui` (local, free iteration) or `fake` (tests). A misspelled value throws instead of
 * falling back — rendering from the wrong provider is invisible in the output.
 */
export function createImageProvider(env: Env = process.env): ImageProvider {
  const configured = (env.IMAGE_PROVIDER ?? 'nano-banana').trim().toLowerCase();

  switch (configured) {
    case 'nano-banana':
      return new NanoBananaImageProvider(env);
    case 'comfyui':
      return new ComfyUiImageProvider({
        baseUrl: env.COMFYUI_BASE_URL?.trim() || 'http://127.0.0.1:8188',
        workflowPath: env.COMFYUI_WORKFLOW_PATH?.trim() ?? '',
        timeoutMs: numberFromEnv(env.COMFYUI_TIMEOUT_MS, 180_000),
      });
    case 'fake':
      return new FakeImageProvider();
    default:
      throw new ImageProviderError(
        'image_provider_misconfigured',
        `IMAGE_PROVIDER=${configured} is not a known provider (nano-banana | comfyui | fake)`,
      );
  }
}
