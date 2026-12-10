import { createHash, randomUUID } from "node:crypto";
import { DefaultExecutor } from "./default.ts";
import type { ExecuteInput, ExecutorExecuteResult, ProviderCredentials } from "./base.ts";
import mistralVibeRegistry from "../config/providers/registry/mistralvibe/index.ts";
import { recordMistralVibeChatUsage } from "../services/usage/mistralvibe.ts";

/**
 * Mistral Vibe executor — ported from the 9Router `mistralvibe` executor.
 *
 * Speaks to `https://api.mistral.ai/v1/chat/completions` exactly like the
 * official Mistral Vibe CLI client: Vibe metadata (`call_source: vibe_code`),
 * `Mistral-Vibe` User-Agent, deterministic `x-affinity` session routing, and
 * strict payload normalization for Mistral's `extra="forbid"` validator.
 * The public `zai-glm-5-3-flash-vibe` id maps to the upstream
 * `zai-glm-5-3-flash-vibe-free` id; paid-tier-only ids are rejected locally.
 * Entitlement remains server-enforced per key (403 `tier_not_allowed`).
 */

export const VIBE_VERSION = "3.2.1";
export const VIBE_USER_AGENT = `mistral-client-python/Mistral-Vibe/${VIBE_VERSION}`;
export const VIBE_METADATA = Object.freeze({
  agent_entrypoint: "cli",
  agent_version: VIBE_VERSION,
  client_name: "vibe_code",
  client_version: VIBE_VERSION,
  call_type: "main_call",
  call_source: "vibe_code",
  version: VIBE_VERSION,
});

// Verified live against api.mistral.ai (HTTP 400 code 3051: "reasoning_effort is not enabled for this model").
const NO_REASONING_EFFORT_RE = /^(codestral-|mistral-code-|pixtral-|ministral-|voxtral-)/i;

// Verified live output cap on zai-glm-5-3-flash-vibe-free (hard-truncates at 32000).
const MODEL_MAX_OUTPUT_CAPS: Record<string, number> = Object.freeze({
  "zai-glm-5-3-flash-vibe-free": 32000,
});

export const DEFAULT_MODEL = "mistral-vibe-cli-latest";

// Models confirmed HTTP 403:1910 (requires higher subscription plan) on free accounts.
export const UPGRADE_ONLY_MODELS = new Set([
  "mistral-large-4-0",
  "zai-glm-5-3",
  "zai-glm-5-3-flash",
  "deepseek-v4-1-flash-1017",
]);

