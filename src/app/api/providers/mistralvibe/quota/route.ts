import { NextResponse } from "next/server";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { getProviderConnections, updateProviderConnection } from "@/lib/db/providers.ts";
import {
  buildExhaustedLockUpdate,
  getMistralVibeAccountKey,
  getMistralVibeQuotaStore,
  resolveSessionCookieForAccount,
} from "@omniroute/open-sse/services/usage/mistralvibe.ts";

export const dynamic = "force-dynamic";

const PROVIDER_ID = "mistralvibe";

export async function GET(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const includeAll = searchParams.get("all") === "true" || searchParams.get("all") === "1";
    const top = Math.max(1, Math.min(500, Number(searchParams.get("top")) || 50));

    const connections = await getProviderConnections({ provider: PROVIDER_ID });
    const store = getMistralVibeQuotaStore();
    const summary = store.summarize(connections as any[], { includeAll, top });

    return NextResponse.json({ ok: true, ...summary });
  } catch (error) {
    console.log("Error reading mistralvibe quota:", (error as any)?.message || error);
    return NextResponse.json({ error: "Failed to read mistralvibe quota" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const onlyUsed = searchParams.get("only_used") === "true" || searchParams.get("only_used") === "1";
    const limit = Math.max(0, Number(searchParams.get("limit")) || 0);
    const workers = Math.max(1, Math.min(16, Number(searchParams.get("workers")) || 8));

    const connections = await getProviderConnections({ provider: PROVIDER_ID });
    const targets: any[] = [];

    for (const conn of connections as any[]) {
      const accountKey = getMistralVibeAccountKey(conn);
      const sessionCookie = resolveSessionCookieForAccount(accountKey, conn.providerSpecificData);
      if (!sessionCookie) continue;

      targets.push({
        accountKey,
        sessionCookie,
        // OmniRoute's fetchWithTimeout has no proxy-options parameter; the
        // 9Router original forwarded per-connection proxy config here.
        proxyOptions: null,
        onExhausted: async ({ cooldownMs, reason }: { cooldownMs: number; reason: string }) => {
          await updateProviderConnection(conn.id, buildExhaustedLockUpdate(cooldownMs, reason));
        },
      });
    }

    const store = getMistralVibeQuotaStore();
    const syncResult = await store.syncBatch(targets, { onlyUsed, limit, concurrency: workers });
    const summary = store.summarize(connections as any[], { includeAll: false, top: 50 });

    return NextResponse.json({
      ok: true,
      sync: {
        checked: syncResult.checked,
        ok: syncResult.ok,
        failed: syncResult.failed,
        exhausted: syncResult.exhausted,
        skipped_no_session: connections.length - targets.length,
      },
      quota: summary,
    });
  } catch (error) {
    console.log("Error syncing mistralvibe quota:", (error as any)?.message || error);
    return NextResponse.json({ error: "Failed to sync mistralvibe quota" }, { status: 500 });
  }
}
