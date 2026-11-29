import { describe, expect, it } from 'vitest';
import { validateArticle } from './article.js';
import { GlmTextProvider, type ChatCompletionRequest, type ChatCompletionTransport } from './providers/glm.provider.js';
import { FakeTextProvider } from './providers/fake.provider.js';
import { createTextProvider } from './text-provider.factory.js';
import { PROMPT_VERSION, TextProviderError, type ArticleBrief } from './text-provider.js';

/**
 * S4: the text provider is a seam, not an import. The network call is an injected transport, so the
 * spec asserts the exact request that would leave the process — URL, method, auth header, model and
 * prompt — without reaching a gateway, and every failure mode maps to its own typed code.
 */
const ENV = {
  GLM_BASE_URL: 'https://gateway.example/v1/',
  GLM_API_KEY: 'test-key',
  GLM_TEXT_MODEL: 'glm-4.6',
};

const BRIEF: ArticleBrief = {
  targetKeyword: 'manchas solares',
  titleHint: 'Cómo quitar las manchas solares',
  articleType: 'HOW_TO',
  instructions: 'Sin promesas médicas y sin marcas.',
  minWords: 50,
  maxWords: 120,
  language: 'es',
};

/** 58 words of visible text with two matching h2, so it is what `validateArticle` accepts. */
const ARTICLE = {
  title: 'Cómo quitar las manchas solares',
  slug: 'como-quitar-las-manchas-solares',
  metaTitle: 'Cómo quitar las manchas solares paso a paso',
  metaDescription: 'Una rutina realista para quitar las manchas solares: qué funciona y en cuánto tiempo.',
  headings: ['Qué son las manchas solares', 'Cómo quitar las manchas solares'],
  bodyHtml: [
    '<h2>Qué son las manchas solares</h2>',
    '<p>Las manchas solares aparecen cuando el pigmento se concentra.</p>',
    '<h2>Cómo quitar las manchas solares</h2>',
    `<p>Una rutina constante aclara la piel con el tiempo. ${Array.from({ length: 30 }, (_, index) => `palabra${index + 1}`).join(' ')}</p>`,
  ].join(''),
  imageSpec: {
    prompt: 'Piel con manchas solares junto a una ventana',
    alt: 'Manchas solares en el brazo',
    aspect: '16:9',
  },
};

function chatCompletion(content: string): string {
  return JSON.stringify({
    id: 'chatcmpl-1',
    model: 'glm-4.6',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  });
}

/** Records what the provider asks for and answers with a fixed body, so nothing leaves the process. */
function transportReturning(body: string, status = 200): { calls: ChatCompletionRequest[]; transport: ChatCompletionTransport } {
  const calls: ChatCompletionRequest[] = [];
  const transport: ChatCompletionTransport = async (request) => {
    calls.push(request);
    return { ok: status >= 200 && status < 300, status, text: async () => body };
  };
  return { calls, transport };
}

/** Reads the typed code of a synchronous throw, so the assertion names the error we expect. */
function errorCodeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(TextProviderError);
    return (error as TextProviderError).code;
  }
  throw new Error('expected the factory to throw');
}

describe('createTextProvider — TEXT_PROVIDER selection', () => {
  it('defaults to the production provider when nothing is configured', () => {
    expect(createTextProvider({})).toBeInstanceOf(GlmTextProvider);
  });

  it('selects GLM for production, ignoring case and padding', () => {
    const provider = createTextProvider({ TEXT_PROVIDER: ' GLM ' });

    expect(provider).toBeInstanceOf(GlmTextProvider);
    expect(provider.name).toBe('glm');
  });

  it('selects the fake provider used by tests and offline work', () => {
    const provider = createTextProvider({ TEXT_PROVIDER: 'fake' });

    expect(provider).toBeInstanceOf(FakeTextProvider);
    expect(provider.name).toBe('fake');
  });

  it('rejects a misspelled provider name instead of silently writing with another one', () => {
    // A typo must fail loudly: a draft written by the wrong provider is invisible in the output.
    expect(errorCodeOf(() => createTextProvider({ TEXT_PROVIDER: 'glmm' }))).toBe(
      'text_provider_misconfigured',
    );
  });
});