export const REASONING_EFFORTS = new Set([
  "none",
  "off",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const UPSTREAM_TO_PUBLIC_MODEL: Record<string, string> = Object.freeze({
  "zai-glm-5-3-flash-vibe-free": "zai-glm-5-3-flash-vibe",
});

export const PUBLIC_TO_UPSTREAM_MODEL: Record<string, string> = Object.freeze({
  "zai-glm-5-3-flash-vibe": "zai-glm-5-3-flash-vibe-free",
});

export const MISTRALVIBE_CATALOG_IDS: Set<string> = new Set(
  ((mistralVibeRegistry as any).models || []).map((m: any) => m.id)
);

const CATALOG_LOWER_TO_CANONICAL = new Map<string, string>(
  ((mistralVibeRegistry as any).models || []).map((m: any) => [
    String(m.id).toLowerCase(),
    PUBLIC_TO_UPSTREAM_MODEL[m.id] || m.id,
  ])
);

const MISTRAL_PASSTHROUGH_PREFIX_RE = /^(mistral-|ministral-|codestral-|magistral-|voxtral-|devstral-|pixtral-|zai-glm-)/i;
const MISTRAL_TCID_RE = /^[A-Za-z0-9]{9}$/;

const PASSTHROUGH_FIELDS = [
  "temperature",
  "top_p",
  "max_tokens",
  "stream",
  "stop",
  "random_seed",
  "response_format",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "presence_penalty",
  "frequency_penalty",
  "n",
  "safe_prompt",
  "reasoning_effort",
  "stream_options",
];

/**
 * Strip provider alias prefixes (`mv/`, `mv-`, `mistralvibe/`, `mistralvibe-`, `mistral-vibe/`, `mistral-vibe-`).
 */
export function stripAliasPrefix(name: unknown): string {
  let s = String(name || "").trim();
  const slashPrefixes = ["mistralvibe/", "mistral-vibe/", "mv/"];
  for (const prefix of slashPrefixes) {
    if (s.toLowerCase().startsWith(prefix)) {
      s = s.slice(prefix.length);
      break;
    }
  }
  const dashPrefixes = ["mistralvibe-", "mistral-vibe-", "mv-"];
  for (const prefix of dashPrefixes) {
    if (s.toLowerCase().startsWith(prefix)) {
      s = s.slice(prefix.length);
      break;
    }
  }
  return s;
}

/**
 * Resolve requested model string to `{ model, upgradeOnly }`.
 */
export function resolveMistralVibeModel(requested: unknown): { model: string; upgradeOnly: boolean } {
  if (!requested) {
    return { model: DEFAULT_MODEL, upgradeOnly: false };
  }
  const clean = stripAliasPrefix(requested);
  if (!clean) {
    return { model: DEFAULT_MODEL, upgradeOnly: false };
  }
  const lower = clean.toLowerCase();
  if (UPGRADE_ONLY_MODELS.has(lower)) {
    return { model: clean, upgradeOnly: true };
  }
  if (CATALOG_LOWER_TO_CANONICAL.has(lower)) {
    return { model: CATALOG_LOWER_TO_CANONICAL.get(lower) as string, upgradeOnly: false };
  }
  if (MISTRAL_PASSTHROUGH_PREFIX_RE.test(clean)) {
    return { model: clean, upgradeOnly: false };
  }
  return { model: DEFAULT_MODEL, upgradeOnly: false };
}

/**
 * Compute deterministic RFC-4122 UUIDv4-formatted `x-affinity` / `metadata.session_id`
 * for KV-cache routing, matching official `mistral-vibe` UUID4 format while staying
 * stable across turns of the same conversation and isolated per connection.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hashToUuidV4(seed: unknown): string {
  const bytes = createHash("sha256").update(String(seed || "default"), "utf8").digest().subarray(0, 16);
  // Stamp RFC-4122 version 4 and variant 10xx bits so the value is a valid UUIDv4
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function computeRequestAffinity(messages: any, credentials: any = null): string {
  const clientSession = typeof credentials?._clientSessionId === "string" ? credentials._clientSessionId.trim() : "";
  if (clientSession) {
    return UUID_RE.test(clientSession) ? clientSession.toLowerCase() : hashToUuidV4(`sess:${clientSession}`);
  }

  const connScope = String(credentials?.connectionId || credentials?._connection?.id || "");
  if (!Array.isArray(messages) || messages.length === 0) {
    return hashToUuidV4(`empty:${connScope}`);
  }

  // Combine system prompt prefix + first user message prefix + connection scope so
  // different conversations sharing the same agent system prompt don't collide.
  const extractText = (msg: any): string => {
    if (!msg || typeof msg !== "object") return "";
    if (typeof msg.content === "string") return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content.map((p: any) => (typeof p === "string" ? p : p?.text || "")).join("");
    }
    return msg.content != null ? String(msg.content) : "";
  };

  const first = messages[0];
  const firstUser = messages.find((m: any) => m && m.role === "user");
  const seed = `${connScope}|${extractText(first).slice(0, 256)}|${firstUser && firstUser !== first ? extractText(firstUser).slice(0, 128) : ""}`;
  return hashToUuidV4(seed);
}

/**
 * Deterministically map arbitrary OpenAI tool_call_id values to Mistral's 9-char `[A-Za-z0-9]{9}` format.
 */
export function normalizeToolCallId(rawId: unknown, idMap: Map<string, string>): string {
  if (!rawId) {
    return randomUUID().replace(/-/g, "").slice(0, 9);
  }
  const s = String(rawId);
  if (MISTRAL_TCID_RE.test(s)) {
    return s;
  }
  if (!idMap.has(s)) {
    idMap.set(s, createHash("sha256").update(s, "utf8").digest("hex").slice(0, 9));
  }
  return idMap.get(s) as string;
}

function normalizeContentParts(content: any, { flattenTextOnly = false }: { flattenTextOnly?: boolean } = {}): any {
  if (!Array.isArray(content)) return content;
  const out: any[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      out.push({ type: "text", text: part });
      continue;
    }
    if (!part || typeof part !== "object") continue;
    const ptype = part.type;
    if (ptype === "text" || ptype === "input_text") {
      out.push({ type: "text", text: String(part.text ?? "") });
    } else if (ptype === "image_url" || ptype === "input_image") {
      const iu = part.image_url ?? part.url;
      if (iu && typeof iu === "object" && iu.url) {
        const cleanIu: any = { url: String(iu.url) };
        if (typeof iu.detail === "string" && iu.detail) cleanIu.detail = iu.detail;
        out.push({ type: "image_url", image_url: cleanIu });
      } else if (typeof iu === "string" && iu) {
        out.push({ type: "image_url", image_url: { url: iu } });
      }
    } else if (ptype === "thinking" || ptype === "redacted_thinking" || ptype === "reasoning") {
      // Never echo thinking/reasoning blocks back on input messages (Mistral 422 extra_forbidden).
      continue;
    } else if (typeof part.text === "string") {
      out.push({ type: "text", text: part.text });
    }
  }
  if (flattenTextOnly && out.every((p) => p.type === "text")) {
    return out.map((p) => p.text).join("\n");
  }
  return out;
}

/**
 * Repair message sequence invariants enforced by Mistral's chat validator (HTTP 400 code 3230):
 *  1. Every assistant `tool_calls` entry must be immediately followed by matching `role: "tool"`
 *     responses before any subsequent user/assistant message; synthesize an interrupted placeholder
 *     for missing IDs and drop unmatched/orphaned `role: "tool"` turns.
 *  2. If the final message is an assistant message without `tool_calls`, mark `prefix: true`
 *     so Mistral serves it as a legal assistant prefill instead of HTTP 400 code 3230.
 */
function repairMessageOrdering(messages: any[]): any[] {
  const repaired: any[] = [];
  let i = 0;

  while (i < messages.length) {
    const msg = messages[i];
    if (msg.role === "tool") {
      // Orphaned tool result without a preceding assistant tool_calls turn — drop to avoid 400:3230.
      i += 1;
      continue;
    }

    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      repaired.push(msg);
      const expectedIds = msg.tool_calls.map((tc: any) => tc.id);
      const nameById = new Map<string, string>(msg.tool_calls.map((tc: any) => [tc.id, tc.function?.name || "tool"]));
      const expectedSet = new Set(expectedIds);
      const seen = new Map<string, any>();

      let j = i + 1;
      while (j < messages.length && messages[j].role === "tool") {
        const tm = messages[j];
        if (expectedSet.has(tm.tool_call_id) && !seen.has(tm.tool_call_id)) {
          seen.set(tm.tool_call_id, tm);
        }
        j += 1;
      }

      for (const tcId of expectedIds) {
        if (seen.has(tcId)) {
          repaired.push(seen.get(tcId));
        } else {
          repaired.push({
            role: "tool",
            tool_call_id: tcId,
            name: nameById.get(tcId) || "tool",
            content: "[Tool execution interrupted]",
          });
        }
      }
      i = j;
      continue;
    }

    repaired.push(msg);
    i += 1;
  }

  const last = repaired[repaired.length - 1];
  if (last && last.role === "assistant" && (!Array.isArray(last.tool_calls) || last.tool_calls.length === 0)) {
    last.prefix = true;
  }

  return repaired;
}

