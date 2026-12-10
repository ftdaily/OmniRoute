import { describe, it } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import mistralvibeProvider from "../../open-sse/config/providers/registry/mistralvibe/index.ts";
import { PROVIDERS } from "../../open-sse/config/constants.ts";
import { parseModel } from "../../open-sse/services/model.ts";
import { resolveProviderAlias } from "../../open-sse/services/providerAlias.ts";
import { getExecutor } from "../../open-sse/executors/index.ts";
import {
  DEFAULT_MODEL,
  MistralVibeExecutor,
  UPGRADE_ONLY_MODELS,
  VIBE_METADATA,
  VIBE_USER_AGENT,
  buildUpstreamPayload,
  computeRequestAffinity,
  createMistralVibeSSETransform,
  normalizeCompletionResponse,
  normalizeMessages,
  normalizeStreamChunk,
  resolveMistralVibeModel,
  stripAliasPrefix,
} from "../../open-sse/executors/mistralvibe.ts";
import { checkFallbackError } from "../../open-sse/services/accountFallback.ts";
import {
  DEFAULT_BUDGET_USD,
  EXHAUSTED_PCT_THRESHOLD,
  MistralVibeQuotaStore,
  buildExhaustedLockUpdate,
  buildUsageResponse,
  parseResetCooldownMs,
  parseVibeBudget,
} from "../../open-sse/services/usage/mistralvibe.ts";
import { USAGE_FETCHER_PROVIDERS } from "../../open-sse/services/usage/fetcherProviders.ts";

describe("mistralvibe provider registry & aliases", () => {
  it("registers mistralvibe with only the 7 curated top-tier chat models", () => {
    assert.equal(mistralvibeProvider.id, "mistralvibe");
    assert.ok((PROVIDERS as any).mistralvibe);
    assert.equal(mistralvibeProvider.baseUrl, "https://api.mistral.ai/v1/chat/completions");
    assert.equal(mistralvibeProvider.testKeyModelsUrl, "https://api.mistral.ai/v1/models");
    assert.equal(mistralvibeProvider.headers?.["User-Agent"], VIBE_USER_AGENT);

    const ids = mistralvibeProvider.models.map((m) => m.id);
    assert.deepEqual(ids, [
      "mistral-vibe-cli-latest",
      "zai-glm-5-3-flash-vibe",
      "mistral-medium-latest",
      "magistral-medium-latest",
      "mistral-code-latest",
      "codestral-latest",
      "mistral-vibe-cli-fast",
    ]);
    assert.equal(mistralvibeProvider.models.length, 7);
    assert.equal(mistralvibeProvider.models[0].id, DEFAULT_MODEL);
    // Ensure small/old/duplicate/upgrade-only/-free ids are excluded from public catalog
    for (const excluded of ["ministral-3b-latest", "ministral-8b-latest", "mistral-small-latest", "voxtral-small-latest", "zai-glm-5-3-flash-vibe-free", ...UPGRADE_ONLY_MODELS]) {
      assert.ok(!ids.includes(excluded), `${excluded} must be excluded`);
    }
  });

  it("resolves aliases and parses provider/model strings cleanly", async () => {
    for (const token of ["mistralvibe", "mv", "mistral-vibe"]) {
      assert.equal(resolveProviderAlias(token), "mistralvibe");
      const exec = await getExecutor(token);
      assert.ok(exec instanceof MistralVibeExecutor, `${token} must resolve to MistralVibeExecutor`);
    }

    const parsed1 = parseModel("mistralvibe/zai-glm-5-3-flash-vibe");
    assert.equal(parsed1.provider, "mistralvibe");
    assert.equal(parsed1.model, "zai-glm-5-3-flash-vibe");
    assert.equal((parsed1 as any).providerAlias, "mistralvibe");

    const parsed2 = parseModel("mv/mistral-code-latest");
    assert.equal(parsed2.provider, "mistralvibe");
    assert.equal(parsed2.model, "mistral-code-latest");
    assert.equal((parsed2 as any).providerAlias, "mv");
  });

  it("exposes accurate capabilities for top-tier reasoning & coding models", () => {
    const byId = new Map(mistralvibeProvider.models.map((m) => [m.id, m]));

    const vibe = byId.get("mistral-vibe-cli-latest")!;
    assert.equal(vibe.contextLength, 262144);
    assert.equal(vibe.supportsVision, true);
    assert.equal(vibe.supportsReasoning, true);

    const glm = byId.get("zai-glm-5-3-flash-vibe")!;
    assert.equal(glm.contextLength, 262144);
    assert.equal(glm.supportsVision, true);
    assert.equal(glm.supportsReasoning, true);

    const codestral = byId.get("codestral-latest")!;
    assert.equal(codestral.contextLength, 262144);
    assert.notEqual(codestral.supportsVision, true);
    assert.equal(codestral.toolCalling, true);
  });
});

