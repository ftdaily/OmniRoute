/**
 * Characterization / snapshot test: migrationRunner.ts god-file decomposition.
 *
 * The static migration-compatibility data tables were extracted verbatim from
 * src/lib/db/migrationRunner.ts into the pure-data leaf
 * src/lib/db/migrationRunner/constants.ts (no imports, no DB, no behaviour).
 *
 * These tables drive the reconciliation / dedup / already-applied detection
 * paths in runMigrations(). The existing db-migration-runner.test.ts proves the
 * BEHAVIOUR is unchanged; this test PINS THE DATA so a bad move (a dropped row,
 * a transposed version, a corrupted sentinel) is caught immediately — the data
 * is the thing the move could silently break.
 *
 * Pure value assertions — no DB handle is opened.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  RENAMED_MIGRATION_COMPATIBILITY,
  LEGACY_VERSION_SLOT_MIGRATIONS,
  SUPERSEDED_DUPLICATE_MIGRATIONS,
  PHYSICAL_SCHEMA_SENTINELS,
  INITIAL_SCHEMA_SENTINELS,
  OPTIONAL_FTS5_MIGRATION_VERSIONS,
} from "../../src/lib/db/migrationRunner/constants.ts";

// ── small tables — full snapshot ─────────────────────────────────────────────

describe("migrationRunner/constants — exact small-table snapshots", () => {
  it("LEGACY_VERSION_SLOT_MIGRATIONS is the 20-entry list, in order", () => {
    assert.deepEqual(
      LEGACY_VERSION_SLOT_MIGRATIONS.map((m) => `${m.version}:${m.name}`),
      [
        "028:evals_tables",
        "029:webhooks_templates",
        "030:mcp_scopes_api_keys",
        "031:api_keys_expires",
        "032:detailed_logs_warnings",
        "033:provider_connections_block_extra_usage",
        "033:add_batch_id_to_call_logs",
        "046:remove_status_from_files",
        "051:remove_status_from_files",
        "123:quota_allocation_lending",
        "124:quota_allocation_lending_percent",
        "134:quota_allocation_lending",
        "135:quota_allocation_lending_percent",
        "140:ccr_blocks",
        "141:api_key_cache_default_mode",
        "142:connection_runtime_state",
        "176:provider_connection_synced_models_at",
        "177:xp_action_counts",
        "178:memory_fts_skip_access_updates",
        "197:model_capabilities_reasoning_efforts",
      ]
    );
  });

  it("SUPERSEDED_DUPLICATE_MIGRATIONS is the single 041→050 session_account_affinity entry", () => {
    assert.deepEqual(SUPERSEDED_DUPLICATE_MIGRATIONS, [
      {
        version: "041",
        name: "session_account_affinity",
        supersededByVersion: "050",
        supersededByName: "session_account_affinity",
      },
    ]);
  });

  it("INITIAL_SCHEMA_SENTINELS pins the three baseline tables", () => {
    assert.deepEqual(INITIAL_SCHEMA_SENTINELS, ["provider_connections", "combos", "call_logs"]);
  });

  it("OPTIONAL_FTS5_MIGRATION_VERSIONS includes dependent FTS migrations", () => {
    assert.ok(OPTIONAL_FTS5_MIGRATION_VERSIONS instanceof Set);
    assert.deepEqual([...OPTIONAL_FTS5_MIGRATION_VERSIONS].sort(), ["022", "023", "178", "203"]);
  });
});

// ── large tables — count + shape + spot-checks (corruption guard) ─────────────

describe("migrationRunner/constants — large-table integrity", () => {
  it("rehomes upstream v3.8.55 ledger rows without changing their names", () => {
    for (const [fromVersion, toVersion, name] of [
      ["226", "230", "request_cost_ledger_read_indexes"],
      ["227", "231", "quota_recovery_due_cover"],
      ["228", "232", "purge_orphaned_provider_catalogs"],
      ["229", "233", "api_key_five_hour_limit"],
      ["230", "234", "call_logs_cache_write_tiers"],
      ["231", "235", "daily_cached_input"],
      ["232", "236", "proxy_payload_traffic"],
      ["233", "237", "api_key_self_service_settings"],
      ["234", "238", "agent_sessions"],
      ["235", "239", "usage_history_agent_session_id"],
    ]) {
      assert.ok(
        RENAMED_MIGRATION_COMPATIBILITY.some(
          (entry) =>
            entry.fromVersion === fromVersion &&
            entry.fromName === name &&
            entry.toVersion === toVersion &&
            entry.toName === name
        ),
        `${fromVersion}_${name} must move to ${toVersion}_${name}`
      );
    }
  });

  it("RENAMED_MIGRATION_COMPATIBILITY has 143 well-formed entries", () => {
    assert.equal(RENAMED_MIGRATION_COMPATIBILITY.length, 143);
    assert.deepEqual(
      RENAMED_MIGRATION_COMPATIBILITY.filter(
        (entry) => entry.fromName === "agent_session_messages"
      ),
      ["237", "238", "199", "200", "210", "216", "231", "232"].map((fromVersion) => ({
        fromVersion,
        fromName: "agent_session_messages",
        toVersion: "20261115231913",
        toName: "agent_session_messages",
      }))
    );
    assert.deepEqual(
      RENAMED_MIGRATION_COMPATIBILITY.filter((entry) => entry.fromName === "launch_sessions"),
      ["240", "242"].map((fromVersion) => ({
        fromVersion,
        fromName: "launch_sessions",
        toVersion: "20261116102450",
        toName: "launch_sessions",
      }))
    );
    assert.deepEqual(
      RENAMED_MIGRATION_COMPATIBILITY.filter(
        (entry) => entry.fromName === "usage_history_calculated_cost"
      ),
      ["228", "231", "233", "236", "237"].map((fromVersion) => ({
        fromVersion,
        fromName: "usage_history_calculated_cost",
        toVersion: "20261113000002",
        toName: "usage_history_calculated_cost",
      }))
    );

    assert.deepEqual(
      RENAMED_MIGRATION_COMPATIBILITY.filter((entry) => entry.fromName === "agent_sessions"),
      ["234", "190", "197", "198", "208", "214", "229", "230"].map((fromVersion) => ({
        fromVersion,
        fromName: "agent_sessions",
        toVersion: "238",
        toName: "agent_sessions",
      }))
    );
    assert.deepEqual(
      RENAMED_MIGRATION_COMPATIBILITY.filter(
        (entry) => entry.fromName === "usage_history_agent_session_id"
      ),
      ["235", "191", "198", "199", "209", "215", "230", "231"].map((fromVersion) => ({
        fromVersion,
        fromName: "usage_history_agent_session_id",
        toVersion: "239",
        toName: "usage_history_agent_session_id",
      }))
    );
    assert.deepEqual(
      RENAMED_MIGRATION_COMPATIBILITY.filter((entry) => entry.fromName === "key_templates"),
      ["228", "230", "231", "232", "234", "236"].map((fromVersion) => ({
        fromVersion,
        fromName: "key_templates",
        toVersion: "20261113000001",
        toName: "key_templates",
      }))
    );
    assert.deepEqual(
      RENAMED_MIGRATION_COMPATIBILITY.filter((entry) => entry.fromName === "daily_cached_input"),
      [
        "231",
        "206",
        "213",
        "214",
        "215",
        "217",
        "218",
        "223",
        "224",
        "225",
        "226",
        "228",
        "229",
      ].map((fromVersion) => ({
        fromVersion,
        fromName: "daily_cached_input",
        toVersion: "235",
        toName: "daily_cached_input",
      }))
    );
    assert.deepEqual(
      RENAMED_MIGRATION_COMPATIBILITY.filter((entry) => entry.fromName === "proxy_payload_traffic"),
      [
        "232",
        "206",
        "207",
        "213",
        "214",
        "215",
        "217",
        "218",
        "223",
        "224",
        "225",
        "226",
        "228",
        "229",
      ].map((fromVersion) => ({
        fromVersion,
        fromName: "proxy_payload_traffic",
        toVersion: "236",
        toName: "proxy_payload_traffic",
      }))
    );
    for (const e of RENAMED_MIGRATION_COMPATIBILITY) {
      assert.equal(typeof e.fromVersion, "string");
      assert.equal(typeof e.fromName, "string");
      assert.equal(typeof e.toVersion, "string");
      assert.equal(typeof e.toName, "string");
    }
  });

  it("RENAMED_MIGRATION_COMPATIBILITY spot-checks the boundary renames", () => {
    // Merge 3854: 217/218 collision repair — fork portal pair 217/218→226/227,
    // upstream quota/mirror pair 217/218→228/229; fork 213→226 legacy alias kept.
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.slice(10, 15), [
      {
        fromVersion: "213",
        fromName: "user_portal_flags_prefs_combos",
        toVersion: "226",
        toName: "user_portal_flags_prefs_combos",
      },
      {
        fromVersion: "217",
        fromName: "user_portal_flags_prefs_combos",
        toVersion: "226",
        toName: "user_portal_flags_prefs_combos",
      },
      {
        fromVersion: "218",
        fromName: "retired_api_key_hashes",
        toVersion: "227",
        toName: "retired_api_key_hashes",
      },
      {
        fromVersion: "217",
        fromName: "quota_recovery_tickets",
        toVersion: "228",
        toName: "quota_recovery_tickets",
      },
      {
        fromVersion: "218",
        fromName: "proxy_subscription_mirror_urls",
        toVersion: "229",
        toName: "proxy_subscription_mirror_urls",
      },
    ]);
    // Merge 3853 added the fork 213 compat entry (fork 213 renumbered;
    // upstream took 213) — first entry is no longer 022. The canonical
    // 022 rename must still exist exactly once.
    assert.deepEqual(
      RENAMED_MIGRATION_COMPATIBILITY.find(
        (e) => e.fromVersion === "022" && e.fromName === "call_logs_summary_storage"
      ),
      {
        fromVersion: "022",
        fromName: "call_logs_summary_storage",
        toVersion: "025",
        toName: "call_logs_summary_storage",
      }
    );
    // both manifest_routing collisions (052→059 and 056→059) must survive
    const manifest = RENAMED_MIGRATION_COMPATIBILITY.filter((e) => e.toName === "manifest_routing");
    assert.deepEqual(manifest.map((e) => e.fromVersion).sort(), ["052", "056"]);
    const devin = RENAMED_MIGRATION_COMPATIBILITY.filter(
      (e) => e.toName === "windsurf_to_devin_desktop"
    );
    assert.deepEqual(
      devin.map((e) => e.fromVersion),
      [
        "123",
        "124",
        "125",
        "126",
        "127",
        "128",
        "131",
        "133",
        "135",
        "136",
        "139",
        "140",
        "143",
        "144",
      ]
    );
    assert.deepEqual(
      RENAMED_MIGRATION_COMPATIBILITY.find(
        (e) => e.fromVersion === "074" && e.fromName === "inspector_custom_hosts"
      ),
      {
        fromVersion: "074",
        fromName: "inspector_custom_hosts",
        toVersion: "081",
        toName: "inspector_custom_hosts",
      }
    );
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-35), {
      fromVersion: "134",
      fromName: "ccr_blocks",
      toVersion: "139",
      toName: "ccr_blocks",
    });
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-34), {
      fromVersion: "139",
      fromName: "job_registry",
      toVersion: "146",
      toName: "job_registry",
    });
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-33), {
      fromVersion: "143",
      fromName: "radar_local_model_state",
      toVersion: "153",
      toName: "radar_local_model_state",
    });
    // npm 3.8.50 shipped model_capabilities as 163; it now lives at 169
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-32), {
      fromVersion: "163",
      fromName: "model_capabilities",
      toVersion: "169",
      toName: "model_capabilities",
    });
    // #12036: renamed migrations 056/073/077/101 appended as compatibility renames
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-31), {
      fromVersion: "056",
      fromName: "provider_default",
      toVersion: "056",
      toName: "mcp_accessibility_compression",
    });
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-30), {
      fromVersion: "073",
      fromName: "discovery_results",
      toVersion: "073",
      toName: "per_model_token_limits",
    });
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-29), {
      fromVersion: "077",
      fromName: "plugin_metrics",
      toVersion: "077",
      toName: "api_key_stream_default_mode",
    });
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-28), {
      fromVersion: "101",
      fromName: "proxy_pool_rotation",
      toVersion: "101",
      toName: "api_key_usage_limits",
    });
    // Merge 3854: fork 213 resolves to canonical 226 (portal pair 217/218→226
    // /227) — Tencent compat entry so old 213-named state converges.
    assert.deepEqual(
      RENAMED_MIGRATION_COMPATIBILITY.find(
        (e) => e.fromVersion === "213" && e.fromName === "user_portal_flags_prefs_combos"
      ),
      {
        fromVersion: "213",
        fromName: "user_portal_flags_prefs_combos",
        toVersion: "226",
        toName: "user_portal_flags_prefs_combos",
      }
    );
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-27), {
      fromVersion: "194",
      fromName: "api_key_self_service_settings",
      toVersion: "237",
      toName: "api_key_self_service_settings",
    });
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-26), {
      fromVersion: "197",
      fromName: "api_key_self_service_settings",
      toVersion: "237",
      toName: "api_key_self_service_settings",
    });
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-25), {
      fromVersion: "207",
      fromName: "api_key_self_service_settings",
      toVersion: "237",
      toName: "api_key_self_service_settings",
    });
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-24), {
      fromVersion: "206",
      fromName: "recreate_turn_nodes_content_hash_index",
      toVersion: "211",
      toName: "recreate_turn_nodes_content_hash_index",
    });
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-23), {
      fromVersion: "213",
      fromName: "api_key_self_service_settings",
      toVersion: "237",
      toName: "api_key_self_service_settings",
    });
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-22), {
      fromVersion: "228",
      fromName: "api_key_self_service_settings",
      toVersion: "237",
      toName: "api_key_self_service_settings",
    });
    assert.deepEqual(RENAMED_MIGRATION_COMPATIBILITY.at(-21), {
      fromVersion: "229",
      fromName: "api_key_self_service_settings",
      toVersion: "237",
      toName: "api_key_self_service_settings",
    });
  });

  it("name-locks every published Team draft slot to canonical migration 215", () => {
    assert.deepEqual(
      RENAMED_MIGRATION_COMPATIBILITY.filter((entry) => entry.toName === "team_cost_centers"),
      ["153", "154", "155", "161", "163", "164"].map((fromVersion) => ({
        fromVersion,
        fromName: "team_cost_centers",
        toVersion: "215",
        toName: "team_cost_centers",
      }))
    );
  });

  it("rehomes upstream pending-detail index rows to the fork timestamp (#19573)", () => {
    assert.deepEqual(
      RENAMED_MIGRATION_COMPATIBILITY.filter(
        (entry) => entry.fromName === "call_logs_pending_detail_index"
      ),
      ["236", "237", "239"].map((fromVersion) => ({
        fromVersion,
        fromName: "call_logs_pending_detail_index",
        toVersion: "20261113000004",
        toName: "call_logs_pending_detail_index",
      }))
    );
  });

  it("PHYSICAL_SCHEMA_SENTINELS has 15 well-formed entries incl. the newest 064", () => {
    assert.equal(PHYSICAL_SCHEMA_SENTINELS.length, 15);
    for (const e of PHYSICAL_SCHEMA_SENTINELS) {
      assert.equal(typeof e.version, "string");
      assert.equal(typeof e.tableName, "string");
      assert.equal(typeof e.description, "string");
    }
    const byVersion = Object.fromEntries(
      PHYSICAL_SCHEMA_SENTINELS.map((e) => [e.version, e.tableName])
    );
    assert.equal(byVersion["064"], "session_model_history");
    assert.equal(byVersion["002"], "mcp_tool_audit");
    assert.equal(byVersion["028"], "batches");
  });
});
