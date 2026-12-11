import fs from "node:fs";
import path from "node:path";

/**
 * OpenAI-compatible LLM client with SSE streaming, multi-chunk `delta.tool_calls`
 * assembly, non-streaming/XML fallback parsing, and honest unavailability handling.
 */

export interface OpenAIToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type LlmChatRole = "system" | "user" | "assistant" | "tool";

export interface LlmChatMessage {
  role: LlmChatRole;
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

export type LlmProviderRole = "chat" | "decision";

export interface LlmClientConfig {
  role?: LlmProviderRole;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  extraHeaders?: Record<string, string>;
}

export interface LlmCompletionRequest {
  messages: LlmChatMessage[];
  tools?: OpenAIToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  responseFormat?: { type: "json_object" | "text" };
  onToken?: (delta: string) => void;
  signal?: AbortSignal;
}

export type DecisionQuestionSpec =
  | {
      type: "noul";
      instructions: string;
      criteria?: string | { true: string; false: string };
    }
  | {
      type: "choice";
      instructions: string;
      criteria: Record<string, string>;
      candidates?: string[];
    }
  | {
      type: "score";
      instructions: string;
      criteria: string[];
    };

export interface DecisionsApiRequest {
  state: string | Record<string, unknown> | unknown[];
  questions: Record<string, DecisionQuestionSpec>;
  signal?: AbortSignal;
}

export interface DecisionQuestionAnswer {
  type?: string;
  noul?: number;
  choice?: string;
  score?: number;
  probabilities?: Record<string, number>;
}

export interface DecisionsApiResult {
  status: "ok" | "unavailable" | "error";
  model: string;
  answers: Record<string, DecisionQuestionAnswer>;
  reason?: string;
}

export interface LlmCompletionResult {
  status: "ok" | "unavailable" | "error";
  content: string;
  toolCalls: LlmToolCall[];
  finishReason: string | null;
  model: string;
  reason?: string;
}

const DEFAULT_CHAT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_CHAT_MODEL = "gpt-4o-mini";
const DEFAULT_DECISION_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_DECISION_MODEL = "deepseek/deepseek-r1";
const DEFAULT_TIMEOUT_MS = 120_000;

let lastEnvMtimeMs = 0;

function refreshEnvFromDiskIfChanged(): void {
  const root = process.env.REPO_ROOT
    ? path.resolve(process.env.REPO_ROOT)
    : path.resolve(process.cwd(), "../..");
  const candidates = [path.join(root, ".env"), path.join(process.cwd(), ".env")];
  for (const file of candidates) {
    try {
      const stat = fs.statSync(file);
      if (stat.mtimeMs <= lastEnvMtimeMs) return;
      lastEnvMtimeMs = stat.mtimeMs;
      const lines = fs.readFileSync(file, "utf-8").split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq === -1) continue;
        const key = line.slice(0, eq).trim();
        let value = line.slice(eq + 1).trim();
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }
        if (
          key.startsWith("LLM_") ||
          key.startsWith("DECISION_LLM_") ||
          key.startsWith("OPENROUTER_") ||
          key.startsWith("DERIV_")
        ) {
          process.env[key] = value;
        }
      }
      return;
    } catch {
      // try next path
    }
  }
}

function isOpenRouterUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.includes("openrouter.ai");
  } catch {
    return false;
  }
}