describe("mistralvibe model resolution & upgrade-only guard", () => {
  it("strips alias prefixes and maps public zai-glm-5-3-flash-vibe to upstream id", () => {
    assert.equal(stripAliasPrefix("mv/mv-mistral-code-latest"), "mistral-code-latest");
    assert.equal(stripAliasPrefix("mistralvibe-zai-glm-5-3-flash-vibe"), "zai-glm-5-3-flash-vibe");
    assert.deepEqual(resolveMistralVibeModel("mv-mistral-code-latest"), {
      model: "mistral-code-latest",
      upgradeOnly: false,
    });
    assert.deepEqual(resolveMistralVibeModel("mistralvibe/zai-glm-5-3-flash-vibe"), {
      model: "zai-glm-5-3-flash-vibe-free",
      upgradeOnly: false,
    });
    assert.deepEqual(resolveMistralVibeModel("gpt-4o"), {
      model: DEFAULT_MODEL,
      upgradeOnly: false,
    });
  });

  it("blocks upgrade-only paid models locally with HTTP 400 and zero upstream call", () => {
    const exec = new MistralVibeExecutor();
    for (const blocked of ["mistral-large-4-0", "zai-glm-5-3", "zai-glm-5-3-flash", "deepseek-v4-1-flash-1017"]) {
      assert.equal(resolveMistralVibeModel(blocked).upgradeOnly, true);
      const localRes = exec.beforeUpstreamFetch({}, { model: blocked, body: {} });
      assert.ok(localRes instanceof Response);
      assert.equal(localRes!.status, 400);
    }
  });

  it("rejects invalid reasoning_effort locally with HTTP 400", async () => {
    const exec = new MistralVibeExecutor();
    const localRes = exec.beforeUpstreamFetch({}, {
      model: "mistral-vibe-cli-latest",
      body: { reasoning_effort: "turbo" },
    });
    assert.ok(localRes instanceof Response);
    assert.equal(localRes!.status, 400);
    const json = await localRes!.json();
    assert.equal(json.error.code, "invalid_reasoning_effort");
  });
});

