import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeChatRequest,
  buildCanonicalPrompt,
  hasNativeToolInput,
  collectOpenAiIgnoredParameters,
  buildIgnoredParameterHeaders,
} from "../src/openai-contract.mjs";
import { normalizeResponsesRequest } from "../src/openai-responses-contract.mjs";
import {
  citationMsg,
  webSourceMsg,
  frame,
  end,
  setupNativeSearchGateway,
} from "./helpers/native-search-helpers.mjs";

test("Chat web_search_options maps to canonical native_search: true and preserves canonical equivalence", () => {
  const viaNative = normalizeChatRequest({
    messages: [{ role: "user", content: "latest news" }],
    native_search: true,
  });
  const viaCompat = normalizeChatRequest({
    messages: [{ role: "user", content: "latest news" }],
    web_search_options: {},
  });
  assert.equal(viaCompat.model, "gemini-auto");
  assert.equal(viaCompat.native_search, true);
  assert.deepEqual(viaCompat, viaNative);
  assert.deepEqual(buildCanonicalPrompt(viaCompat), buildCanonicalPrompt(viaNative));
  assert.equal(collectOpenAiIgnoredParameters(viaCompat).ignoredParameters.length, 0);

  // null is an inert no-op (ordinary turn, default gemini-neon, allowed alongside native_search: true)
  const nullOpt = normalizeChatRequest({
    messages: [{ role: "user", content: "plain" }],
    web_search_options: null,
  });
  assert.equal(nullOpt.model, "gemini-neon");
  assert.equal(nullOpt.native_search, undefined);
  assert.equal(hasNativeToolInput({ web_search_options: null }), false);
  assert.equal(hasNativeToolInput({ web_search_options: {} }), true);

  const nullWithExplicit = normalizeChatRequest({
    messages: [{ role: "user", content: "latest news" }],
    native_search: true,
    web_search_options: null,
  });
  assert.equal(nullWithExplicit.native_search, true);

  // Advisory search_context_size is disclosed via X-Gemini-Ignored-Parameters without X-Gemini-Token-Limit
  for (const size of ["low", "medium", "high"]) {
    const sized = normalizeChatRequest({
      model: "gemini-neon",
      messages: [{ role: "user", content: "latest news" }],
      web_search_options: { search_context_size: size, user_location: null },
    });
    assert.equal(sized.model, "gemini-auto");
    assert.equal(sized.native_search, true);
    const info = collectOpenAiIgnoredParameters(sized);
    assert.deepEqual(info.ignoredTokenParameters, []);
    assert.deepEqual(info.ignoredParameters, ["web_search_options.search_context_size"]);
    assert.deepEqual(buildIgnoredParameterHeaders(info), {
      "X-Gemini-Ignored-Parameters": "web_search_options.search_context_size",
    });
  }

  // Combined max_tokens + search_context_size emits both headers
  const both = normalizeChatRequest({
    messages: [{ role: "user", content: "latest news" }],
    max_tokens: 100,
    web_search_options: { search_context_size: "medium" },
  });
  assert.deepEqual(buildIgnoredParameterHeaders(collectOpenAiIgnoredParameters(both)), {
    "X-Gemini-Token-Limit": "not-enforced",
    "X-Gemini-Ignored-Parameters": "max_tokens, web_search_options.search_context_size",
  });
});

test("Chat web_search_options rejects unsupported sub-fields, non-objects, Chat web_search tools, and conflicts", () => {
  const cases = [
    { web_search_options: true },
    { web_search_options: "medium" },
    { web_search_options: [] },
    { web_search_options: { search_context_size: "ultra" } },
    { web_search_options: { user_location: { type: "approximate", country: "US" } } },
    { web_search_options: { filters: { allowed_domains: ["example.com"] } } },
    { web_search_options: {}, native_search: false },
    { web_search_options: {}, native_search: true },
    { web_search_options: {}, native_search: "auto" },
    { web_search_options: {}, native_youtube: true },
    { web_search_options: {}, model: "gemini-carbon" },
    { web_search_options: {}, model: "gemini-auto", thinking_level: 3 },
    { web_search_options: {}, response_format: { type: "json_object" } },
    { web_search_options: {}, parallel_tool_calls: false },
    { web_search_options: {}, tools: [{ type: "function", function: { name: "f" } }] },
    { tools: [{ type: "web_search" }] },
    { tools: [{ type: "web_search_preview" }] },
  ];
  for (const extra of cases) {
    assert.throws(
      () => normalizeChatRequest({ messages: [{ role: "user", content: "q" }], ...extra }),
      (err) => err?.status === 400 || err?.status === 422,
      `expected 4xx for ${JSON.stringify(extra)}`,
    );
  }
});

