import type { RegistryEntry } from "../../shared.ts";

/**
 * Mistral Vibe (`mistralvibe`) — ported from the 9Router `mistralvibe`
 * provider (seller zip, executor `open-sse/executors/mistralvibe.js`).
 *
 * This is a distinct lane from the plain `mistral` provider: requests are
 * shaped exactly like the official Mistral Vibe CLI client (Vibe metadata,
 * Vibe User-Agent, `x-affinity` session routing) against the same
 * `api.mistral.ai/v1/chat/completions` endpoint, and the public
 * `zai-glm-5-3-flash-vibe` id is mapped to the upstream
 * `zai-glm-5-3-flash-vibe-free` id by the executor. Entitlement is still
 * enforced server-side per key — the free upstream id returns
 * 403 `tier_not_allowed` (code 1910) on keys whose subscription tier does
 * not include Vibe, regardless of client formatting.
 */
export const mistralvibeProvider: RegistryEntry = {
  id: "mistralvibe",
  alias: "mistralvibe",
  format: "openai",
  executor: "mistralvibe",
  baseUrl: "https://api.mistral.ai/v1/chat/completions",
  // API-key validation probes the models endpoint, not the chat path.
  testKeyModelsUrl: "https://api.mistral.ai/v1/models",
  authType: "apikey",
  authHeader: "bearer",
  headers: {
    "User-Agent": "mistral-client-python/Mistral-Vibe/3.2.1",
  },
  passthroughModels: true,
  toolNameMaxLength: 64,
  defaultContextLength: 262144,
  models: [
    {
      id: "mistral-vibe-cli-latest",
      name: "Mistral Vibe CLI Latest",
      contextLength: 262144,
      supportsVision: true,
      toolCalling: true,
      supportsReasoning: true,
    },
    {
      id: "zai-glm-5-3-flash-vibe",
      name: "GLM-5.3 Flash",
      contextLength: 262144,
      supportsVision: true,
      toolCalling: true,
      supportsReasoning: true,
    },
    {
      id: "mistral-medium-latest",
      name: "Mistral Medium Latest",
      contextLength: 262144,
      supportsVision: true,
      toolCalling: true,
      supportsReasoning: true,
    },
    {
      id: "magistral-medium-latest",
      name: "Magistral Medium Latest",
      contextLength: 131072,
      supportsVision: true,
      toolCalling: true,
      supportsReasoning: true,
    },
    {
      id: "mistral-code-latest",
      name: "Mistral Code Latest",
      contextLength: 262144,
      toolCalling: true,
    },
    {
      id: "codestral-latest",
      name: "Codestral Latest",
      contextLength: 262144,
      toolCalling: true,
    },
    {
      id: "mistral-vibe-cli-fast",
      name: "Mistral Vibe CLI Fast",
      contextLength: 262144,
      supportsVision: true,
      toolCalling: true,
      supportsReasoning: true,
    },
  ],
};

export default mistralvibeProvider;
