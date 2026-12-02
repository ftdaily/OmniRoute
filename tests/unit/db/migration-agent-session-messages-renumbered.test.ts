// Earlier #14864 builds shipped agent_session_messages as 199, 200, 210, 216, 231, 232, 237 and
// 238 — slots upstream assigns to its own migrations. A database that ran one of those builds must
// move its row to the timestamped file (20261115231913), keep its captured turns, and still receive the
// upstream migration of that slot (the runner treats a version as applied by number).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const SESSION_MESSAGES_VERSION = "20261115231913";

const scratchDir = process.env.DATA_DIR || path.resolve("_artifacts/tests");
fs.mkdirSync(scratchDir, { recursive: true });
const TEST_DATA_DIR = fs.mkdtempSync(path.join(scratchDir, "omniroute-session-messages-renumber-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../../src/lib/db/core.ts");
const { runMigrations } = await import("../../../src/lib/db/migrationRunner.ts");

type Db = ReturnType<typeof core.getDbInstance>;

function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(resetStorage);
test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function hasObject(db: Db, type: "table" | "index" | "trigger", name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?").get(type, name)
  );
}

function hasColumn(db: Db, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
    (row) => row.name === column
  );
}

const HISTORICAL_BUILDS = [
  {
    version: "199",
    upstream: "proxy_operator_egress",
    undo: "DROP TABLE proxy_operator_egress;",
    restored: (db: Db) => hasObject(db, "table", "proxy_operator_egress"),
  },
  {
    version: "200",
    upstream: "provider_health_matrix_covering_index",
    undo: "DROP INDEX idx_cl_health_matrix_cover;",
    restored: (db: Db) => hasObject(db, "index", "idx_cl_health_matrix_cover"),
  },
  {
    version: "210",
    upstream: "call_logs_detail_pending",
    // 20261113000004_call_logs_pending_detail_index indexes this column; drop the index first.
    undo: `
      DROP INDEX IF EXISTS idx_cl_detail_pending;
      ALTER TABLE call_logs DROP COLUMN detail_pending_until;
    `,
    restored: (db: Db) => hasColumn(db, "call_logs", "detail_pending_until"),
  },
  {
    version: "216",
    upstream: "team_cost_shapes",
    undo: `
      ALTER TABLE daily_team_usage_summary DROP COLUMN token_shapes_json;
      ALTER TABLE daily_team_usage_summary DROP COLUMN successful_token_shapes_json;
    `,
    restored: (db: Db) =>
      hasColumn(db, "daily_team_usage_summary", "token_shapes_json") &&
      hasColumn(db, "daily_team_usage_summary", "successful_token_shapes_json"),
  },
  {
    version: "231",
    upstream: "quota_recovery_due_cover",
    undo: "DROP INDEX IF EXISTS idx_quota_recovery_due;",
    restored: (db: Db) => hasObject(db, "index", "idx_quota_recovery_due"),
  },
  {
    version: "232",
    upstream: "purge_orphaned_provider_catalogs",
    // Catalog cleanup has no schema object; the exact ledger row proves it ran.
    undo: "",
    restored: (db: Db) =>
      Boolean(
        db
          .prepare(
            "SELECT 1 FROM _omniroute_migrations WHERE version = '232' AND name = 'purge_orphaned_provider_catalogs'"
          )
          .get()
      ),
  },
  {
    version: "237",
    upstream: "api_key_self_service_settings",
    undo: "DROP TABLE api_key_self_service_settings;",
    restored: (db: Db) => hasObject(db, "table", "api_key_self_service_settings"),
  },
  {
    version: "238",
    upstream: "agent_sessions",
    undo: `
      DROP INDEX IF EXISTS idx_agent_sessions_key_last_seen;
      DROP INDEX IF EXISTS idx_agent_sessions_project_last_seen;
      DROP INDEX IF EXISTS idx_agent_sessions_last_seen;
      DROP TABLE agent_sessions;
    `,
    restored: (db: Db) =>
      hasObject(db, "table", "agent_sessions") &&
      hasObject(db, "index", "idx_agent_sessions_key_last_seen"),
  },
];

for (const build of HISTORICAL_BUILDS) {
  test(`agent_session_messages ${build.version} moves to its timestamp and frees the slot for ${build.upstream}`, () => {
    const db = core.getDbInstance();
    db.prepare(
      "INSERT INTO agent_session_messages (session_id, api_key_id, timestamp, user_text) VALUES (?, ?, ?, ?)"
    ).run("kept-session", "key-1", new Date().toISOString(), "kept turn");
    // Rewind the ledger to what that build left behind: its own name in the upstream slot,
    // which never ran there, and nothing at the timestamp.
    db.exec(`
      DELETE FROM _omniroute_migrations WHERE version = '${build.version}';
      UPDATE _omniroute_migrations SET version = '${build.version}'
        WHERE version = '${SESSION_MESSAGES_VERSION}' AND name = 'agent_session_messages';
      ${build.undo}
    `);
    assert.equal(build.restored(db), false);

    runMigrations(db);

    assert.deepEqual(
      db
        .prepare(
          "SELECT version, name FROM _omniroute_migrations WHERE version IN (?, ?) ORDER BY length(version), version"
        )
        .all(build.version, SESSION_MESSAGES_VERSION),
      [
        { version: build.version, name: build.upstream },
        { version: SESSION_MESSAGES_VERSION, name: "agent_session_messages" },
      ]
    );
    assert.equal(build.restored(db), true);
    assert.deepEqual(db.prepare("SELECT session_id, user_text FROM agent_session_messages").all(), [
      { session_id: "kept-session", user_text: "kept turn" },
    ]);
  });
}

test("a database with legacy cost accounting at 236 and session messages at 237 upgrades cleanly", () => {
  const db = core.getDbInstance();
  db.prepare(
    "INSERT INTO agent_session_messages (session_id, api_key_id, timestamp, user_text) VALUES (?, ?, ?, ?)"
  ).run("kept-session", "key-1", new Date().toISOString(), "kept turn");
  // An early OCR-billing build kept usage_history_calculated_cost at 236 (before the
  // timestamped key_templates file), and the previous #14864 build kept
  // agent_session_messages at 237.
  db.exec(`
    DELETE FROM _omniroute_migrations WHERE version IN ('236', '237', '20261113000001');
    UPDATE _omniroute_migrations SET version = '236'
      WHERE version = '20261113000002' AND name = 'usage_history_calculated_cost';
    UPDATE _omniroute_migrations SET version = '237'
      WHERE version = '${SESSION_MESSAGES_VERSION}' AND name = 'agent_session_messages';
    DROP TABLE key_templates;
  `);

  runMigrations(db);

  assert.deepEqual(
    db
      .prepare(
        "SELECT version, name FROM _omniroute_migrations WHERE version IN ('236', '237', '238', '20261113000001', '20261113000002', ?) ORDER BY length(version), version"
      )
      .all(SESSION_MESSAGES_VERSION),
    [
      { version: "236", name: "proxy_payload_traffic" },
      { version: "237", name: "api_key_self_service_settings" },
      { version: "238", name: "agent_sessions" },
      { version: "20261113000001", name: "key_templates" },
      { version: "20261113000002", name: "usage_history_calculated_cost" },
      { version: SESSION_MESSAGES_VERSION, name: "agent_session_messages" },
    ]
  );
  assert.equal(hasObject(db, "table", "key_templates"), true);
  assert.deepEqual(db.prepare("SELECT session_id, user_text FROM agent_session_messages").all(), [
    { session_id: "kept-session", user_text: "kept turn" },
  ]);
});