export function readProviderConfig(
  role: LlmProviderRole = "chat",
  env: NodeJS.ProcessEnv = process.env
): LlmClientConfig {
  if (env === process.env) {
    refreshEnvFromDiskIfChanged();
  }
  const rawTimeout = Number(
    role === "decision"
      ? env.DECISION_LLM_TIMEOUT_MS || env.LLM_TIMEOUT_MS || DEFAULT_TIMEOUT_MS
      : env.LLM_TIMEOUT_MS || DEFAULT_TIMEOUT_MS
  );
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_TIMEOUT_MS;

  if (role === "decision") {
    const baseUrl = (
      env.DECISION_LLM_BASE_URL ||
      env.OPENROUTER_BASE_URL ||
      DEFAULT_DECISION_BASE_URL
    ).replace(/\/+$/, "");
    const apiKey = (
      env.DECISION_LLM_API_KEY ||
      env.OPENROUTER_API_KEY ||
      ""
    ).trim();
    const model = (env.DECISION_LLM_MODEL || DEFAULT_DECISION_MODEL).trim();
    const extraHeaders: Record<string, string> = {};
    if (isOpenRouterUrl(baseUrl)) {
      extraHeaders["HTTP-Referer"] = (
        env.OPENROUTER_SITE_URL || "http://localhost:3000"
      ).trim();
      extraHeaders["X-Title"] = (
        env.OPENROUTER_APP_NAME || "XAUUSD Hermes EV Agent"
      ).trim();
    }
    return { role, baseUrl, apiKey, model, timeoutMs, extraHeaders };
  }

  const baseUrl = (
    env.LLM_CHAT_BASE_URL ||
    env.LLM_BASE_URL ||
    DEFAULT_CHAT_BASE_URL
  ).replace(/\/+$/, "");
  const apiKey = (env.LLM_CHAT_API_KEY || env.LLM_API_KEY || "").trim();
  const model = (env.LLM_CHAT_MODEL || env.LLM_MODEL || DEFAULT_CHAT_MODEL).trim();
  const extraHeaders: Record<string, string> = {};
  if (isOpenRouterUrl(baseUrl)) {
    extraHeaders["HTTP-Referer"] = (
      env.OPENROUTER_SITE_URL || "http://localhost:3000"
    ).trim();
    extraHeaders["X-Title"] = (
      env.OPENROUTER_APP_NAME || "XAUUSD Hermes AI Chat"
    ).trim();
  }
  return { role, baseUrl, apiKey, model, timeoutMs, extraHeaders };
}

export function readLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmClientConfig {
  return readProviderConfig("chat", env);
}

export function maskSecret(secret: string): string | null {
  const trimmed = secret.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 8) return "****";
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function isDecisionsApiModel(model: string, baseUrl = ""): boolean {
  const m = model.trim().toLowerCase();
  const u = baseUrl.trim().toLowerCase();
  return (
    m.includes("lingdt-decision") ||
    u.endsWith("/decisions") ||
    u.includes("/api/alpha")
  );
}

export function resolveDecisionsEndpointUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (!clean) return "https://openrouter.ai/api/alpha/decisions";
  if (clean.endsWith("/decisions")) return clean;
  if (clean.endsWith("/api/alpha") || clean.endsWith("/alpha")) return `${clean}/decisions`;
  try {
    const parsed = new URL(clean);
    const trimmedPath = parsed.pathname.replace(/\/+$/, "");
    if (trimmedPath.endsWith("/v1")) {
      parsed.pathname = `${trimmedPath.slice(0, -3)}/alpha/decisions`;
    } else if (trimmedPath === "" || trimmedPath === "/") {
      parsed.pathname = "/api/alpha/decisions";
    } else {
      parsed.pathname = `${trimmedPath}/alpha/decisions`;
    }
    return parsed.toString();
  } catch {
    return `${clean}/alpha/decisions`;
  }
}

export function isLocalLlmEndpoint(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "ollama" ||
      parsed.hostname === "vllm"
    );
  } catch {
    return false;
  }
}

export function isLlmConfigured(config: LlmClientConfig = readLlmConfig()): boolean {
  return config.apiKey.length > 0 || isLocalLlmEndpoint(config.baseUrl);
}

/**
 * Fallback parser for models/providers that emit Hermes-style `<tool_call>{...}</tool_call>`
 * inside plain assistant text instead of OpenAI `tool_calls`.
 */
