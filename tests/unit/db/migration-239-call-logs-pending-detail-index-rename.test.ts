import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createNodeSqliteAdapter } from "../../../src/lib/db/adapters/nodeSqliteAdapter.ts";
import type { SqliteAdapter } from "../../../src/lib/db/adapters/types.ts";

// Earlier #19573 heads shipped the pending-detail index as 236 and then 237. Those
// slots now belong to the fork's proxy_payload_traffic / api_key_self_service_settings
// migrations, and the index itself lives at the timestamped file below, so a database
// that ran an earlier head must have its ledger row rehomed to the timestamp —
// otherwise the canonical migration in the old slot is silently skipped forever.
const realDir = path.resolve("src/lib/db/migrations");
const indexName = "call_logs_pending_detail_index";
const KEY_TEMPLATES_FILE = "20261113000001_key_templates.sql";
const CALC_COST_FILE = "20261113000002_usage_history_calculated_cost.sql";
const PENDING_DETAIL_FILE = "20261113000004_call_logs_pending_detail_index.sql";
const KEY_TEMPLATES_VERSION = "20261113000001";
const CALC_COST_VERSION = "20261113000002";
const PENDING_DETAIL_VERSION = "20261113000004";
const files = [KEY_TEMPLATES_FILE, CALC_COST_FILE, PENDING_DETAIL_FILE];
const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-pending-detail-239-"));
for (const file of files) fs.copyFileSync(path.join(realDir, file), path.join(migrationsDir, file));
const previousDir = process.env.OMNIROUTE_MIGRATIONS_DIR;
process.env.OMNIROUTE_MIGRATIONS_DIR = migrationsDir;
const { runMigrations } = await import("../../../src/lib/db/migrationRunner.ts");
const indexSql = fs.readFileSync(path.join(realDir, PENDING_DETAIL_FILE), "utf8");
const appliedAt = "2026-11-10 12:00:00";

test.after(() => {
  if (previousDir === undefined) delete process.env.OMNIROUTE_MIGRATIONS_DIR;
  else process.env.OMNIROUTE_MIGRATIONS_DIR = previousDir;
  fs.rmSync(migrationsDir, { recursive: true, force: true });
});

/** Minimal synthetic pre-236 schema, in memory. */
async function createDb(): Promise<SqliteAdapter> {
  const db = await createNodeSqliteAdapter(":memory:");
  db.exec(`
    CREATE TABLE _omniroute_migrations (
      version TEXT PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE usage_history (id INTEGER PRIMARY KEY, tokens_input INTEGER);
    CREATE TABLE call_logs (
      id TEXT PRIMARY KEY, timestamp TEXT, detail_state TEXT, detail_pending_until INTEGER
    );
  `);
  return db;
}

function record(db: SqliteAdapter, version: string, name: string) {
  db.prepare("INSERT INTO _omniroute_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
    version,
    name,
    appliedAt
  );
}

function ledger(db: SqliteAdapter) {
  return db.prepare("SELECT version, name FROM _omniroute_migrations ORDER BY version").all();
}

function assertComplete(db: SqliteAdapter) {
  assert.deepEqual(ledger(db), [
    { version: KEY_TEMPLATES_VERSION, name: "key_templates" },
    { version: CALC_COST_VERSION, name: "usage_history_calculated_cost" },
    { version: PENDING_DETAIL_VERSION, name: indexName },
  ]);
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'key_templates'").get());
  assert.ok(
    db
      .prepare<{ name: string }>("PRAGMA table_info(usage_history)")
      .all()
      .some((column) => column.name === "calculated_cost_usd"),
    "the canonical calculated-cost migration must run, not be shadowed by the old index row"
  );
  assert.ok(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get("idx_cl_detail_pending")
  );
}

test("a fresh database applies the pending-detail index at its timestamp", async () => {
  const db = await createDb();
  try {
    assert.equal(runMigrations(db), 3);
    assertComplete(db);
    assert.equal(runMigrations(db), 0);
  } finally {
    db.close();
  }
});

test("a 236-numbered head is rehomed to the timestamp and key_templates still applies", async () => {
  const db = await createDb();
  try {
    db.exec(indexSql);
    record(db, "236", indexName);
    assert.equal(runMigrations(db), 2);
    assertComplete(db);
    assert.equal(
      db
        .prepare<{ applied_at: string }>(
          `SELECT applied_at FROM _omniroute_migrations WHERE version = '${PENDING_DETAIL_VERSION}'`
        )
        .get()?.applied_at,
      appliedAt,
      "the rehomed row keeps its original applied_at (no replay)"
    );
    assert.equal(runMigrations(db), 0);
  } finally {
    db.close();
  }
});

test("a 237-numbered head is rehomed to the timestamp and the canonical calc-cost still applies", async () => {
  const db = await createDb();
  try {
    const keyTemplatesSql = fs.readFileSync(path.join(realDir, KEY_TEMPLATES_FILE), "utf8");
    db.exec(keyTemplatesSql);
    record(db, "236", "key_templates");
    db.exec(indexSql);
    record(db, "237", indexName);
    assert.equal(runMigrations(db), 1);
    assertComplete(db);
    assert.equal(runMigrations(db), 0);
  } finally {
    db.close();
  }
});