describe('GlmTextProvider — OpenAI-compatible chat completions', () => {
  it('posts the brief to /chat/completions and parses the reply into the article shape', async () => {
    const { calls, transport } = transportReturning(chatCompletion(JSON.stringify(ARTICLE)));
    const provider = new GlmTextProvider({ env: ENV, transport });

    const result = await provider.generate(BRIEF);

    expect(calls).toHaveLength(1);
    const [request] = calls;
    // The base URL is normalised: a trailing slash in the environment never doubles the path.
    expect(request.url).toBe('https://gateway.example/v1/chat/completions');
    expect(request.method).toBe('POST');
    expect(request.headers).toMatchObject({
      'content-type': 'application/json',
      authorization: 'Bearer test-key',
    });

    const body = JSON.parse(request.body);
    expect(body.model).toBe('glm-4.6');
    // A strict JSON object is asked for, not hoped for.
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.messages[0].role).toBe('system');
    const prompt = body.messages[1].content as string;
    expect(body.messages[1].role).toBe('user');
    expect(prompt).toContain('manchas solares');
    expect(prompt).toContain('HOW_TO');
    expect(prompt).toContain('50');
    expect(prompt).toContain('120');
    expect(prompt).toContain('es');
    expect(prompt).toContain('Sin promesas médicas y sin marcas.');
    // The prompt contract names every field the validator will check.
    for (const field of ['title', 'slug', 'metaTitle', 'metaDescription', 'headings', 'bodyHtml', 'imageSpec']) {
      expect(body.messages[0].content).toContain(field);
    }

    expect(result.model).toBe('glm-4.6');
    expect(result.promptVersion).toBe(PROMPT_VERSION);
    // What came back is an article only because the validation pass says so.
    expect(validateArticle(result.raw, BRIEF).wordCount).toBe(58);
  });

  it('fails as misconfigured naming the missing variable, before any network call', async () => {
    const { calls, transport } = transportReturning(chatCompletion(JSON.stringify(ARTICLE)));
    const provider = new GlmTextProvider({
      env: { ...ENV, GLM_TEXT_MODEL: '  ' },
      transport,
    });

    await expect(provider.generate(BRIEF)).rejects.toMatchObject({
      code: 'text_provider_misconfigured',
      message: expect.stringContaining('GLM_TEXT_MODEL'),
    });
    expect(calls).toHaveLength(0);
  });

  it('maps a non-2xx answer to a typed rejection carrying the API message', async () => {
    const { transport } = transportReturning(
      JSON.stringify({ error: { message: 'model not found', type: 'invalid_request_error' } }),
      404,
    );

    await expect(new GlmTextProvider({ env: ENV, transport }).generate(BRIEF)).rejects.toMatchObject({
      code: 'text_provider_rejected',
      message: expect.stringContaining('model not found'),
    });
  });

  it('maps an aborted request to text_provider_timeout', async () => {
    const transport: ChatCompletionTransport = async () => {
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'AbortError' });
    };

    await expect(new GlmTextProvider({ env: ENV, transport }).generate(BRIEF)).rejects.toMatchObject({
      code: 'text_provider_timeout',
    });
  });

  it('maps a network failure to text_provider_unreachable, not to a timeout', async () => {
    const transport: ChatCompletionTransport = async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNREFUSED') });
    };

    await expect(new GlmTextProvider({ env: ENV, transport }).generate(BRIEF)).rejects.toMatchObject({
      code: 'text_provider_unreachable',
    });
  });

  it('rejects a response body that is not JSON', async () => {
    const { transport } = transportReturning('<html>502 Bad Gateway</html>', 200);

    await expect(new GlmTextProvider({ env: ENV, transport }).generate(BRIEF)).rejects.toMatchObject({
      code: 'text_provider_invalid_response',
    });
  });

  it('rejects message content that is not a JSON object', async () => {
    const { transport } = transportReturning(chatCompletion('Claro, aquí tienes tu artículo: {"title":"..."}'));

    await expect(new GlmTextProvider({ env: ENV, transport }).generate(BRIEF)).rejects.toMatchObject({
      code: 'text_provider_invalid_response',
    });
  });

  it('rejects a successful response that carries no message content', async () => {
    const { transport } = transportReturning(JSON.stringify({ choices: [] }));

    await expect(new GlmTextProvider({ env: ENV, transport }).generate(BRIEF)).rejects.toMatchObject({
      code: 'text_provider_invalid_response',
    });
  });
});

describe('FakeTextProvider — deterministic drafts', () => {
  it('returns the same article twice and satisfies the validation pass', async () => {
    const provider = new FakeTextProvider();

    const first = await provider.generate(BRIEF);
    const second = await provider.generate(BRIEF);

    expect(first).toEqual(second);
    expect(first.model).toBe('fake-deterministic');
    expect(first.promptVersion).toBe(PROMPT_VERSION);
    const article = validateArticle(first.raw, BRIEF);
    expect(article.bodyHtml).toContain('manchas solares');
    expect(article.wordCount).toBeGreaterThanOrEqual(BRIEF.minWords);
    expect(article.wordCount).toBeLessThanOrEqual(BRIEF.maxWords);
  });

  it('lands inside a real article word range, not just a test-sized one', async () => {
    const brief: ArticleBrief = { ...BRIEF, minWords: 1_200, maxWords: 2_000 };

    const result = await new FakeTextProvider().generate(brief);

    expect(validateArticle(result.raw, brief).wordCount).toBe(1_200);
  });
});