/**
 * Normalize OpenAI `messages` array for `https://api.mistral.ai/v1/chat/completions`.
 * Uses a strict per-role field allowlist because Mistral enforces Pydantic `extra="forbid"`
 * and returns HTTP 422 on OpenAI fields like `refusal`, `annotations`, `audio`, or `name`
 * on non-tool roles.
 */
export function normalizeMessages(messages: any): any[] {
  const idMap = new Map<string, string>();
  const out: any[] = [];

  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== "object") continue;
    let role = String(m.role || "user").toLowerCase();
    if (role === "developer") role = "system";
    else if (role === "function") role = "tool";
    if (role !== "system" && role !== "user" && role !== "assistant" && role !== "tool") {
      role = "user";
    }

    if (role === "system") {
      const content = m.content === undefined || m.content === null
        ? ""
        : Array.isArray(m.content)
          ? normalizeContentParts(m.content, { flattenTextOnly: true })
          : typeof m.content === "string"
            ? m.content
            : JSON.stringify(m.content);
      out.push({ role: "system", content });
      continue;
    }

    if (role === "user") {
      let content;
      if (m.content === undefined || m.content === null) {
        content = "";
      } else if (Array.isArray(m.content)) {
        const parts = normalizeContentParts(m.content, { flattenTextOnly: false });
        content = parts.length > 0 ? parts : "";
      } else if (typeof m.content === "string") {
        content = m.content;
      } else {
        content = JSON.stringify(m.content);
      }
      out.push({ role: "user", content });
      continue;
    }

    if (role === "assistant") {
      let rawToolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : null;
      if (!rawToolCalls && m.function_call && typeof m.function_call === "object") {
        const fc = m.function_call;
        rawToolCalls = [
          {
            id: null,
            type: "function",
            function: {
              name: String(fc.name || ""),
              arguments: typeof fc.arguments === "string" ? fc.arguments : JSON.stringify(fc.arguments || {}),
            },
          },
        ];
      }

      const fixedToolCalls: any[] = [];
      if (Array.isArray(rawToolCalls)) {
        for (const tc of rawToolCalls) {
          if (!tc || typeof tc !== "object") continue;
          const rawFn = tc.function && typeof tc.function === "object" ? tc.function : {};
          const fnName = String(rawFn.name || "").trim();
          if (!fnName) continue;
          let fnArgs;
          if (typeof rawFn.arguments !== "string") {
            fnArgs = JSON.stringify(rawFn.arguments || {});
          } else if (rawFn.arguments.trim() === "") {
            fnArgs = "{}";
          } else {
            fnArgs = rawFn.arguments;
          }
          fixedToolCalls.push({
            id: normalizeToolCallId(tc.id, idMap),
            type: "function",
            function: {
              name: fnName,
              arguments: fnArgs,
            },
          });
        }
      }

      let content;
      if (m.content === undefined || m.content === null) {
        content = "";
      } else if (Array.isArray(m.content)) {
        const normalized = normalizeContentParts(m.content, { flattenTextOnly: true });
        content = Array.isArray(normalized) && normalized.length === 0 ? "" : normalized;
      } else if (typeof m.content === "string") {
        content = m.content;
      } else {
        content = JSON.stringify(m.content);
      }

      const cleanMsg: any = { role: "assistant", content };
      if (fixedToolCalls.length > 0) {
        cleanMsg.tool_calls = fixedToolCalls;
      } else if (m.prefix === true) {
        cleanMsg.prefix = true;
      }
      out.push(cleanMsg);
      continue;
    }

    // role === "tool"
    let content;
    if (m.content == null) {
      content = "";
    } else if (Array.isArray(m.content)) {
      const normalized = normalizeContentParts(m.content, { flattenTextOnly: true });
      content = typeof normalized === "string" ? normalized : JSON.stringify(normalized);
    } else if (typeof m.content === "string") {
      content = m.content;
    } else {
      content = JSON.stringify(m.content);
    }

    const cleanTool: any = {
      role: "tool",
      tool_call_id: normalizeToolCallId(m.tool_call_id, idMap),
      content,
    };
    if (typeof m.name === "string" && m.name.trim()) {
      cleanTool.name = m.name.trim();
    }
    out.push(cleanTool);
  }

  return repairMessageOrdering(out);
}

