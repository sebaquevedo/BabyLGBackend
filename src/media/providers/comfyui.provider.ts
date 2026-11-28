import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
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
 * Local ComfyUI backend. The workflow is an export in **API format** (numeric node keys, no
 * layout data) and values are injected by editing the parsed node inputs — the documented
 * mechanism. Substituting strings inside the JSON text is undocumented and would silently leave a
 * literal placeholder inside a prompt, so the manifest names the exact path of every value.
 *
 * Server API: `POST /prompt` → `{ prompt_id }`; `GET /history/{id}` returns `{}` while queued and
 * `outputs.<nodeId>.images[]` when done (`status.status_str` separates success from failure);
 * `GET /view?filename=&subfolder=&type=` returns the bytes.
 */

type GraphNode = { class_type?: string; inputs?: Record<string, unknown> };
type Graph = Record<string, GraphNode>;

const REQUIRED_BINDINGS = ['prompt', 'negative', 'width', 'height', 'seed', 'filenamePrefix'] as const;
type BindingKey = (typeof REQUIRED_BINDINGS)[number];
type Bindings = Record<BindingKey, string>;

/** Neutral default: keeps anatomy and text artifacts out without imposing a visual style. */
const DEFAULT_NEGATIVE = 'text, watermark, signature, blurry, low quality, deformed, extra limbs';

export interface ComfyUiOptions {
  baseUrl: string;
  workflowPath: string;
  timeoutMs?: number;
  /** Poll cadence for `/history`; the WebSocket route is faster but adds a second transport. */
  pollIntervalMs?: number;
}