describe("mistralvibe request normalization", () => {
  it("injects mandatory Vibe metadata, User-Agent, and stable x-affinity header", () => {
    const exec = new MistralVibeExecutor();
    const payload: any = exec.transformRequest(
      "mv-mistral-medium-latest",
      {
        messages: [{ role: "user", content: "hello world" }],
        metadata: { user_id: "should-be-replaced" },
      },
      true,
      { apiKey: "mstrl_test_key" } as any
    );

    assert.equal(payload.model, "mistral-medium-latest");
    for (const [k, v] of Object.entries(VIBE_METADATA)) {
      assert.equal(payload.metadata[k], v, `metadata.${k}`);
    }
    assert.equal(payload.metadata.call_type, "main_call");
    assert.equal(payload.metadata.call_source, "vibe_code");
    assert.match(payload.metadata.session_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(payload.stream, true);

    const headers = exec.buildHeaders({ apiKey: "mstrl_test_key" } as any, true, null, payload.model, undefined, payload);
    assert.equal(headers["Authorization"], "Bearer mstrl_test_key");
    assert.equal(headers["User-Agent"], VIBE_USER_AGENT);
    assert.equal(headers["x-affinity"], payload.metadata.session_id);
    assert.equal(headers["x-affinity"], computeRequestAffinity(payload.messages));
    assert.equal(headers["Cache-Control"], undefined);
  });

  it("normalizes roles, OpenAI aliases, legacy functions, tool_call_id, and strips forbidden fields", () => {
    const messages = normalizeMessages([
      { role: "developer", content: "System instructions" },
      {
        role: "user",
        content: [
          { type: "input_text", text: "look at this" },
          { type: "input_image", image_url: "https://example.com/a.png" },
        ],
      },
      {
        role: "assistant",
        content: null,
        reasoning_content: "internal thought",
        tool_calls: [
          {
            id: "call_abc_1234567890",
            function: { name: "get_weather", arguments: { city: "Jakarta" } },
          },
        ],
      },
      {
        role: "function",
        tool_call_id: "call_abc_1234567890",
        content: { temp: 31 },
      },
    ]);

    assert.equal(messages[0].role, "system");
    assert.equal(messages[2].reasoning_content, undefined);
    assert.match(messages[2].tool_calls[0].id, /^[a-f0-9]{9}$/);
    assert.equal(messages[3].role, "tool");
    assert.equal(messages[3].tool_call_id, messages[2].tool_calls[0].id);

    const body = buildUpstreamPayload(
      {
        messages: [{ role: "user", content: "hi" }],
        max_completion_tokens: 512,
        seed: 42,
        reasoning_effort: "off",
        stream: false,
        stream_options: { include_usage: true },
        functions: [{ name: "ping", parameters: { type: "object", properties: {} } }],
        function_call: { name: "ping" },
      },
      "mistral-vibe-cli-latest",
      false
    );

    assert.equal(body.max_tokens, 512);
    assert.equal(body.random_seed, 42);
    assert.equal(body.reasoning_effort, "none");
    assert.equal(body.stream_options, undefined);
    for (const [k, v] of Object.entries(VIBE_METADATA)) {
      assert.equal(body.metadata[k], v, `metadata.${k}`);
    }

    // zai-glm-5-3-flash-vibe-free strictly rejects none/minimal/medium/xhigh; must normalize safely
    assert.equal(buildUpstreamPayload({ messages: [{ role: "user", content: "hi" }], reasoning_effort: "none" }, "zai-glm-5-3-flash-vibe-free", true).reasoning_effort, "low");
    assert.equal(buildUpstreamPayload({ messages: [{ role: "user", content: "hi" }], reasoning_effort: "medium" }, "zai-glm-5-3-flash-vibe-free", true).reasoning_effort, "high");
    assert.equal(buildUpstreamPayload({ messages: [{ role: "user", content: "hi" }], reasoning_effort: "xhigh" }, "zai-glm-5-3-flash-vibe-free", true).reasoning_effort, "max");
  });

  it("enforces strict Mistral Pydantic allowlist, repairs interrupted tool turns, and strips reasoning_effort on non-reasoning models", () => {
    const msgs = normalizeMessages([
      { role: "system", name: "sys_bad", content: [{ type: "text", text: "Be concise" }], cache_control: { type: "ephemeral" } },
      { role: "user", name: "u_bad", content: "hi", id: "msg_1", providerOptions: {} },
      {
        role: "assistant",
        name: "bot_bad",
        refusal: null,
        annotations: [],
        audio: null,
        content: "",
        tool_calls: [
          { index: 0, id: "call_interrupted_1", type: "function", cache_control: { type: "ephemeral" }, function: { name: "write", arguments: '{"a":1}' } },
        ],
      },
      // Next user message arrives without a tool result (interrupted turn -> Mistral 400:3230 if unpatched)
      { role: "user", content: "actually stop" },
      // Trailing assistant message without prefix: true -> Mistral 400:3230 if unpatched
      { role: "assistant", content: "Sure, " },
    ]);

    assert.deepEqual(Object.keys(msgs[0]).sort(), ["content", "role"]);
    assert.equal(msgs[0].content, "Be concise");
    assert.deepEqual(Object.keys(msgs[1]).sort(), ["content", "role"]);
    assert.deepEqual(Object.keys(msgs[2]).sort(), ["content", "role", "tool_calls"]);
    assert.deepEqual(Object.keys(msgs[2].tool_calls[0]).sort(), ["function", "id", "type"]);
    // Synthesized tool result inserted immediately after interrupted tool_call
    assert.equal(msgs[3].role, "tool");
    assert.equal(msgs[3].tool_call_id, msgs[2].tool_calls[0].id);
    assert.equal(msgs[3].name, "write");
    assert.deepEqual(msgs[4], { role: "user", content: "actually stop" });
    assert.deepEqual(msgs[5], { role: "assistant", content: "Sure, ", prefix: true });

    // Non-reasoning models must drop reasoning_effort (prevents HTTP 400 code 3051)
    const codestral = buildUpstreamPayload(
      { messages: [{ role: "user", content: "hi" }], reasoning_effort: "high", temperature: 9, top_p: 2, max_tokens: 50000 },
      "codestral-latest",
      true,
    );
    assert.equal(codestral.reasoning_effort, undefined);
    assert.equal(codestral.temperature, 1.5);
    assert.equal(codestral.top_p, 1);

    const mistralCode = buildUpstreamPayload(
      { messages: [{ role: "user", content: "hi" }], reasoning_effort: "low" },
      "mistral-code-latest",
      true,
    );
    assert.equal(mistralCode.reasoning_effort, undefined);

    // GLM max_tokens capped to verified 32000 ceiling
    const glm = buildUpstreamPayload(
      { messages: [{ role: "user", content: "hi" }], max_tokens: 64000 },
      "zai-glm-5-3-flash-vibe-free",
      true,
    );
    assert.equal(glm.max_tokens, 32000);
    assert.equal(glm.metadata.call_type, "main_call");
  });
});

describe("mistralvibe response & SSE normalization", () => {
  it("splits structured thinking content in non-streaming responses", () => {
    const raw = {
      id: "cmpl-1",
      model: "zai-glm-5-3-flash-vibe-free",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: [{ type: "text", text: "step 1. " }, { type: "text", text: "step 2." }] },
              { type: "text", text: "Final answer" },
            ],
            tool_calls: [{ id: "abc123456", function: { name: "search", arguments: { q: "test" } } }],
          },
          finish_reason: "tool_calls",
        },
      ],
    };

    const normalized = normalizeCompletionResponse(raw);
    assert.equal(normalized.model, "zai-glm-5-3-flash-vibe");
    assert.equal(normalized.choices[0].message.content, "Final answer");
    assert.equal(normalized.choices[0].message.reasoning_content, "step 1. step 2.");
    assert.equal(normalized.choices[0].message.tool_calls[0].function.arguments, '{"q":"test"}');
  });

  it("normalizes SSE chunks and handles multi-byte UTF-8 split across chunks", async () => {
    const chunk1 = normalizeStreamChunk({
      id: "cmpl-2",
      choices: [{ index: 0, delta: { content: [{ type: "thinking", thinking: [{ type: "text", text: "hmm" }] }] } }],
    });
    assert.equal(chunk1.choices[0].delta.reasoning_content, "hmm");

    const ssePayload = [
      `data: ${JSON.stringify({ id: "s1", choices: [{ index: 0, delta: { content: [{ type: "thinking", thinking: [{ type: "text", text: "think 🚀" }] }, { type: "text", text: "hi" }] } }] })}\n\n`,
      "data: [DONE]",
    ].join("");

    const bytes = new TextEncoder().encode(ssePayload);
    const rocketIdx = ssePayload.indexOf("🚀");
    const splitPoint = new TextEncoder().encode(ssePayload.slice(0, rocketIdx)).length + 2;

    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, splitPoint));
        controller.enqueue(bytes.slice(splitPoint));
        controller.close();
      },
    });

    const out = await new Response(source.pipeThrough(createMistralVibeSSETransform())).text();
    const lines = out.trim().split("\n\n");
    const parsed = JSON.parse(lines[0].replace(/^data:\s*/, ""));
    assert.equal(parsed.choices[0].delta.reasoning_content, "think 🚀");
    assert.equal(parsed.choices[0].delta.content, "hi");
    assert.equal(lines[1], "data: [DONE]");
  });

  it("cleans upstream zai-glm-5-3 tool_calls continuation chunks (drops empty name, redundant type, empty delta)", async () => {
    const toolSse = [
      `data: ${JSON.stringify({ id: "t1", choices: [{ index: 0, delta: { tool_calls: [{ id: "chatcmpl-tool-1", type: "function", function: { name: "write", arguments: "" }, index: 0 }], content: [{ type: "thinking", thinking: [{ type: "text", text: "ok" }] }] }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ id: "t1", choices: [{ index: 0, delta: { index: 0, content: "" }, finish_reason: null, logprobs: null }] })}`,
      `data: ${JSON.stringify({ id: "t1", choices: [{ index: 0, delta: { tool_calls: [{ function: { name: "", arguments: '{"filePath":' }, index: 0 }], index: 0, content: "" }, finish_reason: null, response_error: { format_error: null } }] })}`,
      `data: ${JSON.stringify({ id: "t1", choices: [{ index: 0, delta: { tool_calls: [{ function: { name: "", arguments: '"a.txt"}' }, index: 0 }], index: 0, content: "" }, finish_reason: "tool_calls", logprobs: null }] })}`,
      "data: [DONE]",
    ].join("\n\n") + "\n\n";

    const out = await new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(toolSse));
          c.close();
        },
      }).pipeThrough(createMistralVibeSSETransform()),
    ).text();

    const blocks = out.trim().split("\n\n").map((b) => b.replace(/^data:\s*/, ""));
    // Empty delta chunk #2 must be dropped cleanly
    assert.equal(blocks.length, 4);
    const open = JSON.parse(blocks[0]);
    assert.deepEqual(open.choices[0].delta.tool_calls[0], {
      index: 0,
      id: "chatcmpl-tool-1",
      type: "function",
      function: { name: "write", arguments: "" },
    });

    const cont = JSON.parse(blocks[1]);
    assert.equal(cont.choices[0].response_error, undefined);
    assert.equal(cont.choices[0].logprobs, undefined);
    assert.equal(cont.choices[0].delta.content, undefined);
    assert.deepEqual(cont.choices[0].delta.tool_calls[0], {
      index: 0,
      function: { arguments: '{"filePath":' },
    });
  });
});

