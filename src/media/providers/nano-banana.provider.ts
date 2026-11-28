import {
  ImageProviderError,
  composePrompt,
  isTimeoutError,
  sizeFor,
  type ImageProvider,
  type ImageProviderName,
  type ImageSpec,
  type RenderedImage,
} from '../image-provider.js';

/**
 * Production provider: Gemini 2.5 Flash Image ("nano-banana") over the documented REST call —
 * `POST /v1beta/models/{model}:generateContent` with the key in the `x-goog-api-key` header,
 * output requested through `generationConfig.responseModalities: ["IMAGE"]`, aspect through
 * `generationConfig.imageConfig.aspectRatio`, and the bytes in
 * `candidates[].content.parts[].inlineData.data` (base64) with `inlineData.mimeType`.
 */
const DEFAULT_MODEL = 'gemini-2.5-flash-image';
const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com';

type Env = Record<string, string | undefined>;

export interface NanoBananaOptions {
  timeoutMs?: number;
  baseUrl?: string;
}

export class NanoBananaImageProvider implements ImageProvider {
  readonly name: ImageProviderName = 'nano-banana';

  private readonly env: Env;
  private readonly timeoutMs: number;
  private readonly baseUrl: string;

  constructor(env: Env = process.env, options: NanoBananaOptions = {}) {
    this.env = env;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  }

  async render(spec: ImageSpec): Promise<RenderedImage> {
    const apiKey = this.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      throw new ImageProviderError('image_provider_misconfigured', 'nano-banana: GEMINI_API_KEY is not set');
    }
    const model = this.env.GEMINI_IMAGE_MODEL?.trim() || DEFAULT_MODEL;
    const prompt = composePrompt(spec);
    const { width, height } = sizeFor(spec.aspect);

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            responseModalities: ['IMAGE'],
            imageConfig: { aspectRatio: spec.aspect },
          },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const code = isTimeoutError(error) ? 'image_timeout' : 'image_unreachable';
      const detail = error instanceof Error ? error.message : String(error);
      throw new ImageProviderError(code, `nano-banana: request failed (${detail})`, { cause: error });
    }

    const body = await readJson(response);
    if (!response.ok) {
      throw new ImageProviderError('image_rejected', `nano-banana: ${describeApiError(body, response.status)}`);
    }

    const inline = firstInlineImage(body);
    if (!inline) {
      throw new ImageProviderError('image_invalid_response', 'nano-banana: the response carried no image bytes');
    }

    return {
      bytes: Buffer.from(inline.data, 'base64'),
      mimeType: inline.mimeType,
      width,
      height,
      provider: this.name,
      model,
      prompt,
      seed: null,
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.json();
    return isRecord(body) ? body : {};
  } catch {
    return {};
  }
}

/** Documented error body: {"error": {"code", "message", "status", "details"}}. */
function describeApiError(body: Record<string, unknown>, status: number): string {
  const error = body.error;
  if (isRecord(error)) {
    const kind = typeof error.status === 'string' ? error.status : String(status);
    const message = typeof error.message === 'string' ? error.message : 'request failed';
    return `${kind} ${message}`;
  }
  return `request failed with HTTP ${status}`;
}

function firstInlineImage(body: Record<string, unknown>): { data: string; mimeType: string } | null {
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  for (const candidate of candidates) {
    if (!isRecord(candidate) || !isRecord(candidate.content)) continue;
    const parts = Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
    for (const part of parts) {
      if (!isRecord(part) || !isRecord(part.inlineData)) continue;
      const data = part.inlineData.data;
      if (typeof data === 'string' && data.length > 0) {
        const mimeType = part.inlineData.mimeType;
        return { data, mimeType: typeof mimeType === 'string' && mimeType ? mimeType : 'image/png' };
      }
    }
  }
  return null;
}
