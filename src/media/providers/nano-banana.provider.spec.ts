import { afterEach, describe, expect, it, vi } from 'vitest';
import { NanoBananaImageProvider } from './nano-banana.provider.js';

/**
 * The production provider. The API contract is quoted from Google's docs: `POST
 * /v1beta/models/{model}:generateContent` with the key in the `x-goog-api-key` header, output
 * requested through `generationConfig.responseModalities: ["IMAGE"]`, aspect through
 * `generationConfig.imageConfig.aspectRatio`, and the bytes in
 * `candidates[].content.parts[].inlineData.data` (base64) with `inlineData.mimeType`.
 */
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function imagePayload(mimeType = 'image/png'): unknown {
  return {
    candidates: [
      { content: { parts: [{ text: 'Here is your image' }, { inlineData: { mimeType, data: PNG.toString('base64') } }] } },
    ],
  };
}

describe('NanoBananaImageProvider — Gemini generateContent', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function provider(env: Record<string, string> = { GEMINI_API_KEY: 'test-key' }): NanoBananaImageProvider {
    return new NanoBananaImageProvider(env, { timeoutMs: 5_000 });
  }

  it('asks for an image at the aspect the spec requests and decodes the returned bytes', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(imagePayload()));
    vi.stubGlobal('fetch', fetchSpy);

    const result = await provider().render({
      prompt: 'a lighthouse at dusk',
      alt: 'Lighthouse on a rocky coast',
      aspect: '16:9',
      style: 'warm film grain',
    });

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit & { body?: string }];
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent',
    );
    expect(init.headers).toMatchObject({ 'x-goog-api-key': 'test-key' });
    const body = JSON.parse(init.body ?? '{}');
    expect(body.contents[0].parts[0].text).toBe('a lighthouse at dusk. Style: warm film grain');
    expect(body.generationConfig.responseModalities).toEqual(['IMAGE']);
    expect(body.generationConfig.imageConfig.aspectRatio).toBe('16:9');

    expect(result).toMatchObject({
      mimeType: 'image/png',
      width: 1344,
      height: 768,
      provider: 'nano-banana',
      model: 'gemini-2.5-flash-image',
      prompt: 'a lighthouse at dusk. Style: warm film grain',
      seed: null, // Gemini accepts no seed, and the contract says so instead of faking one.
    });
    expect(Buffer.compare(result.bytes, PNG)).toBe(0);
  });

  it('derives the reported size from the same aspect table the local provider uses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(imagePayload())));

    const result = await provider().render({ prompt: 'x', alt: 'y', aspect: '1:1' });

    expect(result).toMatchObject({ width: 1024, height: 1024 });
  });

  it('fails as misconfigured when the API key is missing, before any network call', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(provider({}).render({ prompt: 'x', alt: 'y', aspect: '16:9' })).rejects.toMatchObject({
      code: 'image_provider_misconfigured',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('maps the documented error body to a typed rejection carrying the API message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } },
          400,
        ),
      ),
    );

    await expect(provider().render({ prompt: 'x', alt: 'y', aspect: '16:9' })).rejects.toMatchObject({
      code: 'image_rejected',
      message: expect.stringContaining('API key not valid'),
    });
  });

  it('rejects a response without image bytes instead of returning an empty file', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ candidates: [{ content: { parts: [{ text: 'no image' }] } }] })));

    await expect(provider().render({ prompt: 'x', alt: 'y', aspect: '16:9' })).rejects.toMatchObject({
      code: 'image_invalid_response',
    });
  });
});