function normalizeToolDefinition(tool: any): any {
  if (!tool || typeof tool !== "object") return null;
  if (tool.function && typeof tool.function === "object") {
    const fn = tool.function;
    const name = String(fn.name || "").trim();
    if (!name) return null;
    const cleanFn: any = { name };
    if (typeof fn.description === "string") cleanFn.description = fn.description;
    if (fn.parameters && typeof fn.parameters === "object") cleanFn.parameters = fn.parameters;
    if (typeof fn.strict === "boolean") cleanFn.strict = fn.strict;
    return { type: "function", function: cleanFn };
  }
  // Anthropic-style bare tool `{ name, description, input_schema }`
  if (typeof tool.name === "string" && tool.name.trim()) {
    const cleanFn: any = { name: tool.name.trim() };
    if (typeof tool.description === "string") cleanFn.description = tool.description;
    if (tool.input_schema && typeof tool.input_schema === "object") {
      cleanFn.parameters = tool.input_schema;
    } else if (tool.parameters && typeof tool.parameters === "object") {
      cleanFn.parameters = tool.parameters;
    }
    return { type: "function", function: cleanFn };
  }
  return null;
}

/**
 * Build the upstream JSON payload for Mistral Vibe (`vibe_budget`).
 */
export function buildUpstreamPayload(body: any, resolvedModel: string, stream: boolean, credentials: any = null): any {
  const src = body && typeof body === "object" ? body : {};
  const normalizedMessages = normalizeMessages(src.messages);
  const affinityUuid = computeRequestAffinity(normalizedMessages, credentials);
  const hasAssistantHistory = normalizedMessages.some((m: any) => m.role === "assistant");
  const payload: any = {
    model: resolvedModel,
    messages: normalizedMessages,
    metadata: {
      ...VIBE_METADATA,
      session_id: affinityUuid,
      call_type: hasAssistantHistory ? "secondary_call" : "main_call",
    },
  };

  for (const key of PASSTHROUGH_FIELDS) {
    if (src[key] !== undefined && src[key] !== null) {
      payload[key] = src[key];
    }
  }

  if (typeof stream === "boolean") {
    payload.stream = stream;
  }

  if (payload.max_tokens === undefined && src.max_completion_tokens != null) {
    payload.max_tokens = src.max_completion_tokens;
  }
  if (payload.random_seed === undefined && src.seed != null) {
    payload.random_seed = src.seed;
  }

  // Clamp/validate numeric sampling & limit fields against Mistral schema bounds.
  if (payload.temperature !== undefined) {
    const t = Number(payload.temperature);
    if (Number.isFinite(t)) payload.temperature = Math.max(0, Math.min(1.5, t));
    else delete payload.temperature;
  }
  if (payload.top_p !== undefined) {
    const p = Number(payload.top_p);
    if (Number.isFinite(p) && p > 0) payload.top_p = Math.min(1, p);
    else delete payload.top_p;
  }
  if (payload.max_tokens !== undefined) {
    const mt = Math.floor(Number(payload.max_tokens));
    if (Number.isFinite(mt) && mt > 0) {
      const cap = MODEL_MAX_OUTPUT_CAPS[resolvedModel];
      payload.max_tokens = cap ? Math.min(mt, cap) : mt;
    } else {
      delete payload.max_tokens;
    }
  }
  if (payload.n !== undefined) {
    const nVal = Math.floor(Number(payload.n));
    if (Number.isFinite(nVal) && nVal >= 1) payload.n = nVal;
    else delete payload.n;
  }
  for (const pen of ["presence_penalty", "frequency_penalty"]) {
    if (payload[pen] !== undefined) {
      const v = Number(payload[pen]);
      if (Number.isFinite(v)) payload[pen] = Math.max(-2, Math.min(2, v));
      else delete payload[pen];
    }
  }

  if (payload.tools === undefined && Array.isArray(src.functions)) {
    const tools = src.functions
      .filter((fn: any) => fn && typeof fn === "object" && fn.name)
      .map((fn: any) => normalizeToolDefinition({ type: "function", function: fn }))
      .filter(Boolean);
    if (tools.length > 0) {
      payload.tools = tools;
      if (payload.tool_choice === undefined && src.function_call !== undefined) {
        const fc = src.function_call;
        if (fc && typeof fc === "object" && fc.name) {
          payload.tool_choice = { type: "function", function: { name: fc.name } };
        } else if (fc === "auto" || fc === "none") {
          payload.tool_choice = fc;
        }
      }
    }
  }

  if (payload.reasoning_effort === undefined && src.thinking && typeof src.thinking === "object") {
    if (src.thinking.type === "disabled") payload.reasoning_effort = "none";
    else if (src.thinking.type === "enabled" || src.thinking.type === "adaptive") payload.reasoning_effort = "high";
  }

  if (payload.reasoning_effort === "off") {
    payload.reasoning_effort = "none";
  }

  // Verified live: non-reasoning models (codestral-latest, mistral-code-latest, etc.)
  // reject `reasoning_effort` with HTTP 400 code 3051. Strip it cleanly.
  if (NO_REASONING_EFFORT_RE.test(resolvedModel)) {
    delete payload.reasoning_effort;
  } else if (resolvedModel === "zai-glm-5-3-flash-vibe-free") {
    // Verified live: zai-glm-5-3-flash-vibe-free strictly accepts ['low', 'high', 'max']
    // and throws HTTP 400 on 'none', 'minimal', 'medium', or 'xhigh'.
    // When reasoning_effort is omitted, Mistral's backend defaults to unbounded thinking
    // that can exhaust the entire 32k completion cap inside reasoning_content with zero
    // visible output/tool calls; default omitted effort to 'low' so requests respond fast
    // while still honoring explicit 'low'/'high'/'max' from clients.
    if (payload.reasoning_effort === undefined) {
      payload.reasoning_effort = "low";
    } else {
      const eff = String(payload.reasoning_effort).toLowerCase();
      if (eff === "none" || eff === "off" || eff === "minimal") payload.reasoning_effort = "low";
      else if (eff === "medium") payload.reasoning_effort = "high";
      else if (eff === "xhigh") payload.reasoning_effort = "max";
    }
  }

  if (!payload.stream) {
    delete payload.stream_options;
  }

  if (Array.isArray(payload.tools)) {
    payload.tools = payload.tools.map(normalizeToolDefinition).filter(Boolean);
    if (payload.tools.length === 0) {
      delete payload.tools;
    }
  }
  if (!payload.tools) {
    delete payload.tool_choice;
    delete payload.parallel_tool_calls;
  } else if (payload.tool_choice !== undefined) {
    if (payload.tool_choice === "any") {
      payload.tool_choice = "required";
    } else if (payload.tool_choice && typeof payload.tool_choice === "object") {
      if (payload.tool_choice.type === "any") payload.tool_choice = "required";
      else if (payload.tool_choice.type === "auto") payload.tool_choice = "auto";
      else if (payload.tool_choice.type === "none") payload.tool_choice = "none";
      else if (payload.tool_choice.type === "tool" && payload.tool_choice.name) {
        payload.tool_choice = { type: "function", function: { name: payload.tool_choice.name } };
      }
    }
  }

  return payload;
}