test("Responses standalone web_search* tools map tool_choice cleanly and enforce single-source-of-intent", () => {
  for (const type of [
    "web_search",
    "web_search_2025_08_26",
    "web_search_preview",
    "web_search_preview_2025_03_11",
  ]) {
    // Omitted / auto tool_choice -> native_search: "auto"
    const autoReq = normalizeResponsesRequest({
      input: "weather today",
      tools: [{ type, external_web_access: true, search_context_size: "medium" }],
    }).body;
    assert.equal(autoReq.model, "gemini-auto");
    assert.equal(autoReq.native_search, "auto");
    assert.deepEqual(autoReq.tools, []);
    assert.deepEqual(collectOpenAiIgnoredParameters(autoReq).ignoredParameters, [
      "tools.search_context_size",
    ]);

    // Forced tool_choice ("required" or { type }) -> native_search: true
    for (const tool_choice of ["required", { type }]) {
      const forced = normalizeResponsesRequest({
        input: "weather today",
        tools: [{ type }],
        tool_choice,
      }).body;
      assert.equal(forced.model, "gemini-auto");
      assert.equal(forced.native_search, true);
    }
  }

  // tool_choice: "none" disables search cleanly and drops search ignored headers
  const disabled = normalizeResponsesRequest({
    input: "summarize this",
    tools: [{ type: "web_search", search_context_size: "high" }],
    tool_choice: "none",
  }).body;
  assert.equal(disabled.model, "gemini-neon");
  assert.equal(disabled.native_search, undefined);
  assert.deepEqual(collectOpenAiIgnoredParameters(disabled).ignoredParameters, []);
});

test("Responses web_search* rejects unknown variants, unsupported sub-fields, mixed tools, namespaces, and conflicts", () => {
  const cases = [
    { tools: [{ type: "web_search_2099_01_01" }] },
    { tools: [{ type: "web_search" }, { type: "web_search_preview" }] },
    { tools: [{ type: "web_search" }, { type: "function", name: "x" }] },
    {
      tools: [
        {
          type: "namespace",
          name: "ns",
          description: "d",
          tools: [{ type: "web_search" }],
        },
      ],
    },
    { tools: [{ type: "web_search", user_location: { type: "approximate" } }] },
    { tools: [{ type: "web_search", filters: { allowed_domains: ["example.com"] } }] },
    { tools: [{ type: "web_search", external_web_access: false }] },
    { tools: [{ type: "web_search", search_context_size: "max" }] },
    { tools: [{ type: "web_search", unknown_opt: true }] },
    { tools: [{ type: "web_search" }], native_search: true },
    { tools: [{ type: "web_search" }], native_search: "auto" },
    { tools: [{ type: "web_search" }], native_search: false },
    { tools: [{ type: "web_search" }], native_search: true, tool_choice: "none" },
    { tools: [{ type: "web_search" }], tool_choice: { type: "web_search_preview" } },
    { tools: [{ type: "web_search" }], tool_choice: { type: "function", name: "x" } },
    { tools: [{ type: "web_search" }], tool_choice: { type: "web_search", extra: 1 } },
    { tools: [{ type: "web_search" }], native_youtube: true },
    { tools: [{ type: "web_search" }], model: "gemini-carbon" },
    { tools: [{ type: "web_search" }], model: "gemini-auto", thinking_level: 3 },
    { tools: [{ type: "web_search" }], parallel_tool_calls: false },
    { tools: [{ type: "web_search" }], text: { format: { type: "json_object" } } },
    { web_search_options: {} },
  ];
  for (const extra of cases) {
    assert.throws(
      () => normalizeResponsesRequest({ input: "q", ...extra }),
      (err) => err?.status === 400 || err?.status === 422,
      `expected 4xx for ${JSON.stringify(extra)}`,
    );
  }
});

