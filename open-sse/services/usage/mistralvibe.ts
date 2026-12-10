/**
 * Mistral Vibe ($10/month `vibe_budget`) automatic quota tracker.
 *
 * Ported from the 9Router `mistralvibe` usage service. Self-contained under
 * `<DATA_DIR>/mistralvibe-quota.json`:
 *   1. Zero-latency local accounting on every completed chat request (requests,
 *      prompt_tokens, completion_tokens, total_tokens) with debounced atomic flushes.
 *   2. Non-blocking background live sync against
 *      `GET https://admin.mistral.ai/api/local-trpc/billing.budget` using each
 *      account's optional Ory Kratos `sessionCookie` (`providerSpecificData.sessionCookie`).
 *   3. Proactive account-wide lock (`modelLock___all` + `rateLimitedUntil`) when
 *      live `usage_percentage >= 99.5%`.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fetchWithTimeout } from "../../utils/fetchTimeout.ts";
import { parseResetTime } from "./quota.ts";

export const ADMIN_BUDGET_URL =
  "https://admin.mistral.ai/api/local-trpc/billing.budget?input=%7B%22json%22%3Anull%2C%22meta%22%3A%7B%22values%22%3A%5B%22undefined%22%5D%2C%22v%22%3A1%7D%7D";

export const DEFAULT_BUDGET_USD = 10.0;
export const SYNC_EVERY_REQUESTS = 15;
export const EXHAUSTED_PCT_THRESHOLD = 99.5;
export const MIN_SYNC_INTERVAL_MS = 60_000;
export const FLUSH_INTERVAL_MS = 250;
export const MIN_PARK_MS = 300_000;
export const MAX_PARK_MS = 86_400_000;
export const DEFAULT_PARK_MS = 3_600_000;

export const MISTRALVIBE_RATES_USD_PER_1M = Object.freeze({
  "mistral-vibe-cli-fast": { input: 0.2, output: 0.6, cachedInput: 0.02 },
  "codestral-latest": { input: 0.3, output: 0.9, cachedInput: 0.03 },
  "mistral-code-latest": { input: 0.3, output: 0.9, cachedInput: 0.03 },
  "mistral-vibe-cli-latest": { input: 0.4, output: 2.0, cachedInput: 0.04 },
  "zai-glm-5-3-flash-vibe": { input: 0.4, output: 2.0, cachedInput: 0.04 },
  "zai-glm-5-3-flash-vibe-free": { input: 0.4, output: 2.0, cachedInput: 0.04 },
  "mistral-medium-latest": { input: 0.4, output: 2.0, cachedInput: 0.04 },
  "magistral-medium-latest": { input: 0.4, output: 2.0, cachedInput: 0.04 },
});

const DEFAULT_RATE = MISTRALVIBE_RATES_USD_PER_1M["mistral-vibe-cli-latest"];

function toFiniteNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function estimateMistralVibeCostUsd(model: string | null, usage: any): number {
  if (!usage || typeof usage !== "object") return 0;
  const pt = Math.max(0, Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0);
  const ct = Math.max(0, Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0);
  const cached = Math.min(
    pt,
    Math.max(0, Number(usage.cached_tokens ?? usage.cache_read_input_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0) || 0)
  );
  const uncachedPt = Math.max(0, pt - cached);
  const cleanModel = String(model || "").split("/").pop().trim().toLowerCase();
  const rate = (MISTRALVIBE_RATES_USD_PER_1M as Record<string, { input: number; output: number; cachedInput: number }>)[cleanModel] || DEFAULT_RATE;
  const usd = (uncachedPt * rate.input + cached * rate.cachedInput + ct * rate.output) / 1_000_000;
  return round6(Math.max(0, usd));
}

const PLAN = "Mistral Vibe";
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

function round6(val: number): number {
  return Math.round(val * 1_000_000) / 1_000_000;
}

function round4(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

export function parseResetCooldownMs(resetAt: unknown, nowMs: number = Date.now()): number {
  if (!resetAt) return DEFAULT_PARK_MS;
  const parsed = Date.parse(String(resetAt));
  if (!Number.isFinite(parsed)) return DEFAULT_PARK_MS;
  const delta = parsed - nowMs;
  return Math.max(MIN_PARK_MS, Math.min(delta, MAX_PARK_MS));
}

export function parseVibeBudget(raw: any): any {
  if (!raw || typeof raw !== "object") return null;
  if (raw.usage_percentage === undefined || raw.initial_budget === undefined) return null;

  const initial = toFiniteNumber(raw.initial_budget, NaN);
  const pct = toFiniteNumber(raw.usage_percentage, NaN);
  if (!Number.isFinite(initial) || !Number.isFinite(pct) || initial <= 0) return null;

  const clampedPct = Math.max(0, Math.min(100, pct));
  const usedUsd = round6(initial * (clampedPct / 100));
  const remainingUsd = round6(Math.max(0, initial - usedUsd));

  return {
    initial_budget: initial,
    usage_percentage: pct,
    used_usd: usedUsd,
    remaining_usd: remainingUsd,
    currency: String(raw.currency || "USD"),
    reset_at: raw.reset_at || null,
  };
}

type BudgetFetchFn = (url: string, init: any, timeoutMs: number, proxyOptions: any) => Promise<Response>;

export async function fetchLiveVibeBudget(
  sessionCookie: string,
  proxyOptions: any = null,
  fetchFn: BudgetFetchFn | null = null
): Promise<any> {
  const cookie = typeof sessionCookie === "string" ? sessionCookie.trim() : "";
  if (!cookie) {
    return { ok: false, status: 0, parsed: null, error: "no_session_cookie" };
  }

  const headers: Record<string, string> = {
    Cookie: cookie,
    Origin: "https://admin.mistral.ai",
    Referer: "https://admin.mistral.ai/subscription",
    "x-trpc-source": "nextjs-react",
    Accept: "application/json",
    "User-Agent": CHROME_UA,
  };

  try {
    // Injected fetchers (tests) keep the 9Router call shape
    // (url, init, timeoutMs, proxyOptions); the default path uses OmniRoute's
    // fetchWithTimeout, which has no proxy-options parameter.
    const res = fetchFn
      ? await fetchFn(ADMIN_BUDGET_URL, { method: "GET", headers }, 10_000, proxyOptions)
      : await fetchWithTimeout(ADMIN_BUDGET_URL, { method: "GET", headers, timeoutMs: 10_000 });

    if (!res.ok) {
      return { ok: false, status: res.status, parsed: null, error: `HTTP ${res.status}` };
    }

    const body: any = await res.json().catch(() => null);
    const data = body?.result?.data?.json || {};
    const rawBudget = data?.vibe_budget || data;
    const parsed = parseVibeBudget(rawBudget);
    if (!parsed) {
      return { ok: false, status: res.status, parsed: null, raw: rawBudget, error: "unparseable_vibe_budget" };
    }
    return { ok: true, status: res.status, parsed, raw: rawBudget, error: null };
  } catch (err: any) {
    return { ok: false, status: 0, parsed: null, error: err?.message || "fetch_failed" };
  }
}

function getRepoRootDir(): string {
  const cwd = process.cwd();
  const suffix = `${path.sep}.next${path.sep}standalone`;
  return cwd.endsWith(suffix) ? cwd.slice(0, -suffix.length) : cwd;
}

function getDefaultStorePath(): string {
  const dataDir = process.env.DATA_DIR || path.join(getRepoRootDir(), "data");
  return path.join(dataDir, "mistralvibe-quota.json");
}

export function resolveSessionCookieForAccount(_accountKey: string, providerSpecificData: any = null): string {
  const direct = providerSpecificData?.sessionCookie;
  return typeof direct === "string" ? direct.trim() : "";
}

function defaultRecord(): any {
  return {
    initial_budget: DEFAULT_BUDGET_USD,
    usage_percentage: null,
    used_usd: 0.0,
    remaining_usd: DEFAULT_BUDGET_USD,
    currency: "USD",
    reset_at: null,
    synced_at: null,
    requests: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    last_used_at: null,
  };
}

export function buildUsageResponse(record: any, { liveSynced = false, note = null }: { liveSynced?: boolean; note?: string | null } = {}): any {
  const rec = record || defaultRecord();
  const total = toFiniteNumber(rec.initial_budget, DEFAULT_BUDGET_USD);
  const used = Math.max(0, round4(toFiniteNumber(rec.used_usd, 0)));
  const pctUsed =
    rec.usage_percentage !== null && rec.usage_percentage !== undefined
      ? Math.max(0, Math.min(100, toFiniteNumber(rec.usage_percentage, 0)))
      : total > 0
        ? Math.max(0, Math.min(100, (used / total) * 100))
        : 0;
  const remainingPercentage = round2(Math.max(0, Math.min(100, 100 - pctUsed)));

  const quotas = {
    "Vibe Budget ($10/mo)": {
      used,
      total: round2(total),
      remainingPercentage,
      resetAt: parseResetTime(rec.reset_at),
      unlimited: false,
      unit: rec.currency || "USD",
      ...(rec.reset_at ? {} : liveSynced ? { emptyMessage: "Synced" } : { hideReset: true }),
    },
  };

  return {
    plan: PLAN,
    quotas,
    ...(note ? { message: note } : {}),
    meta: {
      liveSynced,
      usage_percentage: rec.usage_percentage,
      used_usd: rec.used_usd,
      remaining_usd: rec.remaining_usd,
      reset_at: rec.reset_at,
      synced_at: rec.synced_at,
      requests: rec.requests || 0,
      prompt_tokens: rec.prompt_tokens || 0,
      completion_tokens: rec.completion_tokens || 0,
      total_tokens: rec.total_tokens || 0,
      last_used_at: rec.last_used_at || null,
    },
  };
}

export class MistralVibeQuotaStore {
  storePath: string;
  syncEvery: number;
  minSyncIntervalMs: number;
  flushIntervalMs: number;
  fetchBudget: (sessionCookie: string, proxyOptions?: any) => Promise<any>;
  data: Map<string, any>;
  _sinceSync: Map<string, number>;
  _lastSyncMs: Map<string, number>;
  _inFlightSync: Set<string>;
  _dirty: boolean;
  _flushTimer: any;
  _flushChain: Promise<void>;
  _loaded: boolean;
  _loadedMtimeMs: number;

  constructor({
    storePath = getDefaultStorePath(),
    syncEvery = SYNC_EVERY_REQUESTS,
    minSyncIntervalMs = MIN_SYNC_INTERVAL_MS,
    flushIntervalMs = FLUSH_INTERVAL_MS,
    fetchBudget = fetchLiveVibeBudget,
  }: {
    storePath?: string;
    syncEvery?: number;
    minSyncIntervalMs?: number;
    flushIntervalMs?: number;
    fetchBudget?: (sessionCookie: string, proxyOptions?: any) => Promise<any>;
  } = {}) {
    this.storePath = storePath;
    this.syncEvery = Math.max(1, Number(syncEvery) || SYNC_EVERY_REQUESTS);
    this.minSyncIntervalMs = Math.max(0, Number(minSyncIntervalMs) || 0);
    this.flushIntervalMs = Math.max(0, Number(flushIntervalMs) || 0);
    this.fetchBudget = fetchBudget;

    this.data = new Map();
    this._sinceSync = new Map();
    this._lastSyncMs = new Map();
    this._inFlightSync = new Set();
    this._dirty = false;
    this._flushTimer = null;
    this._flushChain = Promise.resolve();
    this._loaded = false;
    this._loadedMtimeMs = 0;
  }

  _ensureLoaded(): void {
    let diskMtime = 0;
    try {
      if (this.storePath && fs.existsSync(this.storePath)) {
        diskMtime = fs.statSync(this.storePath).mtimeMs || 0;
      }
    } catch {
      diskMtime = 0;
    }

    if (this._loaded) {
      // Cross-route Next.js workers may update mistralvibe-quota.json out-of-band;
      // reload when disk is newer and this instance holds no unflushed edits.
      if (this._dirty || diskMtime <= this._loadedMtimeMs) return;
    }
    this._loaded = true;
    this._loadedMtimeMs = diskMtime;

    try {
      if (this.storePath && fs.existsSync(this.storePath)) {
        const raw = JSON.parse(fs.readFileSync(this.storePath, "utf8"));
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          this.data.clear();
          for (const [k, v] of Object.entries(raw)) {
            if (k && v && typeof v === "object") {
              const merged = { ...defaultRecord(), ...(v as any) };
              // Backfill local USD estimate for active accounts lacking session cookies
              if (
                merged.synced_at == null &&
                toFiniteNumber(merged.used_usd, 0) === 0 &&
                (toFiniteNumber(merged.prompt_tokens, 0) > 0 || toFiniteNumber(merged.completion_tokens, 0) > 0)
              ) {
                const init = toFiniteNumber(merged.initial_budget, DEFAULT_BUDGET_USD);
                const est = estimateMistralVibeCostUsd(null, merged);
                if (est > 0) {
                  merged.used_usd = Math.min(init, round6(est));
                  merged.remaining_usd = round6(Math.max(0, init - merged.used_usd));
                  merged.usage_percentage = init > 0 ? round6((merged.used_usd / init) * 100) : 0;
                }
              }
              this.data.set(k, merged);
            }
          }
        }
      }
    } catch {
      // Fail-open
    }
  }

  _ensureRecord(accountKey: string): any {
    this._ensureLoaded();
    let rec = this.data.get(accountKey);
    if (!rec) {
      rec = defaultRecord();
      this.data.set(accountKey, rec);
    }
    return rec;
  }

  getRecord(accountKey: string): any {
    this._ensureLoaded();
    const rec = this.data.get(accountKey);
    return rec ? { ...rec } : null;
  }

  _scheduleFlush(): void {
    if (!this.storePath || this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this.flush({ force: true }).catch(() => {});
    }, this.flushIntervalMs);
    if (typeof this._flushTimer.unref === "function") {
      this._flushTimer.unref();
    }
  }

  flush({ force = false }: { force?: boolean } = {}): Promise<void> {
    this._ensureLoaded();
    if (!this._dirty || !this.storePath) return Promise.resolve();
    if (!force && this._flushTimer) return Promise.resolve();

    // Serialize concurrent flush calls so temp file renames never arrive out-of-order.
    const nextFlush = this._flushChain.then(() => this._performFlush());
    this._flushChain = nextFlush.catch(() => {});
    return nextFlush;
  }

  async _performFlush(): Promise<void> {
    if (!this.storePath) return;

    while (this._dirty) {
      if (this._flushTimer) {
        clearTimeout(this._flushTimer);
        this._flushTimer = null;
      }

      this._dirty = false;
      const obj = Object.fromEntries(this.data.entries());
      const dir = path.dirname(this.storePath);
      const tmp = `${this.storePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;

      try {
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(tmp, JSON.stringify(obj, null, 2), "utf8");
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            await fsp.rename(tmp, this.storePath);
            break;
          } catch (err) {
            if (attempt === 4) throw err;
            await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
          }
        }
        try {
          this._loadedMtimeMs = fs.statSync(this.storePath).mtimeMs || Date.now();
        } catch {
          this._loadedMtimeMs = Date.now();
        }
      } catch {
        this._dirty = true;
        break;
      } finally {
        await fsp.unlink(tmp).catch(() => {});
      }
    }
  }

  recordUsage({
    accountKey,
    model = null,
    usage = null,
    exhausted = false,
    sessionCookie = "",
    proxyOptions = null,
    onExhausted = null,
  }: {
    accountKey: string;
    model?: string | null;
    usage?: any;
    exhausted?: boolean;
    sessionCookie?: string;
    proxyOptions?: any;
    onExhausted?: ((info: any) => unknown) | null;
  }): { shouldSync: boolean; record: any } {
    if (!accountKey) return { shouldSync: false, record: null };
    const rec = this._ensureRecord(accountKey);
    let shouldSync = false;

    if (!exhausted) {
      rec.requests = Number(rec.requests || 0) + 1;
      rec.last_used_at = new Date().toISOString();
      if (usage && typeof usage === "object") {
        const pt = Math.max(0, Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0);
        const ct = Math.max(0, Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0);
        const tt = Math.max(0, Number(usage.total_tokens ?? pt + ct) || 0);
        rec.prompt_tokens = Number(rec.prompt_tokens || 0) + pt;
        rec.completion_tokens = Number(rec.completion_tokens || 0) + ct;
        rec.total_tokens = Number(rec.total_tokens || 0) + tt;

        const estDelta = estimateMistralVibeCostUsd(model, usage);
        if (estDelta > 0) {
          const init = toFiniteNumber(rec.initial_budget, DEFAULT_BUDGET_USD);
          const nextUsed = Math.min(init, round6(toFiniteNumber(rec.used_usd, 0) + estDelta));
          rec.used_usd = nextUsed;
          rec.remaining_usd = round6(Math.max(0, init - nextUsed));
          rec.usage_percentage = init > 0 ? round6((nextUsed / init) * 100) : rec.usage_percentage;
        }
      }

      const cnt = (this._sinceSync.get(accountKey) || 0) + 1;
      this._sinceSync.set(accountKey, cnt);

      const rem = rec.remaining_usd;
      if (
        rec.synced_at == null ||
        cnt >= this.syncEvery ||
        (typeof rem === "number" && rem <= 0.5)
      ) {
        this._sinceSync.set(accountKey, 0);
        shouldSync = true;
      }
    } else {
      const init = toFiniteNumber(rec.initial_budget, DEFAULT_BUDGET_USD);
      rec.usage_percentage = 100.0;
      rec.used_usd = init;
      rec.remaining_usd = 0.0;
      rec.last_used_at = new Date().toISOString();
      shouldSync = true;
    }

    this._dirty = true;
    this._scheduleFlush();

    if (shouldSync && sessionCookie) {
      this.enqueueBackgroundSync({
        accountKey,
        sessionCookie,
        proxyOptions,
        force: exhausted,
        onExhausted,
      });
    }

    return { shouldSync, record: { ...rec } };
  }

  enqueueBackgroundSync({ accountKey, sessionCookie, proxyOptions = null, force = false, onExhausted = null }: any): boolean {
    if (!accountKey || !sessionCookie) return false;
    if (this._inFlightSync.has(accountKey)) return false;

    const now = Date.now();
    const last = this._lastSyncMs.get(accountKey) || 0;
    if (!force && now - last < this.minSyncIntervalMs) return false;

    this._inFlightSync.add(accountKey);
    Promise.resolve()
      .then(() => this.syncOne({ accountKey, sessionCookie, proxyOptions, onExhausted }))
      .catch(() => {})
      .finally(() => {
        this._inFlightSync.delete(accountKey);
      });
    return true;
  }

  async syncOne({ accountKey, sessionCookie, proxyOptions = null, onExhausted = null }: any): Promise<any> {
    if (!accountKey) return { ok: false, error: "missing_account_key" };
    const result = await this.fetchBudget(sessionCookie, proxyOptions);
    this._lastSyncMs.set(accountKey, Date.now());
    this._sinceSync.set(accountKey, 0);

    const rec = this._ensureRecord(accountKey);
    if (!result.ok || !result.parsed) {
      return {
        accountKey,
        ok: false,
        status: result.status || 0,
        error: result.error || "sync_failed",
        record: { ...rec },
      };
    }

    Object.assign(rec, result.parsed);
    rec.synced_at = new Date().toISOString();
    this._dirty = true;
    this._scheduleFlush();

    const exhausted = result.parsed.usage_percentage >= EXHAUSTED_PCT_THRESHOLD;
    if (exhausted && typeof onExhausted === "function") {
      const cooldownMs = parseResetCooldownMs(result.parsed.reset_at);
      const reason = `vibe_budget ${result.parsed.usage_percentage.toFixed(2)}% >= ${EXHAUSTED_PCT_THRESHOLD}%`;
      await Promise.resolve(onExhausted({ accountKey, cooldownMs, reason, parsed: result.parsed })).catch(() => {});
    }

    return {
      accountKey,
      ok: true,
      exhausted,
      record: { ...rec },
    };
  }

  async syncBatch(targets: any[], { onlyUsed = false, limit = 0, concurrency = 3 }: { onlyUsed?: boolean; limit?: number; concurrency?: number } = {}): Promise<any> {
    this._ensureLoaded();
    let list = Array.isArray(targets) ? [...targets] : [];

    if (onlyUsed) {
      list = list.filter((t) => (this.data.get(t.accountKey)?.requests || 0) > 0);
    }
    if (limit > 0) {
      list = list.slice(0, limit);
    }
    if (list.length === 0) {
      return { checked: 0, ok: 0, failed: 0, exhausted: 0, results: [] };
    }

    const cap = Math.max(1, Math.min(Number(concurrency) || 3, 6, list.length));
    const results: any[] = new Array(list.length);
    let cursor = 0;

    const worker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= list.length) break;
        try {
          results[idx] = await this.syncOne(list[idx]);
        } catch (err: any) {
          results[idx] = {
            accountKey: list[idx]?.accountKey || "",
            ok: false,
            status: 0,
            error: err?.message || "sync_failed",
          };
        }
      }
    };

    await Promise.all(Array.from({ length: cap }, () => worker()));
    await this.flush({ force: true });

    const ok = results.filter((r) => r?.ok).length;
    const exhausted = results.filter((r) => r?.ok && r?.exhausted).length;
    return {
      checked: results.length,
      ok,
      failed: results.length - ok,
      exhausted,
      results,
    };
  }

  summarize(connections: any[] = [], { includeAll = false, top = 50 }: { includeAll?: boolean; top?: number } = {}): any {
    this._ensureLoaded();
    let totalInitial = 0;
    let totalUsed = 0;
    let totalRem = 0;
    let syncedAccounts = 0;
    let exhaustedAccounts = 0;
    let totalRequests = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    const rows: any[] = [];

    const list = Array.isArray(connections) ? connections : [];

    for (const conn of list) {
      const accountKey = getMistralVibeAccountKey(conn);
      const rec = this.data.get(accountKey) || defaultRecord();
      const initB = toFiniteNumber(rec.initial_budget, DEFAULT_BUDGET_USD);
      const usedB = toFiniteNumber(rec.used_usd, 0);
      const remB =
        rec.remaining_usd !== undefined && rec.remaining_usd !== null
          ? toFiniteNumber(rec.remaining_usd, Math.max(0, initB - usedB))
          : Math.max(0, initB - usedB);
      const pct = rec.usage_percentage;
      if (rec.synced_at) syncedAccounts++;
      if (pct !== null && pct !== undefined && toFiniteNumber(pct, 0) >= EXHAUSTED_PCT_THRESHOLD) {
        exhaustedAccounts++;
      }

      const reqs = Number(rec.requests || 0);
      const pt = Number(rec.prompt_tokens || 0);
      const ct = Number(rec.completion_tokens || 0);
      const tt = Number(rec.total_tokens || 0);

      totalInitial += initB;
      totalUsed += usedB;
      totalRem += remB;
      totalRequests += reqs;
      promptTokens += pt;
      completionTokens += ct;
      totalTokens += tt;

      const hasSession = Boolean(resolveSessionCookieForAccount(accountKey, conn.providerSpecificData));

      rows.push({
        connectionId: conn.id || null,
        account: accountKey,
        name: conn.name || accountKey,
        has_session: hasSession,
        initial_budget: initB,
        usage_percentage: pct,
        used_usd: round6(usedB),
        remaining_usd: round6(remB),
        reset_at: rec.reset_at || null,
        synced_at: rec.synced_at || null,
        requests: reqs,
        total_tokens: tt,
        last_used_at: rec.last_used_at || null,
      });
    }

    if (!includeAll) {
      rows.sort((a, b) => {
        const diffUsed = (b.used_usd || 0) - (a.used_usd || 0);
        if (diffUsed !== 0) return diffUsed;
        const diffReq = (b.requests || 0) - (a.requests || 0);
        if (diffReq !== 0) return diffReq;
        return (b.synced_at ? 1 : 0) - (a.synced_at ? 1 : 0);
      });
      rows.splice(Math.max(1, Number(top) || 50));
    }

    return {
      total_accounts: list.length,
      synced_accounts: syncedAccounts,
      exhausted_accounts: exhaustedAccounts,
      total_budget_usd: round4(totalInitial),
      total_used_usd: round6(totalUsed),
      total_remaining_usd: round4(totalRem),
      total_requests: totalRequests,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
      store_path: this.storePath,
      accounts: rows,
    };
  }
}

export function getMistralVibeAccountKey(connection: any): string {
  if (!connection || typeof connection !== "object") return "";
  const psd = connection.providerSpecificData || {};
  return String(psd.email || connection.email || connection.name || connection.id || "").trim();
}

const STORE_GLOBAL_KEY = "omniroute.mistralvibe.quotaStore.v1";
export function getMistralVibeQuotaStore(): MistralVibeQuotaStore {
  const g = globalThis as any;
  if (!g[STORE_GLOBAL_KEY]) {
    g[STORE_GLOBAL_KEY] = new MistralVibeQuotaStore();
  }
  return g[STORE_GLOBAL_KEY] as MistralVibeQuotaStore;
}

/**
 * Build an account-wide lock update compatible with OmniRoute connection
 * fields (`modelLock___all` + `rateLimitedUntil` + `testStatus: "unavailable"`).
 * OmniRoute's own 9Router-derived lock payload; kept field-compatible with
 * the 9Router original so persisted rows read the same in both codebases.
 */