interface ComfyImageRef {
  filename: string;
  subfolder: string;
  type: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a dot path such as `6.inputs.text`; `undefined` means the workflow does not have it. */
function readPath(root: unknown, path: string): unknown {
  let cursor: unknown = root;
  for (const segment of path.split('.')) {
    if (!isRecord(cursor)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

function writePath(root: unknown, path: string, value: unknown): void {
  const segments = path.split('.');
  const leaf = segments.pop() as string;
  let cursor: unknown = root;
  for (const segment of segments) {
    if (!isRecord(cursor)) {
      throw new ImageProviderError('image_workflow_invalid', `comfyui: binding path ${path} is not in the workflow`);
    }
    cursor = cursor[segment];
  }
  if (!isRecord(cursor)) {
    throw new ImageProviderError('image_workflow_invalid', `comfyui: binding path ${path} is not in the workflow`);
  }
  cursor[leaf] = value;
}

/** Sniffs the container instead of trusting the server's headers. */
function mimeTypeOf(bytes: Buffer): string {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return 'application/octet-stream';
}

export class ComfyUiImageProvider implements ImageProvider {
  readonly name: ImageProviderName = 'comfyui';

  private readonly baseUrl: string;
  private readonly workflowPath: string;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly clientId = randomUUID();
  private plan?: { workflow: Graph; bindings: Bindings };

  constructor(options: ComfyUiOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.workflowPath = options.workflowPath;
    this.timeoutMs = options.timeoutMs ?? 180_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
  }

  async render(spec: ImageSpec): Promise<RenderedImage> {
    const { workflow, bindings } = await this.loadPlan();
    const { width, height } = sizeFor(spec.aspect);
    const prompt = composePrompt(spec);
    const seed = Math.floor(Math.random() * 2 ** 32);

    const graph: Graph = structuredClone(workflow);
    writePath(graph, bindings.prompt, prompt);
    writePath(graph, bindings.negative, DEFAULT_NEGATIVE);
    writePath(graph, bindings.width, width);
    writePath(graph, bindings.height, height);
    writePath(graph, bindings.seed, seed);
    writePath(graph, bindings.filenamePrefix, `citera/hero-${seed}`);

    const promptId = await this.submit(graph);
    const image = await this.awaitOutput(promptId);
    const bytes = await this.download(image);

    return {
      bytes,
      mimeType: mimeTypeOf(bytes),
      width,
      height,
      provider: this.name,
      model: checkpointOf(graph),
      prompt,
      seed,
    };
  }

  /** Loads and validates the manifest once; a renamed node must break loudly, never silently. */
  private async loadPlan(): Promise<{ workflow: Graph; bindings: Bindings }> {
    if (this.plan) return this.plan;
    if (!this.workflowPath) {
      throw new ImageProviderError('image_provider_misconfigured', 'comfyui: COMFYUI_WORKFLOW_PATH is not set');
    }

    const manifest = await this.readJson(this.workflowPath, 'manifest');
    const workflowFile = manifest.workflow;
    if (typeof workflowFile !== 'string' || !workflowFile.trim()) {
      throw new ImageProviderError(
        'image_workflow_invalid',
        `comfyui: manifest ${this.workflowPath} needs a "workflow" path`,
      );
    }
    const workflowPath = resolve(dirname(this.workflowPath), workflowFile);
    const workflow = await this.readJson(workflowPath, 'workflow');

    const rawBindings = manifest.bindings;
    if (!isRecord(rawBindings)) {
      throw new ImageProviderError('image_workflow_invalid', 'comfyui: the manifest needs "bindings"');
    }
    const bindings = {} as Bindings;
    for (const key of REQUIRED_BINDINGS) {
      const path = rawBindings[key];
      if (typeof path !== 'string' || path.split('.').length < 2) {
        throw new ImageProviderError('image_workflow_invalid', `comfyui: binding "${key}" is missing`);
      }
      if (readPath(workflow, path) === undefined) {
        throw new ImageProviderError(
          'image_workflow_invalid',
          `comfyui: binding "${key}" points to ${path}, which the workflow does not have`,
        );
      }
      bindings[key] = path;
    }

    this.plan = { workflow: workflow as Graph, bindings };
    return this.plan;
  }

  private async readJson(path: string, what: string): Promise<Record<string, unknown>> {
    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch (error) {
      throw new ImageProviderError('image_workflow_invalid', `comfyui: cannot read the ${what} at ${path}`, {
        cause: error,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new ImageProviderError('image_workflow_invalid', `comfyui: the ${what} at ${path} is not valid JSON`, {
        cause: error,
      });
    }
    if (!isRecord(parsed)) {
      throw new ImageProviderError('image_workflow_invalid', `comfyui: the ${what} at ${path} is not a JSON object`);
    }
    return parsed;
  }

  private async submit(graph: Graph): Promise<string> {
    const response = await this.request(`${this.baseUrl}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: graph, client_id: this.clientId }),
    });
    const body = await this.json(response);
    if (!response.ok) {
      throw new ImageProviderError('image_rejected', `comfyui: ${describeComfyError(body, response.status)}`);
    }
    const promptId = body.prompt_id;
    if (typeof promptId !== 'string' || !promptId) {
      throw new ImageProviderError('image_invalid_response', 'comfyui: /prompt did not return a prompt_id');
    }
    return promptId;
  }

  private async awaitOutput(promptId: string): Promise<ComfyImageRef> {
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      const response = await this.request(`${this.baseUrl}/history/${encodeURIComponent(promptId)}`);
      const history = await this.json(response);
      if (!response.ok) {
        throw new ImageProviderError('image_unreachable', `comfyui: /history replied ${response.status}`);
      }
      const entry = history[promptId];
      if (isRecord(entry)) {
        const status = entry.status;
        if (isRecord(status) && status.status_str === 'error') {
          const messages = Array.isArray(status.messages) ? status.messages.join('; ') : 'no detail';
          throw new ImageProviderError('image_rejected', `comfyui: the execution failed (${messages})`);
        }
        const image = firstImage(entry);
        if (image) return image;
      }
      await sleep(this.pollIntervalMs);
    }
    throw new ImageProviderError(
      'image_timeout',
      `comfyui: no output for prompt ${promptId} within ${this.timeoutMs} ms`,
    );
  }

  private async download(image: ComfyImageRef): Promise<Buffer> {
    const query = [
      `filename=${encodeURIComponent(image.filename)}`,
      `subfolder=${encodeURIComponent(image.subfolder)}`,
      `type=${encodeURIComponent(image.type)}`,
    ].join('&');
    const response = await this.request(`${this.baseUrl}/view?${query}`);
    if (!response.ok) {
      throw new ImageProviderError('image_unreachable', `comfyui: /view replied ${response.status}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  private async request(url: string, init?: RequestInit): Promise<Response> {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) {
      const code = isTimeoutError(error) ? 'image_timeout' : 'image_unreachable';
      const detail = error instanceof Error ? error.message : String(error);
      throw new ImageProviderError(code, `comfyui: ${url} failed (${detail})`, { cause: error });
    }
  }

  private async json(response: Response): Promise<Record<string, unknown>> {
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new ImageProviderError('image_invalid_response', 'comfyui: the server replied with invalid JSON', {
        cause: error,
      });
    }
    return isRecord(body) ? body : {};
  }
}

function firstImage(entry: Record<string, unknown>): ComfyImageRef | null {
  const outputs = entry.outputs;
  if (!isRecord(outputs)) return null;
  for (const node of Object.values(outputs)) {
    if (!isRecord(node) || !Array.isArray(node.images)) continue;
    for (const candidate of node.images) {
      if (isRecord(candidate) && typeof candidate.filename === 'string' && candidate.filename.length > 0) {
        return {
          filename: candidate.filename,
          subfolder: typeof candidate.subfolder === 'string' ? candidate.subfolder : '',
          type: typeof candidate.type === 'string' ? candidate.type : 'output',
        };
      }
    }
  }
  return null;
}

function describeComfyError(body: Record<string, unknown>, status: number): string {
  const error = body.error;
  if (isRecord(error) && typeof error.message === 'string') return error.message;
  return `/prompt replied ${status}`;
}

/** Provenance: the checkpoint filename the workflow actually loads. */
function checkpointOf(graph: Graph): string {
  for (const node of Object.values(graph)) {
    const checkpoint = node?.inputs?.ckpt_name;
    if (typeof checkpoint === 'string' && checkpoint) return checkpoint;
  }
  return 'unknown';
}