export function extractXmlToolCalls(text: string): { cleanText: string; toolCalls: LlmToolCall[] } {
  const toolCalls: LlmToolCall[] = [];
  const pattern = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  let idx = 0;

  const cleanText = text
    .replace(pattern, (_match, rawJson: string) => {
      idx += 1;
      try {
        const parsed = JSON.parse(rawJson.trim()) as {
          name?: unknown;
          arguments?: unknown;
        };
        if (typeof parsed.name === "string" && parsed.name.trim()) {
          const argsStr =
            typeof parsed.arguments === "string"
              ? parsed.arguments
              : JSON.stringify(parsed.arguments ?? {});
          toolCalls.push({
            id: `xml_call_${idx}`,
            name: parsed.name.trim(),
            arguments: argsStr,
          });
        }
      } catch {
        // Ignore malformed XML tool_call blocks and strip tag wrapper cleanly
      }
      return "";
    })
    .trim();

  return { cleanText, toolCalls };
}

interface RawToolCallDelta {
  index?: number;
  id?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface RawStreamChunk {
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      tool_calls?: RawToolCallDelta[];
    };
  }>;
}

interface RawNonStreamResponse {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
}

class ToolCallAccumulator {
  private readonly slots = new Map<number, { id: string; name: string; arguments: string }>();
  private readonly idToIndex = new Map<string, number>();
  private lastIndex = 0;

  push(deltas: RawToolCallDelta[] | undefined): void {
    if (!deltas) return;
    for (const delta of deltas) {
      let idx: number;
      if (typeof delta.index === "number") {
        idx = delta.index;
      } else if (delta.id && this.idToIndex.has(delta.id)) {
        idx = this.idToIndex.get(delta.id)!;
      } else if (delta.id) {
        idx = this.slots.size > 0 ? Math.max(...this.slots.keys()) + 1 : 0;
      } else {
        idx = this.lastIndex;
      }

      const existing = this.slots.get(idx) ?? {
        id: delta.id || `call_${idx + 1}`,
        name: "",
        arguments: "",
      };
      if (delta.id) {
        existing.id = delta.id;
        this.idToIndex.set(delta.id, idx);
      }
      if (delta.function?.name) existing.name += delta.function.name;
      if (delta.function?.arguments) existing.arguments += delta.function.arguments;
      this.slots.set(idx, existing);
      this.lastIndex = idx;
    }
  }

  values(): LlmToolCall[] {
    return Array.from(this.slots.entries())
      .sort(([a], [b]) => a - b)
      .map(([, item]) => item)
      .filter((item) => item.name.trim().length > 0);
  }
}

async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  model: string,
  onToken?: (delta: string) => void
): Promise<LlmCompletionResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const accumulator = new ToolCallAccumulator();
  let buffer = "";
  let content = "";
  let finishReason: string | null = null;
  let streamDone = false;
  let suppressingXmlToolCall = false;

  while (!streamDone) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let newlineIdx: number;
    while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);

      if (!line || !line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") {
        streamDone = true;
        break;
      }

      try {
        const chunk = JSON.parse(payload) as RawStreamChunk;
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const deltaContent = choice.delta?.content;
        if (typeof deltaContent === "string" && deltaContent.length > 0) {
          content += deltaContent;
          if (onToken && !suppressingXmlToolCall) {
            const xmlIdx = deltaContent.indexOf("<tool_call>");
            if (xmlIdx !== -1) {
              const prefix = deltaContent.slice(0, xmlIdx);
              if (prefix) onToken(prefix);
              suppressingXmlToolCall = true;
            } else {
              onToken(deltaContent);
            }
          }
        }
        accumulator.push(choice.delta?.tool_calls);
      } catch {
        // Ignore malformed SSE JSON frames from quirky proxies
      }
    }
  }

  if (streamDone) {
    await reader.cancel().catch(() => {});
  }

  let toolCalls = accumulator.values();
  if (toolCalls.length === 0 && content.includes("<tool_call>")) {
    const parsedXml = extractXmlToolCalls(content);
    content = parsedXml.cleanText;
    toolCalls = parsedXml.toolCalls;
  }

  return {
    status: "ok",
    content,
    toolCalls,
    finishReason,
    model,
  };
}

