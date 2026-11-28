import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComfyUiImageProvider } from './comfyui.provider.js';

/**
 * The ComfyUI provider is the one network edge of local image generation. Its contract is a
 * three-step HTTP conversation (`POST /prompt` → poll `GET /history/{id}` → `GET /view`) plus a
 * bindings manifest that decides where each value lands in the exported workflow. Every test
 * stubs `fetch`, so the observable is exactly what we would send and what we hand back.
 */
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

const WORKFLOW = {
  '3': { class_type: 'KSampler', inputs: { seed: 1, steps: 28, cfg: 6.5 } },
  '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'juggernaut-xl-v9.safetensors' } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
  '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'ComfyUI' } },
};

const BINDINGS = {
  prompt: '6.inputs.text',
  negative: '7.inputs.text',
  width: '5.inputs.width',
  height: '5.inputs.height',
  seed: '3.inputs.seed',
  filenamePrefix: '9.inputs.filename_prefix',
};

/** Minimal fetch responses: the provider only reads `ok`, `status`, `json()` and `arrayBuffer()`. */
function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function binaryResponse(bytes: Buffer, mimeType = 'image/png'): Response {
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? mimeType : null) },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as Response;
}

const HISTORY_DONE = {
  p1: {
    status: { status_str: 'success', completed: true, messages: [] },
    outputs: { '9': { images: [{ filename: 'hero_0001.png', subfolder: 'citera', type: 'output' }] } },
  },
};

interface Call {
  url: string;
  init: RequestInit & { body?: string };
}

describe('ComfyUiImageProvider — POST /prompt, /history, /view', () => {
  let manifestDir: string;
  let manifestPath: string;
  let calls: Call[];

  beforeEach(async () => {
    manifestDir = await mkdtemp(join(tmpdir(), 'citera-comfyui-'));
    manifestPath = join(manifestDir, 'citera-hero.bindings.json');
    await writeFile(join(manifestDir, 'citera-hero.json'), JSON.stringify(WORKFLOW), 'utf8');
    await writeFile(
      manifestPath,
      JSON.stringify({ workflow: 'citera-hero.json', bindings: BINDINGS }),
      'utf8',
    );
    calls = [];
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(manifestDir, { recursive: true, force: true });
  });

  /** Stubs the three endpoints, allowing the history to stay empty for `pendingPolls` reads. */
  function stubComfy(pendingPolls = 0, overrides: Partial<Record<'prompt' | 'history' | 'view', Response>> = {}): void {
    let historyReads = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: Call['init']) => {
        calls.push({ url: String(url), init });
        if (String(url).endsWith('/prompt')) {
          return overrides.prompt ?? jsonResponse({ prompt_id: 'p1', number: 1, node_errors: {} });
        }
        if (String(url).includes('/history/p1')) {
          historyReads += 1;
          if (overrides.history) return overrides.history;
          return jsonResponse(historyReads > pendingPolls ? HISTORY_DONE : {});
        }
        if (String(url).includes('/view?')) {
          return overrides.view ?? binaryResponse(PNG);
        }
        throw new Error(`unexpected URL ${String(url)}`);
      }),
    );
  }

  function provider(overrides: Partial<{ workflowPath: string; timeoutMs: number }> = {}): ComfyUiImageProvider {
    return new ComfyUiImageProvider({
      baseUrl: 'http://127.0.0.1:8188',
      workflowPath: manifestPath,
      timeoutMs: 5_000,
      pollIntervalMs: 1,
      ...overrides,
    });
  }

  it('binds the spec into the exported workflow, then returns the rendered bytes with provenance', async () => {
    stubComfy(1);

    const result = await provider().render({
      prompt: 'a lighthouse at dusk',
      alt: 'Lighthouse on a rocky coast',
      aspect: '16:9',
      style: 'warm film grain',
    });

    const submit = JSON.parse(calls[0].init.body ?? '{}');
    expect(calls[0].url).toBe('http://127.0.0.1:8188/prompt');
    expect(submit.prompt['6'].inputs.text).toBe('a lighthouse at dusk. Style: warm film grain');
    expect(submit.prompt['7'].inputs.text).toEqual(expect.any(String));
    expect(submit.prompt['5'].inputs.width).toBe(1344);
    expect(submit.prompt['5'].inputs.height).toBe(768);
    expect(submit.prompt['3'].inputs.seed).toBe(result.seed);
    expect(submit.prompt['9'].inputs.filename_prefix).toMatch(/^citera\//);

    // Two history reads: the first is still pending, the second carries the output.
    expect(calls.filter((call) => call.url.includes('/history/p1'))).toHaveLength(2);
    expect(calls.at(-1)?.url).toBe(
      'http://127.0.0.1:8188/view?filename=hero_0001.png&subfolder=citera&type=output',
    );
    expect(result).toMatchObject({
      mimeType: 'image/png',
      width: 1344,
      height: 768,
      provider: 'comfyui',
      model: 'juggernaut-xl-v9.safetensors',
      prompt: 'a lighthouse at dusk. Style: warm film grain',
    });
    expect(Buffer.compare(result.bytes, PNG)).toBe(0);
    expect(result.seed).toBeTypeOf('number');
  });

  it('refuses a manifest that lost a binding, without touching the server', async () => {
    await writeFile(
      manifestPath,
      JSON.stringify({ workflow: 'citera-hero.json', bindings: { ...BINDINGS, seed: '3.inputs.missing' } }),
      'utf8',
    );
    stubComfy();

    await expect(
      provider().render({ prompt: 'x', alt: 'y', aspect: '16:9' }),
    ).rejects.toMatchObject({ code: 'image_workflow_invalid' });
    expect(calls).toHaveLength(0);
  });

  it('maps a failed execution to a typed rejection instead of returning an empty image', async () => {
    stubComfy(0, {
      history: jsonResponse({
        p1: { status: { status_str: 'error', completed: true, messages: ['out of memory'] }, outputs: {} },
      }),
    });

    await expect(
      provider().render({ prompt: 'x', alt: 'y', aspect: '16:9' }),
    ).rejects.toMatchObject({ code: 'image_rejected' });
  });

  it('reports a timeout as a timeout, not as an unreachable server', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const error = new Error('timed out');
        error.name = 'TimeoutError';
        throw error;
      }),
    );

    await expect(
      provider().render({ prompt: 'x', alt: 'y', aspect: '16:9' }),
    ).rejects.toMatchObject({ code: 'image_timeout' });
  });

  it('surfaces a workflow rejected by the server with its message', async () => {
    stubComfy(0, {
      prompt: jsonResponse({ error: { type: 'invalid_prompt', message: 'node 3 invalid' }, node_errors: {} }, 400),
    });

    await expect(
      provider().render({ prompt: 'x', alt: 'y', aspect: '16:9' }),
    ).rejects.toMatchObject({ code: 'image_rejected', message: expect.stringContaining('node 3 invalid') });
  });

  it('fails as misconfigured when the workflow path is not set', async () => {
    stubComfy();

    await expect(
      provider({ workflowPath: '' }).render({ prompt: 'x', alt: 'y', aspect: '16:9' }),
    ).rejects.toMatchObject({ code: 'image_provider_misconfigured' });
    expect(calls).toHaveLength(0);
  });
});