export function buildModelLockUpdate(model: string | null, cooldownMs: number): Record<string, unknown> {
  const key = `modelLock${model ?? "___all"}`;
  return { [key]: new Date(Date.now() + cooldownMs).toISOString() };
}

export function buildExhaustedLockUpdate(cooldownMs: number, reason: string): Record<string, unknown> {
  const untilIso = new Date(Date.now() + cooldownMs).toISOString();
  return {
    ...buildModelLockUpdate(null, cooldownMs),
    rateLimitedUntil: untilIso,
    testStatus: "unavailable",
    errorCode: 402,
    lastError: reason,
    lastErrorAt: new Date().toISOString(),
  };
}

async function parkExhaustedConnection(connectionId: string, { cooldownMs, reason }: { cooldownMs: number; reason: string }): Promise<void> {
  if (!connectionId) return;
  try {
    const { updateProviderConnection } = await import("@/lib/db/providers.ts");
    await updateProviderConnection(connectionId, buildExhaustedLockUpdate(cooldownMs, reason));
  } catch {
    // Standalone open-sse without DB
  }
}

export function recordMistralVibeChatUsage({ connectionId, model = null, tokens, exhausted = false, credentials = null }: any): void {
  try {
    const store = getMistralVibeQuotaStore();
    const resolvedConnId = connectionId || credentials?.connectionId || credentials?._connection?.id || null;
    const directKey =
      credentials?.providerSpecificData?.email ||
      credentials?.connectionName ||
      credentials?._connection?.name ||
      credentials?.name ||
      "";
    const directCookie = resolveSessionCookieForAccount(directKey, credentials?.providerSpecificData);

    if (directKey) {
      store.recordUsage({
        accountKey: directKey,
        model,
        usage: tokens,
        exhausted,
        sessionCookie: directCookie,
        onExhausted: (info: any) => parkExhaustedConnection(resolvedConnId, info),
      });
      return;
    }

    if (!resolvedConnId) return;

    Promise.resolve()
      .then(async () => {
        const { getProviderConnectionById } = await import("@/lib/db/providers.ts");
        const conn: any = await getProviderConnectionById(resolvedConnId);
        if (!conn || conn.provider !== "mistralvibe") return;
        const accountKey = getMistralVibeAccountKey(conn);
        const sessionCookie = resolveSessionCookieForAccount(accountKey, conn.providerSpecificData);
        store.recordUsage({
          accountKey,
          model,
          usage: tokens,
          exhausted,
          sessionCookie,
          onExhausted: (info: any) => parkExhaustedConnection(resolvedConnId, info),
        });
      })
      .catch(() => {});
  } catch {
    // Fail-open
  }
}

