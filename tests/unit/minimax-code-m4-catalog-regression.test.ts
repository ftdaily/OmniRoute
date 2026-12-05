/**
 * Regression test — MiniMax Code M4 disappears from /v1/models.
 *
 * Two defects, one visible symptom:
 *
 * 1. `providerUsesAuthoritativeLiveCatalog("minimax-code")` defaulted to `true`
 *    (no `liveCatalogAuthoritative` in the registry entry), so the Beta DB's
 *    `syncedAvailableModels` for minimax-code — which lists only M3/M3.1 — became
 *    an EXCLUSIVE listing (`catalog.ts:1308-1317`,
 *    `shouldSuppressStaticModelForExclusiveListing`). The static registry model
 *    `MiniMax-M4` was then suppressed and never emitted.
 *
 * 2. The legacy custom row that the operator added for M4 carries the id
 *    `mmcode/MiniMax-M4` — the alias plus the bare registry id. In the custom
 *    loop the stored id is only collapsed when the node has a `prefix`
 *    (`catalog.ts:2021-2027`), and minimax-code has no provider-node prefix, so
 *    the row kept its stacked id and the emitted row doubled the prefix:
 *    `mmcode/mmcode/MiniMax-M4`.
 *
 * Fix:
 *   - the registry entry declares `liveCatalogAuthoritative: false` for
 *     minimax-code, so its static catalog stays listed next to the partial
 *     synced catalog (the same opt-out the other partially-discovering
 *     providers use: command-code, glm, perplexity/agent, …);
 *   - the custom loop normalizes a MiniMax Code prefixed custom row whose bare
 *     id exactly matches a registry model id, so `mmcode/MiniMax-M4` emits as
 *     `mmcode/MiniMax-M4` — the same id the static row uses, and therefore one
 *     row instead of two.
 *
 * The normalization is deliberately narrow: it only rewrites an id whose
 * "MiniMax Code" prefix strips to a bare id that EXACTLY matches a registry
 * model of that provider. Every other custom row keeps its stored id, and all
 * visibility / exclusion / metadata checks keep running on the normalized id.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-mmcode-m4-"));
process.env.DATA_DIR = TEST_DATA_DIR;
// A cold catalog build costs ~7s on an idle box; the default 8s budget trips on a
// loaded CI runner and the build returns 500 instead of the rows under test
// (same pin as tests/unit/12627-catalog-inflight-timeout.test.ts).
process.env.CATALOG_BUILD_TIMEOUT_MS = "120000";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const v1ModelsCatalog = await import("../../src/app/api/v1/models/catalog.ts");
const providerRegistry = await import("../../open-sse/config/providerRegistry.ts");

const PROVIDER = "minimax-code";
const ALIAS = "mmcode";
const M4 = "MiniMax-M4";
// The legacy row as it exists in the Beta DB: the alias stacked on the bare id.
const LEGACY_PREFIXED_ID = `${ALIAS}/${M4}`;
// A custom row that is NOT a registry model: it must keep its stored id.
const CUSTOM_ONLY_ID = "mmcode/Some-Local-Model";

type CatalogRow = { id: string; owned_by?: string; custom?: boolean };

async function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  v1ModelsCatalog.__resetCatalogBuilderRunsForTest();
}

async function seedConnection() {
  // minimax-code is authType "none" (local CLI profile) — the catalog gates on an
  // eligible connection, so seed one the way the dashboard does.
  return providersDb.createProviderConnection({
    provider: PROVIDER,
    authType: "none",
    name: "minimax-code-mmcode-m4",
    apiKey: "",
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
  });
}

async function seedSyncedCatalog(connectionId: string) {
  // The Beta DB state: the synced catalog lists only M3 / M3.1 — no M4.
  await modelsDb.replaceSyncedAvailableModelsForConnection(PROVIDER, connectionId, [
    { id: "MiniMax-M3.1-Flash", source: "imported", supportedEndpoints: ["chat"] },
    { id: "MiniMax-M3", source: "imported", supportedEndpoints: ["chat"] },
  ]);
}

async function getRows(): Promise<CatalogRow[]> {
  v1ModelsCatalog.__resetCatalogBuilderRunsForTest();
  const response = await v1ModelsCatalog.getUnifiedModelsResponse(
    new Request("http://localhost/api/v1/models")
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { data: CatalogRow[] };
  return body.data;
}

function rowsWithId(rows: CatalogRow[], id: string): CatalogRow[] {
  return rows.filter((row) => row.id === id);
}

test.after(() => {
  try {
    core.resetDbInstance();
  } catch {
    /* never opened */
  }
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("minimax-code opts out of the authoritative live catalog", () => {
  const entry = providerRegistry.getRegistryEntry(PROVIDER);
  assert.ok(entry, "minimax-code must be a registered provider");
  assert.equal(
    providerRegistry.providerUsesAuthoritativeLiveCatalog(PROVIDER),
    false,
    "minimax-code must not let a partial synced catalog suppress its static models"
  );
});

test("the static M4 stays listed even though the synced catalog has only M3/M3.1", async () => {
  await resetStorage();
  const connection = await seedConnection();
  await seedSyncedCatalog((connection as { id: string }).id);

  const rows = await getRows();
  const m4 = rowsWithId(rows, `${ALIAS}/${M4}`);
  assert.equal(
    m4.length,
    1,
    `expected exactly one "${ALIAS}/${M4}" row, got ${m4.length}: ${JSON.stringify(
      rows.filter((row) => row.id.includes("MiniMax")).map((row) => row.id)
    )}`
  );
});

test("a legacy prefixed custom row for M4 emits once, not doubled", async () => {
  await resetStorage();
  const connection = await seedConnection();
  await seedSyncedCatalog((connection as { id: string }).id);
  await modelsDb.addCustomModel(PROVIDER, LEGACY_PREFIXED_ID, "MiniMax M4");

  const rows = await getRows();
  const doubled = rows.filter((row) => row.id.includes(`${ALIAS}/${ALIAS}`));
  assert.deepEqual(
    doubled.map((row) => row.id),
    [],
    "the stored prefix must not be stacked again"
  );
  const m4 = rowsWithId(rows, `${ALIAS}/${M4}`);
  assert.equal(
    m4.length,
    1,
    `expected exactly one "${ALIAS}/${M4}" row (static + custom overlay merge), got ${m4.length}`
  );
});

test("a custom row that is not a registry model keeps its stored id", async () => {
  await resetStorage();
  const connection = await seedConnection();
  await seedSyncedCatalog((connection as { id: string }).id);
  await modelsDb.addCustomModel(PROVIDER, CUSTOM_ONLY_ID, "Some Local Model");

  const rows = await getRows();
  const local = rows.filter((row) => row.id.endsWith("Some-Local-Model"));
  assert.equal(
    local.length,
    1,
    `expected one local row, got ${JSON.stringify(local.map((r) => r.id))}`
  );
  // The normalization is scoped to rows whose bare id is exactly a registry
  // model. This row is not one, so its stored id is left untouched — the
  // emission keeps the provider prefix it carried before the fix (unchanged
  // behaviour, not introduced here).
  assert.equal(
    local[0].id,
    `${ALIAS}/${CUSTOM_ONLY_ID}`,
    "a non-registry custom row must not be rewritten by the registry-match normalization"
  );
});