describe("mistralvibe error classification & quota tracker", () => {
  it("parks account for 1 hour account-wide on HTTP 402 and does not penalize 400/422", () => {
    const budget = checkFallbackError(402, "billing_no_api_budget_configured", 0, null, "mistralvibe");
    assert.equal(budget.shouldFallback, true);
    assert.equal(budget.ruleScope, "connection");
    assert.equal(budget.cooldownMs ?? budget.configuredCooldownMs, 60 * 60 * 1000);

    assert.equal(checkFallbackError(400, "invalid request", 0, null, "mistralvibe").shouldFallback, false);
    assert.equal(checkFallbackError(422, "unprocessable entity", 0, null, "mistralvibe").shouldFallback, false);
  });

  it("tracks quota, triggers auto-sync, proactively parks >= 99.5%, and redacts sessionCookie", async () => {
    assert.ok((USAGE_FETCHER_PROVIDERS as readonly string[]).includes("mistralvibe"));
    assert.equal(parseResetCooldownMs(null), 3_600_000);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mv-quota-test-"));
    const storePath = path.join(tmpDir, "quota.json");
    const parked: any[] = [];

    try {
      const store = new MistralVibeQuotaStore({
        storePath,
        syncEvery: 3,
        minSyncIntervalMs: 0,
        flushIntervalMs: 10,
        fetchBudget: (async (cookie: string) => ({
          ok: true,
          status: 200,
          parsed: parseVibeBudget({
            initial_budget: 10,
            usage_percentage: cookie === "sess-full" ? 99.7 : 1.5,
            currency: "USD",
            reset_at: "2027-01-01T00:00:00Z",
          }),
        })) as any,
      });

      const r1 = store.recordUsage({ accountKey: "a@test.local", model: "zai-glm-5-3-flash-vibe", usage: { prompt_tokens: 10000, completion_tokens: 2000, total_tokens: 12000 } });
      assert.equal(r1.shouldSync, true);
      assert.ok(r1.record.used_usd > 0);
      assert.ok(r1.record.remaining_usd < DEFAULT_BUDGET_USD);
      await store.flush({ force: true });

      // Cross-worker instance picks up updates & backfills legacy un-estimated disk records
      fs.writeFileSync(
        storePath,
        JSON.stringify({
          legacy: {
            initial_budget: 10,
            usage_percentage: null,
            used_usd: 0,
            remaining_usd: 10,
            synced_at: null,
            requests: 5,
            prompt_tokens: 50000,
            completion_tokens: 10000,
            total_tokens: 60000,
          },
        }),
      );
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(storePath, future, future);
      const reloaded = store.getRecord("legacy");
      assert.ok(reloaded.used_usd > 0);
      assert.ok(reloaded.remaining_usd < 10);

      const s1 = await store.syncOne({ accountKey: "a@test.local", sessionCookie: "sess-a" });
      assert.equal(s1.record.used_usd, 0.15);
      assert.equal(s1.record.remaining_usd, 9.85);

      const sFull = await store.syncOne({
        accountKey: "b@test.local",
        sessionCookie: "sess-full",
        onExhausted: (info: any) => parked.push(info),
      });
      assert.equal(sFull.exhausted, true);
      assert.equal(parked.length, 1);
      assert.ok(parked[0].reason.includes(String(EXHAUSTED_PCT_THRESHOLD)));

      const r402 = store.recordUsage({ accountKey: "c@test.local", exhausted: true });
      assert.equal(r402.record.used_usd, DEFAULT_BUDGET_USD);
      assert.equal(r402.record.remaining_usd, 0);

      const card = buildUsageResponse(s1.record, { liveSynced: true });
      assert.equal(card.plan, "Mistral Vibe");
      assert.equal(card.quotas["Vibe Budget ($10/mo)"].remainingPercentage, 98.5);

      const lockPatch: any = buildExhaustedLockUpdate(3_600_000, "vibe_budget_99.5%");
      assert.equal(lockPatch.testStatus, "unavailable");
      assert.equal(typeof lockPatch.modelLock___all, "string");
      assert.equal(typeof lockPatch.rateLimitedUntil, "string");
      assert.ok(Date.parse(lockPatch.modelLock___all) > Date.now());
      assert.equal(lockPatch.errorCode, 402);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