export async function getMistralVibeUsage(ctx: any = {}): Promise<any> {
  const store = getMistralVibeQuotaStore();
  const accountKey = getMistralVibeAccountKey({
    id: ctx.connectionId,
    name: ctx.name,
    email: ctx.email,
    providerSpecificData: ctx.providerSpecificData,
  });

  if (!accountKey) {
    return { plan: PLAN, message: "Mistral Vibe account identifier not available." };
  }

  const sessionCookie = resolveSessionCookieForAccount(accountKey, ctx.providerSpecificData);
  const existing = store.getRecord(accountKey);

  if (sessionCookie) {
    const lastMs = store._lastSyncMs.get(accountKey) || 0;
    const isFresh = existing?.synced_at && !ctx.force && Date.now() - lastMs < store.minSyncIntervalMs;
    if (!isFresh) {
      const synced = await store.syncOne({
        accountKey,
        sessionCookie,
        proxyOptions: ctx.proxyOptions,
        onExhausted: (info: any) => parkExhaustedConnection(ctx.connectionId, info),
      });
      if (synced.ok) {
        return buildUsageResponse(synced.record, { liveSynced: true });
      }
      return buildUsageResponse(synced.record, {
        liveSynced: false,
        note: `Live sync failed (${synced.error}); showing cached/tracked quota.`,
      });
    }
    return buildUsageResponse(existing, { liveSynced: true });
  }

  if (existing) {
    return buildUsageResponse(existing, {
      liveSynced: Boolean(existing.synced_at),
      note: null,
    });
  }

  return buildUsageResponse(defaultRecord(), {
    liveSynced: false,
    note: null,
  });
}