/**
 * Split Mistral structured `content` list into plain `{ text, reasoning }` strings.
 */
export function splitThinkingContent(content: any): { text: any; reasoning: string } {
  if (!Array.isArray(content)) {
    return { text: content, reasoning: "" };
  }
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "thinking") {
      const inner = part.thinking;
      if (Array.isArray(inner)) {
        for (const sub of inner) {
          if (sub && typeof sub === "object" && sub.text) {
            reasoningParts.push(String(sub.text));
          }
        }
      } else if (typeof inner === "string") {
        reasoningParts.push(inner);
      } else if (part.text) {
        reasoningParts.push(String(part.text));
      }
    } else if (part.type === "text" && part.text != null) {
      textParts.push(String(part.text));
    }
  }
  return {
    text: textParts.join(""),
    reasoning: reasoningParts.join(""),
  };
}

/**
 * Normalize a non-streaming Mistral completion JSON into strict OpenAI ChatCompletion shape.
 */
export function normalizeCompletionResponse(data: any, requestedModel: string | null = null): any {
  if (!data || typeof data !== "object") return data;
  const out: any = { ...data };
  if (!out.object) out.object = "chat.completion";
  if (!out.created) out.created = Math.floor(Date.now() / 1000);
  if (out.model && UPSTREAM_TO_PUBLIC_MODEL[out.model]) {
    out.model = UPSTREAM_TO_PUBLIC_MODEL[out.model];
  } else if (requestedModel && !out.model) {
    out.model = UPSTREAM_TO_PUBLIC_MODEL[requestedModel] || requestedModel;
  }

  const choices: any[] = [];
  for (const ch of Array.isArray(out.choices) ? out.choices : []) {
    if (!ch || typeof ch !== "object") continue;
    const ch2: any = { ...ch };
    if (ch2.message && typeof ch2.message === "object") {
      const msg2: any = { ...ch2.message };
      if (Array.isArray(msg2.content)) {
        const { text, reasoning } = splitThinkingContent(msg2.content);
        msg2.content = text || !msg2.tool_calls ? text : null;
        if (reasoning) msg2.reasoning_content = reasoning;
      }
      if (Array.isArray(msg2.tool_calls)) {
        const cleanedCalls = msg2.tool_calls
          .filter((tc: any) => tc && typeof tc === "object")
          .map((tc: any) => {
            const fn = { ...(tc.function || {}) };
            if (typeof fn.arguments !== "string") {
              fn.arguments = JSON.stringify(fn.arguments || {});
            } else if (fn.arguments.trim() === "") {
              fn.arguments = "{}";
            }
            return {
              ...tc,
              type: tc.type || "function",
              function: fn,
            };
          });
        if (cleanedCalls.length > 0) {
          msg2.tool_calls = cleanedCalls;
          if (ch2.finish_reason !== "tool_calls") ch2.finish_reason = "tool_calls";
        } else {
          delete msg2.tool_calls;
        }
      }
      ch2.message = msg2;
    }
    choices.push(ch2);
  }
  out.choices = choices;
  return out;
}

