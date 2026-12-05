import type { RegistryEntry } from "../../shared.ts";

/**
 * Models exposed by the MiniMax Code product. The ids are the runtime's own
 * model ids: the run requests them as `minimax/<model id>`.
 *
 * The list is append-only: `MINIMAX_CODE_MODELS[0]` is the executor's default
 * model, so a new model is appended, never inserted at the front.
 */
export const MINIMAX_CODE_MODELS = [
  {
    id: "MiniMax-M3.1-Flash",
    name: "MiniMax M3.1 Flash",
    contextLength: 1048576,
    supportsVision: true,
  },
  { id: "MiniMax-M3", name: "MiniMax M3", contextLength: 512000, supportsVision: true },
  {
    id: "MiniMax-M4",
    name: "MiniMax M4",
    contextLength: 1000000,
    supportsVision: true,
  },
];

/**
 * MiniMax Code backend. A run goes to the managed MiniMax subscription
 * gateway, which speaks the native tool protocol.
 *
 * Authentication stays in the user's local MiniMax Code profile: the provider
 * reads that profile to authenticate a run and writes a rotated credential
 * back to it, and OmniRoute stores no credential of its own.
 */
export const minimaxCodeProvider: RegistryEntry = {
  id: "minimax-code",
  alias: "mmcode",
  format: "openai",
  executor: "minimax-code",
  baseUrl: "minimax-code://gateway",
  authType: "none",
  authHeader: "none",
  // The MiniMax Code gateway's discovery lists only the models the local profile
  // currently advertises (M3 / M3.1). It is not exhaustive: the static catalog
  // also carries MiniMax-M4. Without this opt-out the synced list is treated as
  // an EXCLUSIVE listing and M4 is suppressed from /v1/models.
  liveCatalogAuthoritative: false,
  models: MINIMAX_CODE_MODELS,
};
