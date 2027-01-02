import test from 'node:test';
import assert from 'node:assert/strict';
import { writeChatResponse, writeResponsesResponse } from '../src/openai-response-writers.mjs';
import { safeNativeEvidence } from '../src/gateway/native-evidence.mjs';
import { createMcpToolHandlers } from '../extensions/mcp/tools.js';
import { createDirectOpenAiBridge } from '../extensions/mcp/direct-bridge.js';
import { normalizeMediaParts } from '../extensions/opencode/media.js';
import { createToolCodec } from '../extensions/pi/transcript.js';
import { handleSearch } from '../extensions/cli/commands-text.js';
import { parseCommandArgs } from '../extensions/cli/cli-args.js';
import { ACCOUNT_APP_I18N, ACCOUNT_APP_LOCALES } from '../extensions/mcp/account-app.js';
import {
  buildTextFrame,
  makeMockAuthManager,
  makeMockOpenTurn,
  rawHttpRequest,
  successTurn,
} from './helpers/mcp-direct-bridge-helpers.mjs';
import {
  createAccountAppDomHarness,
  createTempDir,
} from './helpers/mcp-extension-helpers.mjs';
import { fixture as createAdminStaticFixture } from './helpers/admin-v2-static-helpers.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';

test('Direct-OAuth MCP ask_gemini disables unused continuation capture so post-complete streams finish without 15s stall while preserving conversation cleanup', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-no-continuation-stall-');
  const deletedConversations = [];
  let streamCancelled = false;

  // Simulate an upstream HTTP/2 stream that emits a complete 1003 frame (with conversationId)
  // and then keeps the stream open without sending a 1014 continuation frame or stream end.
  // With captureContinuation: false, NativeDirectProvider closes after postCompleteGraceMs (2s)
  // instead of waiting postCompleteContinuationWaitMs (15s).
  const openTurn = () => ({
    events: {
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'frame',
          bytes: buildTextFrame('Fast single-shot answer', {
            mode: 3,
            thinking: 2,
            conversationId: 'conv-fast-cleanup-1',
          }),
        };
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 20_000);
          timer.unref?.();
        });
      },
    },
    cancel() {
      streamCancelled = true;
    },
  });

  const authManager = makeMockAuthManager({ signedIn: true, tier: 'pro' });
  const handlers = createMcpToolHandlers({
    authManager,
    openTurn,
    deleteConversation: async (_token, convId) => {
      deletedConversations.push(convId);
      return { ok: true };
    },
    env: { HOME: tmpDir },
  });

  const startedAt = Date.now();
  const res = await handlers.callTool('ask_gemini', {
    prompt: 'Verify fast completion without 1014 frame',
    model: 'gemini-neon',
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /Fast single-shot answer/);
  assert.equal(streamCancelled, true);
  assert.ok(elapsedMs < 6_000, `expected postCompleteGraceMs (~2s), got ${elapsedMs}ms`);

  // Trigger a second turn so request-triggered auto-cleanup sweeps the enqueued conversationId.
  await handlers.callTool('ask_gemini', {
    prompt: 'Second turn triggers auto-cleanup sweep',
    model: 'gemini-auto',
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(deletedConversations.includes('conv-fast-cleanup-1'));
});

test('#83 grounding_verified parity across writeChatResponse, writeResponsesResponse, stdio MCP, and CLI search --json', async () => {
  const captureHeaders = (writer, nativeSearch) => {
    const headers = {};
    const fakeRes = {
      writeHead(_status, h) {
        Object.assign(headers, h);
      },
      end() {},
    };
    writer(fakeRes, {
      id: 'resp-1',
      model: 'gemini-auto',
      content: 'Grounded answer',
      calls: [],
      annotations: [],
      nativeSearch,
      usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7, estimated: true },
    });
    return headers;
  };

  for (const verified of [true, false]) {
    const ns = { provider: 'gemini', mode: 'auto', grounding_verified: verified, googleToolReported: verified, sources: [] };
    const chatHeaders = captureHeaders(writeChatResponse, ns);
    const respHeaders = captureHeaders(writeResponsesResponse, ns);
    assert.equal(chatHeaders['X-Gemini-Grounding-Verified'], String(verified));
    assert.equal(respHeaders['X-Gemini-Grounding-Verified'], String(verified));
  }
  const nonSearchHeaders = captureHeaders(writeChatResponse, undefined);
  assert.equal(nonSearchHeaders['X-Gemini-Grounding-Verified'], undefined);

  // CLI `gemini-app search --json` forwards grounding_verified and native_search metadata.
  let cliStdout = '';
  const parsed = parseCommandArgs('search', ['--json', 'Node.js HTTP/2 keepalive']);
  const fakeHandlers = {
    async runGeminiSearch() {
      return {
        content: 'Answer body',
        model: 'gemini-auto',
        annotations: [],
        incomplete: false,
        nativeSearch: {
          provider: 'gemini',
          mode: 'auto',
          grounding_verified: false,
          googleToolReported: false,
          sources: [],
        },
      };
    },
  };
  const exitCode = await handleSearch({
    parsed,
    stdinText: '',
    handlers: fakeHandlers,
    stdout: { write: (s) => { cliStdout += s; } },
  });
  assert.equal(exitCode, 0);
  const cliPayload = JSON.parse(cliStdout);
  assert.equal(cliPayload.ok, true);
  assert.equal(cliPayload.grounding_verified, false);
  assert.equal(cliPayload.native_search?.grounding_verified, false);
});

