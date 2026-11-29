import { buildMessages } from '../prompt.js';
import {
  PROMPT_VERSION,
  TextProviderError,
  isTimeoutError,
  type ArticleBrief,
  type GeneratedText,
  type TextProvider,
  type TextProviderName,
} from '../text-provider.js';

/**
 * Production provider: GLM through the nan gateway, over the OpenAI-compatible chat-completions
 * call — `POST {GLM_BASE_URL}/chat/completions` with `Authorization: Bearer {GLM_API_KEY}` and
 * `response_format: { type: 'json_object' }`, so a strict JSON object is asked for rather than
 * hoped for. The reply is read from `choices[].message.content`.
 *
 * The gateway URL, the bearer header and the model id are an **owner confirmation, not a documented
 * fact** (S4): nothing in this repository fixes them, so every value is required from the
 * environment and a missing one fails typed instead of defaulting to an invented endpoint.
 *
 * The one network call is injected, like `S3AssetStorage`'s upload, so the spec asserts the exact
 * request that would leave the process without a gateway, a key or egress.
 */

type Env = Record<string, string | undefined>;

export interface ChatCompletionRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

/** The part of `fetch`'s `Response` the provider reads; a real `Response` satisfies it. */
export interface ChatCompletionResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type ChatCompletionTransport = (request: ChatCompletionRequest) => Promise<ChatCompletionResponse>;

export interface GlmTextProviderOptions {
  env?: Env;
  transport?: ChatCompletionTransport;
  timeoutMs?: number;
}

/** A long article is a long answer: two minutes is generous for one draft, and configurable. */
const DEFAULT_TIMEOUT_MS = 120_000;

const fetchTransport: ChatCompletionTransport = ({ url, ...init }) => fetch(url, init);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON that has to be an object: an array or a bare string is not an article, and not a reply. */
function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Documented error body: `{"error": {"message", "type", "param", "code"}}`. */
function describeApiError(envelope: Record<string, unknown> | null, status: number): string {
  const error = envelope?.error;
  if (isRecord(error)) {
    const kind = typeof error.type === 'string' ? error.type : String(status);
    const message = typeof error.message === 'string' ? error.message : 'request failed';
    return `${kind} ${message}`;
  }
  return `request failed with HTTP ${status}`;
}

function firstMessageContent(envelope: Record<string, unknown> | null): string | null {
  const choices = envelope && Array.isArray(envelope.choices) ? envelope.choices : [];
  for (const choice of choices) {
    if (!isRecord(choice) || !isRecord(choice.message)) continue;
    const content = choice.message.content;
    if (typeof content === 'string' && content.trim()) return content;
  }
  return null;
}

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class GlmTextProvider implements TextProvider {
  readonly name: TextProviderName = 'glm';

  private readonly env: Env;
  private readonly transport: ChatCompletionTransport;
  private readonly timeoutMs: number;

  constructor(options: GlmTextProviderOptions = {}) {
    this.env = options.env ?? process.env;
    this.transport = options.transport ?? fetchTransport;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async generate(brief: ArticleBrief): Promise<GeneratedText> {
    const baseUrl = this.required('GLM_BASE_URL').replace(/\/+$/, '');
    const apiKey = this.required('GLM_API_KEY');
    const model = this.required('GLM_TEXT_MODEL');

    let response: ChatCompletionResponse;
    try {
      response = await this.transport({
        url: `${baseUrl}/chat/completions`,
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          messages: buildMessages(brief),
          response_format: { type: 'json_object' },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const code = isTimeoutError(error) ? 'text_provider_timeout' : 'text_provider_unreachable';
      throw new TextProviderError(code, `glm: request failed (${detailOf(error)})`, { cause: error });
    }

    let body: string;
    try {
      body = await response.text();
    } catch (error) {
      throw new TextProviderError('text_provider_unreachable', `glm: response body unreadable (${detailOf(error)})`, {
        cause: error,
      });
    }

    const envelope = parseJsonObject(body);
    if (!response.ok) {
      throw new TextProviderError('text_provider_rejected', `glm: ${describeApiError(envelope, response.status)}`);
    }

    const content = firstMessageContent(envelope);
    if (!content) {
      throw new TextProviderError('text_provider_invalid_response', 'glm: the response carried no assistant message');
    }

    const raw = parseJsonObject(content);
    if (!raw) {
      throw new TextProviderError('text_provider_invalid_response', 'glm: the assistant message is not a JSON object');
    }

    return { raw, model, promptVersion: PROMPT_VERSION };
  }

  private required(name: string): string {
    const value = this.env[name]?.trim();
    if (!value) {
      throw new TextProviderError('text_provider_misconfigured', `glm: ${name} is not set`);
    }
    return value;
  }
}
