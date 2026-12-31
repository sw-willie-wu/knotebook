import Anthropic from "@anthropic-ai/sdk";

/**
 * `redirect: "manual"`: undici strips only Authorization/Cookie on cross-origin redirects, so
 * our custom `authorization` header would be forwarded to a third party. A 3xx then falls
 * into `!res.ok` and becomes UpstreamError.
 */

/** `upstreamBody` (cut to 2048 chars) is for the caller's log only: never log the whole err (a fetch error message can hold a credentialed URL) and never put it in the SSE error sent to the client. */
export class UpstreamError extends Error {
  constructor(
    public status: number,
    public upstreamBody?: string
  ) {
    super("upstream request failed");
    this.name = "UpstreamError";
  }
}

export interface UpstreamHandle {
  stream: AsyncIterable<string>;
  /** Kept for tests; the route aborts through the shared signal. */
  abort(): void;
}

export interface TemplateVars {
  text: string;
  instruction: string;
  focus: string;
}

const PLACEHOLDER_RE = /\{\{(text|instruction|focus)\}\}/g;

/**
 * A single regex pass, so a substituted value containing `{{instruction}}` isn't expanded
 * again. The replacer is a function because string replacements interpret `$&`, `$$` etc.
 */
export function renderUserTemplate(template: string, vars: TemplateVars): string {
  return template.replace(PLACEHOLDER_RE, (_match, name: keyof TemplateVars) => vars[name]);
}

const MAX_LOGGED_BODY_CHARS = 2048;

export function truncateBody(text: string): string {
  return text.length > MAX_LOGGED_BODY_CHARS ? `${text.slice(0, MAX_LOGGED_BODY_CHARS)}...(truncated)` : text;
}

export const SSE_LINE_MAX_CHARS = 1_048_576;
export const UPSTREAM_RESPONSE_MAX_BYTES = 4_194_304;
// Quick actions forward each delta instead of keeping it, so this cap only has to end a stream that never stops; at about 220 bytes per streamed token, 4 MiB would cut off a long reasoning-model answer.
export const QUICK_AI_RESPONSE_MAX_BYTES = 67_108_864;

export class UpstreamLineTooLongError extends Error {
  constructor() {
    super("upstream SSE line too long");
    this.name = "UpstreamLineTooLongError";
  }
}

export class UpstreamResponseTooLargeError extends Error {
  constructor() {
    super("upstream response too large");
    this.name = "UpstreamResponseTooLargeError";
  }
}

export async function* readBoundedSseLines(body: ReadableStream<Uint8Array>, onRead?: () => void, maxBytes = UPSTREAM_RESPONSE_MAX_BYTES): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new UpstreamResponseTooLargeError();
      onRead?.();
      const text = decoder.decode(value, { stream: true });
      buffer += text;
      // Only the new text can hold the next newline; rescanning the whole pending line on every read is quadratic when an upstream trickles one long line.
      if (!text.includes("\n")) {
        if (buffer.length > SSE_LINE_MAX_CHARS) throw new UpstreamLineTooLongError();
        continue;
      }
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
        const rawLine = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        if (rawLine.length > SSE_LINE_MAX_CHARS) throw new UpstreamLineTooLongError();
        yield rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      }
      if (buffer.length > SSE_LINE_MAX_CHARS) throw new UpstreamLineTooLongError();
    }
    buffer += decoder.decode();
    if (buffer.length > 0) yield buffer;
  } finally {
    reader.releaseLock();
  }
}

/** Reads only a little past the log cap, then cancels: an upstream must not make the server buffer an unbounded error body. */
export async function readErrorBody(res: Response): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length <= MAX_LOGGED_BODY_CHARS) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    // Keep what arrived; the status is what the caller acts on.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return truncateBody(text);
}

interface OpenAiCompatibleOpts {
  baseUrl: string;
  apiKey?: string;
  model: string;
  system: string;
  user: string;
  signal: AbortSignal;
}

interface OpenAiChatCompletionChunk {
  choices?: Array<{ delta?: { content?: unknown; reasoning_content?: unknown } }>;
}

