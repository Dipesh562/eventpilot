import { GoogleGenAI } from "@google/genai";
import { z } from "zod";
import { DEFAULT_LLM_MODEL, LLM_TIMEOUT_MS } from "./constants";
import { isPlainRecord, stripEnvQuotes } from "./format";

/** Structured error returned by the server-side Gemini SDK wrapper. */
export class LlmError extends Error {
  readonly statusCode: number;
  readonly retryable: boolean;
  readonly safeMessage: string;

  constructor(safeMessage: string, statusCode = 502, retryable = true) {
    super(safeMessage);
    this.name = "LlmError";
    this.safeMessage = safeMessage;
    this.statusCode = statusCode;
    this.retryable = retryable;
  }
}

function getServerConfig(): { apiKey: string; model: string } {
  if (typeof window !== "undefined") {
    throw new LlmError("AI client cannot execute in the browser.", 500, false);
  }
  const apiKey = stripEnvQuotes(process.env.GEMINI_API_KEY);
  if (!apiKey) {
    throw new LlmError(
      "Server configuration incomplete: GEMINI_API_KEY is not set in .env.local.",
      503,
      false,
    );
  }
  const model = stripEnvQuotes(process.env.GEMINI_MODEL) || DEFAULT_LLM_MODEL;
  return { apiKey, model };
}

function extractErrorStatus(err: Error): number | undefined {
  const raw = Reflect.get(err, "status");
  return typeof raw === "number" ? raw : undefined;
}

interface SdkErrorRule {
  statuses: ReadonlyArray<number>;
  pattern: RegExp;
  build: (status: number | undefined) => LlmError;
}

const SDK_ERROR_RULES: ReadonlyArray<SdkErrorRule> = [
  {
    statuses: [401, 403],
    pattern: /api key not valid|api_key_invalid|permission denied|unauthenticated/i,
    build: () => new LlmError("Model authentication failed on the server. Verify GEMINI_API_KEY.", 502, false),
  },
  {
    statuses: [429],
    pattern: /quota|rate limit|resource_exhausted/i,
    build: () => new LlmError("Model rate limit or quota reached. Wait a moment and retry.", 429, true),
  },
  {
    statuses: [404],
    pattern: /model.*not found|not supported/i,
    build: () =>
      new LlmError("Configured GEMINI_MODEL is unavailable. Try setting GEMINI_MODEL=gemini-3.5-flash-lite.", 502, false),
  },
  {
    statuses: [400],
    pattern: /invalid_argument|bad request/i,
    build: () =>
      new LlmError("Model rejected the request (400). Verify GEMINI_API_KEY and GEMINI_MODEL on the server.", 502, false),
  },
  {
    statuses: [500, 502, 503, 504],
    pattern: /unavailable|overloaded|high demand|internal error/i,
    build: (status) =>
      new LlmError(`The Gemini model service is temporarily busy (${status ?? 503}). Please retry.`, 503, true),
  },
  {
    statuses: [],
    pattern: /fetch failed|econnreset|enotfound|etimedout|network/i,
    build: () => new LlmError("Network error reaching the Gemini API from the server. Please retry.", 502, true),
  },
];

function classifySdkError(err: unknown): LlmError {
  if (err instanceof LlmError) return err;

  if (!(err instanceof Error)) {
    console.error("[llm] Unknown Gemini error:", String(err));
    return new LlmError("The planning model returned an unexpected error. Please retry.", 502, true);
  }

  const status = extractErrorStatus(err);
  console.error("[llm] Gemini SDK error:", { name: err.name, status: status ?? null, message: err.message.slice(0, 300) });

  if (err.name === "AbortError" || /timed? out|aborted/i.test(err.message)) {
    return new LlmError("The planning model timed out after 45 seconds. Please retry.", 504, true);
  }

  const matched = SDK_ERROR_RULES.find(
    (rule) => (status !== undefined && rule.statuses.includes(status)) || rule.pattern.test(err.message),
  );
  return matched
    ? matched.build(status)
    : new LlmError("The planning model returned an unexpected error. Please retry.", 502, true);
}

async function callOnce<T>(params: {
  ai: GoogleGenAI;
  model: string;
  prompt: string;
  jsonSchema: Record<string, unknown>;
  schema: z.ZodType<T>;
  timeoutMs: number;
}): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);

  let rawText = "";
  try {
    const response = await params.ai.models.generateContent({
      model: params.model,
      contents: params.prompt,
      config: {
        abortSignal: controller.signal,
        responseMimeType: "application/json",
        responseJsonSchema: params.jsonSchema,
      },
    });
    rawText = response.text ?? "";
  } catch (err: unknown) {
    throw classifySdkError(err);
  } finally {
    clearTimeout(timer);
  }

  if (!rawText.trim()) {
    throw new LlmError("Model returned an empty response.", 502, true);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new LlmError("Model output was not valid JSON.", 502, true);
  }

  const validated = params.schema.safeParse(parsedJson);
  if (!validated.success) {
    const issues = validated.error.issues
      .slice(0, 6)
      .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
      .join("; ");
    throw new LlmError(`Schema validation error: ${issues}`, 502, true);
  }

  return validated.data;
}

const CFG_BLOAT_KEYS = new Set([
  "$schema",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
]);

function simplifyJsonSchemaForGemini(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(simplifyJsonSchemaForGemini);
  }
  if (isPlainRecord(node)) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (CFG_BLOAT_KEYS.has(key)) continue;
      out[key] = simplifyJsonSchemaForGemini(value);
    }
    return out;
  }
  return node;
}

/**
 * Requests structured JSON from the configured Gemini model, validates against Zod,
 * aborts after 45s per call, and retries once with the validation error if schema validation fails.
 */
export async function generateStructuredJson<T>(options: {
  prompt: string;
  schema: z.ZodType<T>;
  timeoutMs?: number;
}): Promise<T> {
  const { apiKey, model } = getServerConfig();
  const timeoutMs = options.timeoutMs ?? LLM_TIMEOUT_MS;
  const ai = new GoogleGenAI({ apiKey });
  const simplified = simplifyJsonSchemaForGemini(z.toJSONSchema(options.schema));
  const jsonSchema = isPlainRecord(simplified) ? simplified : {};

  try {
    return await callOnce({
      ai,
      model,
      prompt: options.prompt,
      jsonSchema,
      schema: options.schema,
      timeoutMs,
    });
  } catch (firstErr: unknown) {
    const shouldRetry =
      firstErr instanceof LlmError &&
      firstErr.retryable &&
      (firstErr.safeMessage.startsWith("Schema validation error:") ||
        firstErr.safeMessage === "Model output was not valid JSON." ||
        firstErr.safeMessage === "Model returned an empty response.");

    if (!shouldRetry) throw firstErr;

    const retryPrompt = [
      options.prompt,
      "",
      "PREVIOUS ATTEMPT FAILED VALIDATION. Fix all errors below and return strictly valid JSON matching the schema:",
      firstErr.safeMessage,
    ].join("\n");

    return callOnce({
      ai,
      model,
      prompt: retryPrompt,
      jsonSchema,
      schema: options.schema,
      timeoutMs,
    });
  }
}