/**
 * Normalize one SSE chunk from Mistral into strict OpenAI ChatCompletionChunk shape.
 */
export function normalizeStreamChunk(data: any): any {
  if (!data || typeof data !== "object") return data;
  const out: any = { ...data };
  if (!out.object) out.object = "chat.completion.chunk";
  if (out.model && UPSTREAM_TO_PUBLIC_MODEL[out.model]) {
    out.model = UPSTREAM_TO_PUBLIC_MODEL[out.model];
  }

  const choices: any[] = [];
  for (const ch of Array.isArray(out.choices) ? out.choices : []) {
    if (!ch || typeof ch !== "object") continue;
    const ch2: any = { ...ch };
    delete ch2.response_error;
    if (ch2.logprobs === null) delete ch2.logprobs;
    if (ch2.delta && typeof ch2.delta === "object") {
      const d2: any = { ...ch2.delta };
      delete d2.index;
      if (Array.isArray(d2.content)) {
        const { text, reasoning } = splitThinkingContent(d2.content);
        if (text) d2.content = text;
        else delete d2.content;
        if (reasoning) d2.reasoning_content = reasoning;
      }
      if (Array.isArray(d2.tool_calls)) {
        d2.tool_calls = d2.tool_calls
          .filter((tc: any) => tc && typeof tc === "object")
          .map((tc: any, i: number) => {
            const fn = tc.function && typeof tc.function === "object" ? { ...tc.function } : null;
            const hasNonEmptyName = typeof fn?.name === "string" && fn.name.trim().length > 0;
            const isOpening = Boolean(tc.id) || hasNonEmptyName;
            // Upstream zai-glm-5-3-flash-vibe-free sends `function.name: ""` on every
            // argument delta chunk; drop empty names & redundant type on continuations so
            // OpenAI-compatible SDKs stream tool arguments cleanly without overwriting toolName.
            if (fn && fn.name === "") {
              delete fn.name;
            }
            const nextTc: any = {
              ...tc,
              index: tc.index !== undefined ? tc.index : i,
              ...(fn ? { function: fn } : {}),
            };
            if (isOpening) {
              nextTc.type = tc.type || "function";
            } else {
              delete nextTc.type;
              if (!tc.id) delete nextTc.id;
            }
            return nextTc;
          });
      }
      if (d2.content === "" && !d2.role) {
        delete d2.content;
      }
      ch2.delta = d2;
    }
    choices.push(ch2);
  }
  out.choices = choices;
  return out;
}