/** Reasoning/thinking fields are dropped on purpose; `[DONE]` is a normal end. */
export function streamOpenAiCompatible(opts: OpenAiCompatibleOpts): UpstreamHandle {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (opts.signal.aborted) controller.abort();
  else opts.signal.addEventListener("abort", onAbort);

  async function* generate(): AsyncGenerator<string> {
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (opts.apiKey !== undefined) headers.authorization = `Bearer ${opts.apiKey}`;

      const res = await fetch(`${opts.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: opts.model,
          stream: true,
          messages: [
            { role: "system", content: opts.system },
            { role: "user", content: opts.user },
          ],
        }),
        signal: controller.signal,
        redirect: "manual",
      });

      if (!res.ok) {
        throw new UpstreamError(res.status, await readErrorBody(res));
      }
      if (res.body === null) {
        throw new UpstreamError(res.status);
      }

      for await (const line of readBoundedSseLines(res.body, undefined, QUICK_AI_RESPONSE_MAX_BYTES)) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice("data:".length).trim();
        if (payload.length === 0) continue;
        if (payload === "[DONE]") return;

        let parsed: OpenAiChatCompletionChunk;
        try {
          parsed = JSON.parse(payload) as OpenAiChatCompletionChunk;
        } catch {
          continue;
        }
        const delta = parsed.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta.length > 0) yield delta;
      }
    } finally {
      opts.signal.removeEventListener("abort", onAbort);
    }
  }

  return { stream: generate(), abort: () => controller.abort() };
}

export type ChatReasoningField = "reasoning_content" | "reasoning";
export interface ChatToolCallWire {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
export type ChatWireMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | ({ role: "assistant"; content: string | null; tool_calls?: ChatToolCallWire[] } & Partial<Record<ChatReasoningField, string>>)
  | { role: "tool"; tool_call_id: string; content: string };
export interface ChatToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface ChatStepCall {
  id: string;
  name: string;
  argsText: string;
}
export interface ChatStepResult {
  text: string;
  calls: ChatStepCall[];
  finishReason: string | null;
  reasoning: { field: ChatReasoningField; text: string } | null;
  /** The request's own size as the server counted it; null when it gave no usable number. */
  promptTokens: number | null;
}
export interface ChatStepOpts {
  baseUrl: string;
  apiKey?: string;
  body: string;
  step: number;
  signal: AbortSignal;
  maxBytes?: number;
  onText(text: string): void;
  /** Called when a call starts, with null while its name isn't known, and again once it is. */
  onToolCall(name: string | null): void;
  onActivity(): void;
  /** Called for a data line without answer text, `[DONE]` apart; `working` when it held a piece of reasoning or of a tool call. */
  onNoText?(working: boolean): void;
}

interface OpenAiChatChunk {
  choices?: Array<{ finish_reason?: unknown; delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown; tool_calls?: unknown } }>;
  usage?: { prompt_tokens?: unknown } | null;
  error?: unknown;
}
interface RawToolCallDelta {
  index?: unknown;
  id?: unknown;
  function?: { name?: unknown; arguments?: unknown };
}

export const wireTools = (tools: readonly ChatToolDef[]) => tools.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));

/** `includeUsage`, `noCalls`: some servers refuse a request that has the field either adds. */
export function buildChatRequestBody(o: { model: string; messages: readonly ChatWireMessage[]; tools?: readonly ChatToolDef[]; noCalls?: boolean; includeUsage?: boolean }): string {
  return JSON.stringify({
    model: o.model,
    stream: true,
    ...(o.includeUsage === true ? { stream_options: { include_usage: true } } : {}),
    messages: o.messages,
    ...(o.tools && o.tools.length > 0 ? { tools: wireTools(o.tools), ...(o.noCalls === true ? { tool_choice: "none" } : {}) } : {}),
  });
}

export async function streamChatStep(o: ChatStepOpts): Promise<ChatStepResult> {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (o.signal.aborted) controller.abort();
  else o.signal.addEventListener("abort", onAbort);
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (o.apiKey !== undefined) headers.authorization = `Bearer ${o.apiKey}`;
    const res = await fetch(`${o.baseUrl}/chat/completions`, { method: "POST", headers, body: o.body, signal: controller.signal, redirect: "manual" });
    if (!res.ok) throw new UpstreamError(res.status, await readErrorBody(res));
    if (res.body === null) throw new UpstreamError(res.status);

    let text = "";
    let reasoningText = "";
    let sawReasoningContent = false;
    let finishReason: string | null = null;
    let promptTokens: number | null = null;
    const calls: Array<{ id?: string; name: string; args: string }> = [];
    const slotByIndex = new Map<number, number>();
    for await (const line of readBoundedSseLines(res.body, undefined, o.maxBytes)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice("data:".length).trim();
      o.onActivity();
      if (payload === "[DONE]") break;
      let chunk: OpenAiChatChunk | null = null;
      try {
        chunk = JSON.parse(payload) as OpenAiChatChunk | null;
      } catch {
        // A line that isn't JSON holds nothing to use.
      }
      // Gateways can report a failure inside a 200 stream, some alongside a choices entry whose finish reason is "error".
      if (chunk !== null && typeof chunk === "object" && chunk.error != null) throw new UpstreamError(res.status, truncateBody(payload));
      // Usually a last chunk of its own with no choices; some servers send a running count in every chunk.
      const tokens = chunk?.usage?.prompt_tokens;
      if (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0) promptTokens = tokens;
      const choice = chunk?.choices?.[0];
      if (!choice) {
        o.onNoText?.(false);
        continue;
      }
      if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
      const delta = choice.delta ?? {};
      // Some servers send the same thinking text in both fields; reading both would double it.
      if (typeof delta.reasoning_content === "string") {
        sawReasoningContent = true;
        reasoningText += delta.reasoning_content;
      } else if (typeof delta.reasoning === "string") {
        reasoningText += delta.reasoning;
      }
      const piece = typeof delta.content === "string" ? delta.content : "";
      if (piece !== "") {
        text += piece;
        o.onText(piece);
      }
      for (const raw of Array.isArray(delta.tool_calls) ? (delta.tool_calls as RawToolCallDelta[]) : []) {
        if (raw === null || typeof raw !== "object") continue;
        const name = typeof raw.function?.name === "string" ? raw.function.name : "";
        const id = typeof raw.id === "string" && raw.id !== "" ? raw.id : undefined;
        let slot = typeof raw.index === "number" ? slotByIndex.get(raw.index) : calls.length > 0 && name === "" && id === undefined ? calls.length - 1 : undefined;
        if (slot === undefined) {
          calls.push({ id, name, args: "" });
          slot = calls.length - 1;
          if (typeof raw.index === "number") slotByIndex.set(raw.index, slot);
          o.onToolCall(name === "" ? null : name);
        } else if (name !== "" && calls[slot]!.name === "") {
          calls[slot]!.name = name;
          o.onToolCall(name);
        }
        const a = raw.function?.arguments;
        if (typeof a === "string") calls[slot]!.args += a;
        else if (a !== null && typeof a === "object") calls[slot]!.args += JSON.stringify(a);
      }
      // After the calls, so the first piece of a call is already told with its name.
      if (piece === "") {
        const some = (v: unknown): boolean => typeof v === "string" && v.length > 0;
        o.onNoText?.(some(delta.reasoning_content) || some(delta.reasoning) || (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0));
      }
    }
    // The same ids go into the echoed assistant message and the tool results, so the next request stays consistent.
    const seen = new Set<string>();
    const out: ChatStepCall[] = calls.map((call, i) => {
      let id = call.id ?? `call_${o.step}_${i}`;
      if (seen.has(id)) {
        let k = i;
        while (seen.has(`${id}_${k}`)) k++;
        id = `${id}_${k}`;
      }
      seen.add(id);
      return { id, name: call.name, argsText: call.args === "" ? "{}" : call.args };
    });
    return {
      text,
      calls: out,
      finishReason,
      reasoning: reasoningText === "" ? null : { field: sawReasoningContent ? "reasoning_content" : "reasoning", text: reasoningText },
      promptTokens,
    };
  } finally {
    o.signal.removeEventListener("abort", onAbort);
    // This abort is what closes the connection: the reader releases its lock without cancelling the body, and some servers keep the connection open after [DONE].
    controller.abort();
  }
}

interface AnthropicOpts {
  apiKey: string;
  baseUrl?: string;
  model: string;
  system: string;
  user: string;
  signal: AbortSignal;
}

// Required by the Messages API; quick actions are short transforms.
const ANTHROPIC_MAX_TOKENS = 4096;

/**
 * SDK errors propagate as-is (the caller's catch-all treats all error types alike).
 * `redirect: "manual"`: the SDK's `x-api-key` isn't stripped by undici on cross-origin
 * redirects, so a hijacked upstream answering 302 would receive the plaintext key. Only
 * `text_delta` text is forwarded; thinking deltas are dropped on purpose.
 */
export function streamAnthropic(opts: AnthropicOpts): UpstreamHandle {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (opts.signal.aborted) controller.abort();
  else opts.signal.addEventListener("abort", onAbort);

  async function* generate(): AsyncGenerator<string> {
    try {
      // jsdom's window/document on globalThis (notes/editing/runtime.ts) would trigger the SDK's browser detection.
      const client = new Anthropic({ apiKey: opts.apiKey, baseURL: opts.baseUrl, fetchOptions: { redirect: "manual" }, dangerouslyAllowBrowser: true });
      const stream = client.messages.stream(
        {
          model: opts.model,
          max_tokens: ANTHROPIC_MAX_TOKENS,
          system: opts.system,
          messages: [{ role: "user", content: opts.user }],
        },
        { signal: controller.signal }
      );
      for await (const event of stream) {
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yield event.delta.text;
        }
      }
    } finally {
      opts.signal.removeEventListener("abort", onAbort);
    }
  }

  return { stream: generate(), abort: () => controller.abort() };
}