function parseJsonCompletion(json: RawNonStreamResponse, model: string): LlmCompletionResult {
  const choice = json.choices?.[0];
  let content = choice?.message?.content ?? "";
  let toolCalls: LlmToolCall[] = (choice?.message?.tool_calls ?? [])
    .map((tc, idx) => ({
      id: tc.id || `call_${idx + 1}`,
      name: tc.function?.name || "",
      arguments: tc.function?.arguments || "{}",
    }))
    .filter((tc) => tc.name.trim().length > 0);

  if (toolCalls.length === 0 && content.includes("<tool_call>")) {
    const parsedXml = extractXmlToolCalls(content);
    content = parsedXml.cleanText;
    toolCalls = parsedXml.toolCalls;
  }

  return {
    status: "ok",
    content,
    toolCalls,
    finishReason: choice?.finish_reason ?? null,
    model,
  };
}

export class OpenAICompatibleClient {
  constructor(
    private readonly config: LlmClientConfig = readLlmConfig(),
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  getConfig(): LlmClientConfig {
    return this.config;
  }

  isConfigured(): boolean {
    return isLlmConfigured(this.config);
  }

  private missingKeyHint(): string {
    return this.config.role === "decision"
      ? "DECISION_LLM_API_KEY / OPENROUTER_API_KEY belum dikonfigurasi di .env (EV Engine deterministik tetap aktif)."
      : "LLM_CHAT_API_KEY / LLM_API_KEY belum dikonfigurasi di .env (deterministic EV Decision Engine tetap aktif).";
  }

  private async postUpstream(
    url: string,
    bodyPayload: Record<string, unknown>,
    externalSignal?: AbortSignal
  ): Promise<
    | { ok: true; response: Response; cleanup: () => void }
    | { ok: false; reason: string }
  > {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const cleanup = () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    };

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(this.config.extraHeaders ?? {}),
    };
    if (this.config.apiKey) {
      headers.Authorization = `Bearer ${this.config.apiKey}`;
    }

    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(bodyPayload),
        signal: controller.signal,
      });
      if (!response.ok) {
        const errText = (await response.text().catch(() => "")).slice(0, 400);
        cleanup();
        return {
          ok: false,
          reason: `LLM upstream HTTP ${response.status}: ${errText || response.statusText}`,
        };
      }
      return { ok: true, response, cleanup };
    } catch (error) {
      cleanup();
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: `Gagal menghubungi LLM upstream: ${message}` };
    }
  }

  async completeChat(request: LlmCompletionRequest): Promise<LlmCompletionResult> {
    if (!this.isConfigured()) {
      return {
        status: "unavailable",
        content: "",
        toolCalls: [],
        finishReason: null,
        model: this.config.model,
        reason: this.missingKeyHint(),
      };
    }

    const wantStream = request.stream ?? Boolean(request.onToken);
    const bodyPayload: Record<string, unknown> = {
      model: this.config.model,
      messages: request.messages,
      temperature: request.temperature ?? 0.2,
      stream: wantStream,
    };
    if (request.maxTokens) bodyPayload.max_tokens = request.maxTokens;
    if (request.responseFormat) bodyPayload.response_format = request.responseFormat;
    if (request.tools && request.tools.length > 0) {
      bodyPayload.tools = request.tools;
      bodyPayload.tool_choice = "auto";
    }

    const req = await this.postUpstream(
      `${this.config.baseUrl}/chat/completions`,
      bodyPayload,
      request.signal
    );
    if (!req.ok) {
      return {
        status: "error",
        content: "",
        toolCalls: [],
        finishReason: null,
        model: this.config.model,
        reason: req.reason,
      };
    }

    try {
      const contentType = req.response.headers.get("content-type") || "";
      if (req.response.body && contentType.includes("text/event-stream")) {
        return await consumeSseStream(req.response.body, this.config.model, request.onToken);
      }

      const rawText = await req.response.text();
      const cleanedText = rawText.replace(/\s*data:\s*\[DONE\]\s*$/i, "").trim();
      const json = JSON.parse(cleanedText) as RawNonStreamResponse;
      const parsed = parseJsonCompletion(json, this.config.model);
      if (parsed.content && request.onToken) {
        request.onToken(parsed.content);
      }
      return parsed;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: "error",
        content: "",
        toolCalls: [],
        finishReason: null,
        model: this.config.model,
        reason: `Gagal menghubungi LLM upstream: ${message}`,
      };
    } finally {
      req.cleanup();
    }
  }

  async completeDecision(request: DecisionsApiRequest): Promise<DecisionsApiResult> {
    if (!this.isConfigured()) {
      return {
        status: "unavailable",
        model: this.config.model,
        answers: {},
        reason: this.missingKeyHint(),
      };
    }

    const endpoint = resolveDecisionsEndpointUrl(this.config.baseUrl);
    const statePayload =
      typeof request.state === "string" ? request.state : JSON.stringify(request.state);
    const req = await this.postUpstream(
      endpoint,
      {
        model: this.config.model,
        state: statePayload,
        questions: request.questions,
      },
      request.signal
    );
    if (!req.ok) {
      return {
        status: "error",
        model: this.config.model,
        answers: {},
        reason: req.reason,
      };
    }

    try {
      const json = (await req.response.json()) as {
        model?: string;
        answers?: Record<string, DecisionQuestionAnswer>;
        error?: { message?: string };
      };
      if (json?.error?.message) {
        return {
          status: "error",
          model: json.model || this.config.model,
          answers: {},
          reason: json.error.message,
        };
      }
      if (!json?.answers || typeof json.answers !== "object") {
        return {
          status: "error",
          model: json?.model || this.config.model,
          answers: {},
          reason: "Respons Decisions API tidak menyertakan objek 'answers' yang valid.",
        };
      }
      return {
        status: "ok",
        model: json.model || this.config.model,
        answers: json.answers,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: "error",
        model: this.config.model,
        answers: {},
        reason: `Gagal mem-parse respons Decisions API: ${message}`,
      };
    } finally {
      req.cleanup();
    }
  }

  async testConnection(): Promise<{
    status: "ok" | "unavailable" | "error";
    model: string;
    baseUrl: string;
    latencyMs: number;
    reason?: string;
  }> {
    const started = Date.now();
    if (isDecisionsApiModel(this.config.model, this.config.baseUrl)) {
      const res = await this.completeDecision({
        state: JSON.stringify({ probe: "healthcheck", symbol: "XAUUSD" }),
        questions: {
          ready: {
            type: "noul",
            instructions: "Is this JSON probe payload valid and readable?",
            criteria: {
              true: "Valid JSON healthcheck payload",
              false: "Malformed or unreadable payload",
            },
          },
        },
      });
      return {
        status: res.status,
        model: this.config.model,
        baseUrl: resolveDecisionsEndpointUrl(this.config.baseUrl),
        latencyMs: Date.now() - started,
        ...(res.reason ? { reason: res.reason } : {}),
      };
    }
    const res = await this.completeChat({
      messages: [{ role: "user", content: "Balas singkat: OK" }],
      maxTokens: 128,
      temperature: 0,
      stream: false,
    });
    return {
      status: res.status,
      model: this.config.model,
      baseUrl: this.config.baseUrl,
      latencyMs: Date.now() - started,
      ...(res.reason ? { reason: res.reason } : {}),
    };
  }
}

export function createLlmClientForRole(
  role: LlmProviderRole,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): OpenAICompatibleClient {
  return new OpenAICompatibleClient(readProviderConfig(role, env), fetchImpl);
}