function normalizeSseBlock(rawBlock: string): string | null {
  const dataLines = rawBlock
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart());
  if (dataLines.length === 0) return null;
  const joined = dataLines.join("\n").trim();
  if (!joined) return null;
  if (joined === "[DONE]") return "data: [DONE]\n\n";
  try {
    const parsed = JSON.parse(joined);
    const norm = normalizeStreamChunk(parsed);
    const ch0 = norm?.choices?.[0];
    if (
      norm?.choices?.length === 1 &&
      ch0?.delta &&
      Object.keys(ch0.delta).length === 0 &&
      !ch0.finish_reason &&
      !norm.usage
    ) {
      return null;
    }
    return `data: ${JSON.stringify(norm)}\n\n`;
  } catch {
    return `data: ${joined}\n\n`;
  }
}

/**
 * Incremental UTF-8 SSE transform stream that splits Mistral thinking blocks
 * and normalizes tool_calls in every chunk without breaking split multi-byte chars.
 */
export function createMistralVibeSSETransform(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const encoder = new TextEncoder();
  let buffer = "";
  let sawEmptyAssistantRole = false;

  const filterAndEmit = (rawBlock: string): string | null => {
    const emitted = normalizeSseBlock(rawBlock);
    if (!emitted || emitted === "data: [DONE]\n\n") return emitted;
    try {
      const parsed = JSON.parse(emitted.slice(5).trim());
      const ch0 = parsed?.choices?.[0];
      const d = ch0?.delta;
      const isEmptyRoleOnly =
        parsed?.choices?.length === 1 &&
        d?.role === "assistant" &&
        !ch0.finish_reason &&
        !parsed.usage &&
        !d.tool_calls &&
        !d.reasoning_content &&
        (d.content === undefined || d.content === "");
      if (isEmptyRoleOnly) {
        if (sawEmptyAssistantRole) return null;
        sawEmptyAssistantRole = true;
      }
    } catch { /* pass through */ }
    return emitted;
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
      let sepIdx;
      while ((sepIdx = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        const emitted = filterAndEmit(block);
        if (emitted) controller.enqueue(encoder.encode(emitted));
      }
    },
    flush(controller) {
      buffer += decoder.decode().replace(/\r\n/g, "\n");
      if (buffer.trim()) {
        const emitted = filterAndEmit(buffer);
        if (emitted) controller.enqueue(encoder.encode(emitted));
      }
    },
  });
}