test("HTTP Gateway end-to-end: Chat web_search_options and Responses web_search preserve headers, citations, auto fallback, and honest output", async (t) => {
  const f = await setupNativeSearchGateway(t, [
    frame({
      mode: 6,
      thinking: 1,
      text: "Latest release details from Example.",
      modelExtra: [
        citationMsg({ start: 0, end: 14, url: "https://example.org/release", title: "Example Release" }),
        webSourceMsg({ url: "https://example.org/release", sourceTitle: "Example Release" }),
      ],
      attribution: "Used auto model selection",
    }),
    end,
  ]);

  // 1. Chat web_search_options (JSON + SSE) with search_context_size
  for (const stream of [false, true]) {
    const res = await f.request("chat", {
      model: "gemini-neon",
      stream,
      messages: [{ role: "user", content: "latest release" }],
      web_search_options: { search_context_size: "medium" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-gemini-grounding-verified"), "true");
    assert.equal(res.headers.get("x-gemini-ignored-parameters"), "web_search_options.search_context_size");
    assert.equal(res.headers.get("x-gemini-token-limit"), null);
    const raw = await res.text();
    assert.match(raw, /"model":"gemini-auto"/);
    assert.match(raw, /"url_citation"/);
    assert.doesNotMatch(raw, /"web_search_call"/);
  }

  // 1b. Chat combined max_tokens + search_context_size (JSON + SSE) emits both headers
  for (const stream of [false, true]) {
    const res = await f.request("chat", {
      model: "gemini-neon",
      stream,
      max_tokens: 128,
      messages: [{ role: "user", content: "latest release" }],
      web_search_options: { search_context_size: "high" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-gemini-token-limit"), "not-enforced");
    assert.equal(res.headers.get("x-gemini-ignored-parameters"), "max_tokens, web_search_options.search_context_size");
    await res.text();
  }

  // 2. Responses web_search (JSON + SSE) with tool_choice: auto -> unsearched follow-up returns 200 with grounding_verified=false
  f.setEvents([frame({ mode: 6, thinking: 1, tool: null, attribution: "Used auto model selection" }), end]);
  for (const stream of [false, true]) {
    const res = await f.request("responses", {
      model: "gemini-neon",
      stream,
      input: "summarize our previous message",
      tools: [{ type: "web_search", search_context_size: "low" }],
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-gemini-grounding-verified"), "false");
    assert.equal(res.headers.get("x-gemini-ignored-parameters"), "tools.search_context_size");
    assert.equal(res.headers.get("x-gemini-token-limit"), null);
    const raw = await res.text();
    assert.match(raw, /"model":"gemini-auto"/);
    assert.doesNotMatch(raw, /"web_search_call"/);
  }

  // 3. Responses web_search forced via tool_choice (JSON + SSE) -> 502 NATIVE_SEARCH_NOT_OBSERVED before SSE commit
  for (const stream of [false, true]) {
    const unsearchedForced = await f.request("responses", {
      stream,
      input: "must search",
      tools: [{ type: "web_search" }],
      tool_choice: stream ? "required" : { type: "web_search" },
    });
    assert.equal(unsearchedForced.status, 502);
    assert.equal((await unsearchedForced.json()).error.code, "NATIVE_SEARCH_NOT_OBSERVED");
  }

  // 4. Rejections fail before transport
  const beforeSeen = f.seen.length;
  const bad = await f.request("responses", {
    input: "q",
    tools: [{ type: "web_search", user_location: { type: "approximate", country: "HK" } }],
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, "UNSUPPORTED_PARAMETER");
  assert.equal(f.seen.length, beforeSeen);
});