test('#93 OpenCode normalizeMediaParts converts inline Office and UTF-8 document data URLs inside image_url to file parts', () => {
  const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const mdMime = 'text/markdown';
  const pngMime = 'image/png';
  const body = {
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:${docxMime};base64,UEsDBAoAAAAAA==` } },
          { type: 'image_url', image_url: { url: `data:${xlsxMime};base64,UEsDBAoAAAAAA==` } },
          { type: 'image_url', image_url: { url: `data:${mdMime};base64,IyBIZWxsbw==` } },
          { type: 'file', file: { file_data: `data:${pngMime};base64,iVBORw0KGgo=` } },
        ],
      },
    ],
  };
  normalizeMediaParts(body);
  const parts = body.messages[0].content;
  assert.deepEqual(parts[0], { type: 'file', file: { file_data: `data:${docxMime};base64,UEsDBAoAAAAAA==` } });
  assert.deepEqual(parts[1], { type: 'file', file: { file_data: `data:${xlsxMime};base64,UEsDBAoAAAAAA==` } });
  assert.deepEqual(parts[2], { type: 'file', file: { file_data: `data:${mdMime};base64,IyBIZWxsbw==` } });
  assert.deepEqual(parts[3], { type: 'image_url', image_url: { url: `data:${pngMime};base64,iVBORw0KGgo=` } });
});

test('#95 Pi/OpenClaw createToolCodec compacts oversized tool_call IDs via normalizeToolCallId before deduplication', () => {
  const codec = createToolCodec();
  const sharedPrefix = 'call_' + 'x'.repeat(260);
  const idA = `${sharedPrefix}_alpha`;
  const idB = `${sharedPrefix}_beta`;

  const encA = codec.encodeAssistantToolCallId(idA);
  const encB = codec.encodeAssistantToolCallId(idB);
  const encADup = codec.encodeAssistantToolCallId(idA);

  assert.ok(encA.length <= 256);
  assert.ok(encB.length <= 256);
  assert.ok(encADup.length <= 256);
  assert.notEqual(encA, encB, 'distinct oversized IDs sharing a >256 prefix must map to distinct compacted IDs');
  assert.notEqual(encA, encADup, 'repeated identical raw IDs must still receive distinct wire IDs');
  assert.equal(codec.decodeToolCallId(encA), idA);
  assert.equal(codec.decodeToolCallId(encB), idB);
});

test('#86 & #100 Direct Bridge recovers pre-commit empty turns and exposes error.native_tool_report_reason on 422', async (t) => {
  const authManager = makeMockAuthManager({ signedIn: true, tier: 'pro' });
  const config = {
    version: 1,
    bridgeId: 'bridge-id-parity-test-1234567890',
    port: 0,
    apiKey: 'gab_test_parity_api_key_0002',
  };

  let mode = 'recover_empty';
  let toolRetryAttempt = 0;
  const emptyVerifiedFrame = buildTextFrame('', { mode: 3, thinking: 2 });
  const malformedToolFrame = buildTextFrame('```tool_call\n{"name":"echo","arguments":{bad json}}\n```', {
    mode: 3,
    thinking: 2,
  });
  const validToolFrame = buildTextFrame('```tool_call\n{"name":"echo","arguments":{"msg":"fixed"}}\n```', {
    mode: 3,
    thinking: 2,
  });
  // Field 6 statusUpdate with non-allowlisted tool id (triggers UNSUPPORTED_NATIVE_TOOL_REPORT / unexpected_tool)
  const badToolReportFrame = m(
    1003,
    m(1, m(6, m(2, Buffer.concat([m(1, Buffer.from('data_analysis_tool')), v(3, 1)])))),
  );

  const openTurn = makeMockOpenTurn((_token, _opts, callIndex) => {
    if (mode === 'recover_empty') {
      if (callIndex === 1) {
        return {
          events: {
            async *[Symbol.asyncIterator]() {
              yield { type: 'frame', bytes: emptyVerifiedFrame };
              yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            },
          },
          cancel() {},
        };
      }
      return successTurn({ text: 'Recovered on attempt 2' });
    }
    if (mode === 'recover_malformed_tool') {
      toolRetryAttempt++;
      const frame = toolRetryAttempt === 1 ? malformedToolFrame : validToolFrame;
      return {
        events: {
          async *[Symbol.asyncIterator]() {
            yield { type: 'frame', bytes: frame };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          },
        },
        cancel() {},
      };
    }
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: 'frame', bytes: badToolReportFrame };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  });

  const bridge = createDirectOpenAiBridge({
    authManager,
    config,
    version: '1.26.1',
    openTurn,
  });
  const { port } = await bridge.start();
  t.after(() => bridge.stop());
  const headers = { Authorization: `Bearer ${config.apiKey}` };

  // 1. Pre-commit empty turn automatically retries and succeeds on attempt 2.
  const okRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers,
    body: {
      model: 'gemini-neon',
      messages: [{ role: 'user', content: 'Say hi' }],
    },
  });
  assert.equal(okRes.status, 200);
  assert.equal(openTurn.calls.length, 2, 'Direct Bridge must retry pre-commit verified empty turn once');
  assert.equal(okRes.json?.choices?.[0]?.message?.content, 'Recovered on attempt 2');

  // 2. Malformed tool_call JSON retry forwards recoveryCode/recoveryReason through continuationProviderOptions,
  // injecting `[Gateway automatic recovery:` guidance into attempt 2's wire prompt.
  mode = 'recover_malformed_tool';
  const beforeToolCalls = openTurn.calls.length;
  const toolRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers,
    body: {
      model: 'gemini-neon',
      messages: [{ role: 'user', content: 'Call echo' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'echo',
            parameters: {
              type: 'object',
              properties: { msg: { type: 'string' } },
              required: ['msg'],
              additionalProperties: false,
            },
          },
        },
      ],
    },
  });
  assert.equal(toolRes.status, 200);
  assert.equal(openTurn.calls.length - beforeToolCalls, 2);
  const retryWireText = Buffer.isBuffer(openTurn.calls.at(-1)?.options?.clientGenerate)
    ? openTurn.calls.at(-1).options.clientGenerate.toString('utf8')
    : JSON.stringify(openTurn.calls.at(-1)?.options ?? {});
  assert.match(retryWireText, /\[Gateway automatic recovery:/, 'attempt 2 must carry toolRecoveryInstruction');
  assert.equal(toolRes.json?.choices?.[0]?.message?.tool_calls?.[0]?.function?.name, 'echo');

  // 3. Disallowed native tool report returns 422 with native_tool_report_reason + X-Should-Retry: false without retrying.
  mode = 'bad_tool_report';
  const beforeCalls = openTurn.calls.length;
  const errRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers,
    body: {
      model: 'gemini-neon',
      messages: [{ role: 'user', content: 'Trigger bad tool report' }],
    },
  });
  assert.equal(errRes.status, 422);
  assert.equal(errRes.headers['x-should-retry'], 'false');
  assert.equal(errRes.json?.error?.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(errRes.json?.error?.native_tool_report_reason, 'unexpected_tool');
  assert.equal(openTurn.calls.length - beforeCalls, 1);
});

test('#103 safeNativeEvidence preserves bounded pingAckCount alongside pingSentCount', () => {
  const ev = safeNativeEvidence({
    phase: 'read',
    http2ResetCode: 8,
    pingSentCount: 4,
    pingAckCount: 3,
    lastApplicationDataAgoMs: 16_200,
    transportElapsedMs: 61_500,
  });
  assert.equal(ev?.pingSentCount, 4);
  assert.equal(ev?.pingAckCount, 3);

  const outOfRange = safeNativeEvidence({
    phase: 'read',
    pingSentCount: 1,
    pingAckCount: -1,
  });
  assert.equal(outOfRange?.pingSentCount, 1);
  assert.equal(outOfRange?.pingAckCount, undefined);
});

test('Live Demo STATIC_DEMO star prompt, interactive Demo watermark lock-off, and MCP App GitHub ★ button', async (t) => {
  // 1. ?demo=1 hides star prompt banner, while GitHub Pages STATIC_DEMO shows it and persists dismissal.
  const queryDemo = createAdminStaticFixture(true);
  queryDemo.S.overview = queryDemo.makeDemo();
  queryDemo.S.accounts = queryDemo.S.overview.accounts;
  assert.equal(queryDemo.STATIC_DEMO, false);
  assert.equal(queryDemo.shouldShowStarPrompt(), false);

  const pagesDemo = createAdminStaticFixture(false, () => { throw new Error('Unexpected network'); }, { staticDemoMeta: true });
  pagesDemo.S.authenticated = true;
  pagesDemo.S.overview = pagesDemo.makeDemo();
  pagesDemo.S.accounts = pagesDemo.S.overview.accounts;
  assert.equal(pagesDemo.STATIC_DEMO, true);
  assert.equal(pagesDemo.DEMO, true);
  assert.equal(pagesDemo.shouldShowStarPrompt(), true);
  pagesDemo.dismissStarPrompt();
  assert.equal(pagesDemo.shouldShowStarPrompt(), false);

  // 2. Demo mode supports interactive simulated Watermark batch lock-off (1 unset + 1 on -> both verified false) with zero network fetches.
  assert.equal(pagesDemo.watermarkChecks.get('acct_primary')?.enabled, false);
  assert.equal(pagesDemo.watermarkChecks.get('acct_secondary')?.enabled, null);
  assert.equal(pagesDemo.watermarkChecks.get('acct_reserve')?.enabled, true);

  await pagesDemo.runWatermarkBatchOff(['acct_secondary', 'acct_reserve']);
  assert.equal(pagesDemo.watermarkChecks.get('acct_secondary')?.enabled, false);
  assert.equal(pagesDemo.watermarkChecks.get('acct_reserve')?.enabled, false);

  // Subsequent /overview refresh via demoApi preserves updated Demo watermark state.
  const refreshedOverview = await pagesDemo.api('/overview');
  const sec = refreshedOverview.accounts.find((a) => a.id === 'acct_secondary');
  const resv = refreshedOverview.accounts.find((a) => a.id === 'acct_reserve');
  assert.equal(sec?.demoWatermark, false);
  assert.equal(resv?.demoWatermark, false);
  assert.equal(pagesDemo.watermarkChecks.get('acct_secondary')?.enabled, false);
  assert.equal(pagesDemo.watermarkChecks.get('acct_reserve')?.enabled, false);

  // 3. MCP App renders accessible GitHub ★ header button in all 3 locales and invokes ui/open-link.
  for (const locale of ACCOUNT_APP_LOCALES) {
    assert.match(ACCOUNT_APP_I18N.githubStarAriaLabel[locale], /GitHub/, `WCAG 2.5.3 Label-in-Name for ${locale}`);
  }
  const h = createAccountAppDomHarness(t);
  h.sendNotification('ui/notifications/tool-result', { structuredContent: { signedIn: false } });
  await new Promise((r) => setTimeout(r, 20));
  const ghBtn = h.rootEl.querySelector('[data-role="github-star-btn"]');
  assert.ok(ghBtn, 'MCP App header must render [data-role="github-star-btn"]');
  assert.match(ghBtn.getAttribute('aria-label') || '', /GitHub/);
  await ghBtn.trigger('click');
  await new Promise((r) => setTimeout(r, 20));
  const openCalls = h.posted.filter((p) => p.method === 'ui/open-link');
  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0].params?.url, 'https://github.com/ShawTim/gemini-app2api');
});