function makeOpenAIErrorResponse(status: number, message: string, type: string = "invalid_request_error", code: string | null = null): Response {
  const err: any = { message, type };
  if (code) err.code = code;
  return new Response(JSON.stringify({ error: err }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function cloneHeadersWithoutLength(headers: Headers): Headers {
  const next = new Headers(headers);
  next.delete("content-length");
  next.delete("content-encoding");
  return next;
}

export class MistralVibeExecutor extends DefaultExecutor {
  constructor() {
    super("mistralvibe");
  }

  /**
   * Local pre-flight guard (9Router `beforeUpstreamFetch` equivalent):
   * reject upgrade-only models and invalid reasoning_effort values before
   * any upstream call. Called at the top of `execute()`.
   */
  beforeUpstreamFetch(_transformedBody: unknown, { model, body }: { model: string; body: any }): Response | null {
    const resolved = resolveMistralVibeModel(model);
    if (resolved.upgradeOnly) {
      return makeOpenAIErrorResponse(
        400,
        `model '${model}' requires a higher Mistral subscription tier and is not available on mistralvibe`,
        "invalid_request_error",
        "model_not_available"
      );
    }

    const effort = body?.reasoning_effort;
    if (effort !== undefined && effort !== null && effort !== "" && !REASONING_EFFORTS.has(effort)) {
      return makeOpenAIErrorResponse(
        400,
        `reasoning_effort must be one of ${JSON.stringify([...REASONING_EFFORTS])}`,
        "invalid_request_error",
        "invalid_reasoning_effort"
      );
    }
    return null;
  }

  override transformRequest(model: string, body: unknown, stream: boolean, credentials: ProviderCredentials): unknown {
    const { model: resolvedModel } = resolveMistralVibeModel(model);
    return buildUpstreamPayload(body, resolvedModel, stream, credentials);
  }

  override buildHeaders(
    credentials: ProviderCredentials,
    stream = true,
    clientHeaders?: Record<string, string> | null,
    model?: string | null,
    _health?: unknown,
    body?: unknown
  ): Record<string, string> {
    const headers = super.buildHeaders(credentials, stream, clientHeaders, model, _health, body);
    headers["User-Agent"] = VIBE_USER_AGENT;
    const sessionId = (body as any)?.metadata?.session_id || computeRequestAffinity((body as any)?.messages, credentials);
    headers["x-affinity"] = sessionId;
    headers["Accept"] = stream ? "text/event-stream" : "application/json";
    return headers;
  }

  override async execute(input: ExecuteInput): Promise<ExecutorExecuteResult> {
    const local = this.beforeUpstreamFetch({}, { model: input.model, body: input.body as any });
    if (local) return local;

    const result = await super.execute(input);
    const res: Response | undefined = result instanceof Response ? result : result?.response;
    if (!res) {
      return result;
    }
    if (!res.ok) {
      if (res.status === 402) {
        recordMistralVibeChatUsage({
          connectionId: (input.credentials as any)?.connectionId || (input.credentials as any)?._connection?.id || null,
          model: input.model,
          exhausted: true,
          credentials: input.credentials,
        });
      }
      return result;
    }

    const withResponse = (next: Response): ExecutorExecuteResult => {
      if (result instanceof Response) return next;
      return { ...result, response: next };
    };

    const ct = (res.headers?.get?.("content-type") || "").toLowerCase();
    if (ct.includes("text/event-stream") && res.body) {
      const normalizedStream = res.body.pipeThrough(createMistralVibeSSETransform());
      return withResponse(
        new Response(normalizedStream, {
          status: res.status,
          statusText: res.statusText,
          headers: cloneHeadersWithoutLength(res.headers),
        })
      );
    }

    if (ct.includes("application/json")) {
      const rawText = await res.text();
      try {
        const parsed = JSON.parse(rawText);
        const normalized = normalizeCompletionResponse(parsed, (result as any)?.transformedBody?.model || input.model);
        if (parsed?.usage) {
          recordMistralVibeChatUsage({
            connectionId: (input.credentials as any)?.connectionId || (input.credentials as any)?._connection?.id || null,
            model: parsed.model || input.model,
            tokens: parsed.usage,
            credentials: input.credentials,
          });
        }
        const headers = cloneHeadersWithoutLength(res.headers);
        headers.set("content-type", "application/json");
        return withResponse(
          new Response(JSON.stringify(normalized), {
            status: res.status,
            statusText: res.statusText,
            headers,
          })
        );
      } catch {
        return result;
      }
    }

    return result;
  }
}

export default MistralVibeExecutor;
