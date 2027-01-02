import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeDirectProvider } from '../src/native-provider.mjs';
import { runNativeToolTurn } from '../src/gateway/native-search-diagnostic.mjs';
import { automaticRecoveryKind } from '../src/gateway/automatic-recovery.mjs';
import { normalizeToolCallId } from '../src/prompt-tool-schema.mjs';
import { writeChatResponse, writeResponsesResponse } from '../src/openai-response-writers.mjs';
import { safeNativeEvidence } from '../src/gateway/native-evidence.mjs';
import { createMcpToolHandlers } from '../extensions/mcp/tools.js';
import { createDirectOpenAiBridge } from '../extensions/mcp/direct-bridge.js';
import { normalizeMediaParts } from '../extensions/opencode/media.js';
import { makeStreamHandler } from './helpers/pi-extension-helpers.mjs';
import { frame as buildSearchFrame } from './helpers/native-search-helpers.mjs';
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
  let turnCount = 0;
  const openTurn = () => {
    const currentTurn = ++turnCount;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'frame',
            bytes: buildTextFrame('Fast single-shot answer', {
              mode: 3,
              thinking: 2,
              conversationId: `conv-fast-cleanup-${currentTurn}`,
            }),
          };
          if (currentTurn > 1) {
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 20_000);
            timer.unref?.();
          });
        },
      },
      cancel() {
        streamCancelled = true;
      },
    };
  };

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

  // Real stdio MCP `gemini_search` handler emits `_meta.grounding_verified: true` when Google final invocation is observed.
  const googleSearchEvent = buildSearchFrame({
    text: 'Live search answer',
    tool: 'google',
    complete: true,
    mode: 3,
  });
  const mcpHandlers = createMcpToolHandlers({
    authManager: makeMockAuthManager({ signedIn: true, tier: 'pro' }),
    openTurn: () => ({
      events: {
        async *[Symbol.asyncIterator]() {
          yield googleSearchEvent;
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    }),
  });
  const mcpSearchRes = await mcpHandlers.callTool('gemini_search', { query: 'HTTP/2 RFC 9113' });
  assert.equal(mcpSearchRes.isError, undefined);
  assert.equal(mcpSearchRes._meta?.grounding_verified, true);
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

test('#95 Pi/OpenClaw createToolCodec compacts oversized tool_call IDs via normalizeToolCallId and rejects invalid IDs', () => {
  const codec = createToolCodec();
  const sharedPrefix = 'call_' + 'x'.repeat(260);
  const idA = `${sharedPrefix}_alpha`;
  const idB = `${sharedPrefix}_beta`;

  const encA = codec.encodeAssistantToolCallId(idA);
  const encB = codec.encodeAssistantToolCallId(idB);
  const encADup = codec.encodeAssistantToolCallId(idA);

  assert.equal(encA, normalizeToolCallId(idA), 'first occurrence must equal canonical call_ext_<24hex>');
  assert.equal(encB, normalizeToolCallId(idB));
  assert.match(encA, /^call_ext_[0-9a-f]{24}$/);
  assert.notEqual(encA, encB, 'distinct oversized IDs sharing a >256 prefix must map to distinct compacted IDs');
  assert.notEqual(encA, encADup, 'repeated identical raw IDs must still receive distinct wire IDs');
  assert.equal(codec.decodeToolCallId(encA), idA);
  assert.equal(codec.decodeToolCallId(encB), idB);

  // Oversized (> 65,536 bytes), control-char, and whitespace-only IDs fail closed via normalizeToolCallId.
  for (const invalidId of ['x'.repeat(65_537), 'call_\x00_bad', '   ']) {
    assert.throws(
      () => codec.encodeAssistantToolCallId(invalidId),
      (err) => err?.code === 'INVALID_TOOL_CALL_ID',
    );
  }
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
    env: {},
    version: '1.26.1',
    keepaliveHeadersDelayMs: 5,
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

  // 4. Post-keepalive SSE (HTTP 200 already flushed via comment keepalive) preserves native_tool_report_reason on Chat & Responses error frames.
  mode = 'bad_tool_report_delayed';
  const delayedBadTurn = () => ({
    events: {
      async *[Symbol.asyncIterator]() {
        await new Promise((r) => setTimeout(r, 25));
        yield { type: 'frame', bytes: badToolReportFrame };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      },
    },
    cancel() {},
  });
  const sseBridge = createDirectOpenAiBridge({
    authManager,
    config: { ...config, bridgeId: 'bridge-sse-parity' },
    env: {},
    version: '1.26.1',
    keepaliveHeadersDelayMs: 5,
    openTurn: makeMockOpenTurn(delayedBadTurn),
  });
  const { port: ssePort } = await sseBridge.start();
  t.after(() => sseBridge.stop());

  const chatSseRes = await rawHttpRequest({
    port: ssePort,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers,
    body: {
      model: 'gemini-neon',
      stream: true,
      messages: [{ role: 'user', content: 'Trigger post-keepalive bad tool report' }],
    },
  });
  assert.equal(chatSseRes.status, 200);
  assert.match(chatSseRes.text, /"code":"UNSUPPORTED_NATIVE_TOOL_REPORT"/);
  assert.match(chatSseRes.text, /"native_tool_report_reason":"unexpected_tool"/);
});

test('Direct Bridge revalidates account epoch before automatic recovery: blocks logout/account-switch replay and permits same-account token rotation', async (t) => {
  const emptyVerifiedFrame = buildTextFrame('', { mode: 3, thinking: 2 });
  let mutationDuringAttempt1 = 'logout';

  const authManager = makeMockAuthManager({
    signedIn: true,
    tier: 'pro',
    accountEpoch: 1,
    accessToken: 'tok-epoch1-initial',
    onGetValidCredential: async (opts, state) => {
      if (!state.signedIn) {
        throw Object.assign(new Error('Signed out'), { code: 'OAUTH_LOGGED_OUT', status: 401 });
      }
      if (opts?.expectedAccountEpoch !== undefined && state.accountEpoch !== opts.expectedAccountEpoch) {
        throw Object.assign(new Error('Account changed'), { code: 'OAUTH_ACCOUNT_CHANGED', status: 401 });
      }
      return {
        access: state.accessToken,
        subscriptionTier: state.tier,
        subscriptionRpc: state.subscriptionRpc,
        accountEpoch: state.accountEpoch,
      };
    },
  });

  const dispatches = [];
  const openTurn = (token) => {
    dispatches.push(token);
    if (dispatches.length === 1) {
      if (mutationDuringAttempt1 === 'logout') {
        authManager.state.signedIn = false;
        authManager.state.accountEpoch = 2;
      } else if (mutationDuringAttempt1 === 'switch_account') {
        authManager.state.accountEpoch = 2;
        authManager.state.accessToken = 'tok-epoch2-other-user';
      } else if (mutationDuringAttempt1 === 'rotate_same_account') {
        authManager.state.accessToken = 'tok-epoch1-rotated';
      }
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
    return successTurn({ text: 'Recovered with rotated token' });
  };

  const config = {
    version: 1,
    bridgeId: 'bridge-logout-race-test',
    port: 0,
    apiKey: 'gab_test_logout_race_key',
  };
  const bridge = createDirectOpenAiBridge({
    authManager,
    config,
    env: {},
    version: '1.26.1',
    openTurn,
  });
  const { port } = await bridge.start();
  t.after(() => bridge.stop());
  const headers = { Authorization: `Bearer ${config.apiKey}` };
  const body = { model: 'gemini-neon', messages: [{ role: 'user', content: 'Test replay safety' }] };

  // Case 1: Logout during attempt 1 -> 401 OAUTH_LOGGED_OUT, zero replay dispatches.
  const logoutRes = await rawHttpRequest({ port, method: 'POST', reqPath: '/v1/chat/completions', headers, body });
  assert.equal(logoutRes.status, 401);
  assert.equal(logoutRes.json?.error?.code, 'OAUTH_LOGGED_OUT');
  assert.equal(dispatches.length, 1);

  // Case 2: Account switch during attempt 1 -> 401 OAUTH_ACCOUNT_CHANGED, zero replay dispatches.
  dispatches.length = 0;
  authManager.state.signedIn = true;
  authManager.state.accountEpoch = 1;
  authManager.state.accessToken = 'tok-epoch1-initial';
  mutationDuringAttempt1 = 'switch_account';
  const switchRes = await rawHttpRequest({ port, method: 'POST', reqPath: '/v1/chat/completions', headers, body });
  assert.equal(switchRes.status, 401);
  assert.equal(switchRes.json?.error?.code, 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(dispatches.length, 1);

  // Case 3: Same-account token rotation during attempt 1 -> recovery proceeds using rotated token.
  dispatches.length = 0;
  authManager.state.signedIn = true;
  authManager.state.accountEpoch = 1;
  authManager.state.accessToken = 'tok-epoch1-initial';
  mutationDuringAttempt1 = 'rotate_same_account';
  const rotatedRes = await rawHttpRequest({ port, method: 'POST', reqPath: '/v1/chat/completions', headers, body });
  assert.equal(rotatedRes.status, 200);
  assert.deepEqual(dispatches, ['tok-epoch1-initial', 'tok-epoch1-rotated']);
});

test('#100 Native Search forwards preProgressTimeoutMs and Pi retry deadline rejects expired post-auth retry budgets', async () => {
  // 1. Native Search zero-progress stall triggers preProgressTimeoutMs (30ms) well before 500ms turn timeout,
  // preserving hadGenerationProgress: false for transport recovery classification.
  const provider = new NativeDirectProvider(
    { getValidAccessToken: async () => 'tok-search-watchdog' },
    {
      openTurn: (_tok, opts) => ({
        events: {
          async *[Symbol.asyncIterator]() {
            await new Promise((_, reject) => {
              opts.signal?.addEventListener(
                'abort',
                () => reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })),
                { once: true },
              );
            });
          },
        },
        cancel() {},
      }),
      nativeToolRunner: runNativeToolTurn,
      allowAutoModel: true,
      timeoutMs: 500,
    },
  );
  const searchStarted = Date.now();
  let searchErr = null;
  try {
    await provider.runTurn(
      'acc-search',
      { model: 'gemini-auto', native_search: true, messages: [{ role: 'user', content: 'Test silent search stall' }] },
      () => {},
      { timeoutMs: 500, preProgressTimeoutMs: 30 },
    );
  } catch (err) {
    searchErr = err;
  }
  const searchElapsed = Date.now() - searchStarted;
  assert.equal(searchErr?.code, 'NATIVE_TURN_TIMEOUT');
  assert.equal(searchErr?.hadGenerationProgress, false);
  assert.equal(automaticRecoveryKind(searchErr, 'gemini-auto', { allowAutoModel: true }), 'transport');
  assert.ok(searchElapsed < 250, `expected ~30ms watchdog abort, got ${searchElapsed}ms`);

  // 2. Pi stream handler rejects retry before 2nd provider dispatch if async credential resolution exhausts timeoutMs.
  const emptyVerifiedFrame = buildTextFrame('', { mode: 3, thinking: 2 });
  let authCalls = 0;
  let piDispatches = 0;
  const { stream: streamFn } = makeStreamHandler({
    timeoutMs: 1_100,
    resolveAccessToken: async () => {
      authCalls++;
      if (authCalls >= 2) {
        await new Promise((r) => setTimeout(r, 1_150));
      }
      return 'pi-tok-deadline';
    },
    openTurn: () => {
      piDispatches++;
      return {
        events: {
          async *[Symbol.asyncIterator]() {
            yield { type: 'frame', bytes: emptyVerifiedFrame };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          },
        },
        cancel() {},
      };
    },
  });
  const events = [];
  const stream = streamFn(
    { id: 'gemini-neon', provider: 'gemini-app', api: 'gemini-app-api' },
    { messages: [{ role: 'user', content: 'Hi', timestamp: 1 }] },
    {},
  );
  for await (const ev of stream) events.push(ev);
  assert.equal(piDispatches, 1, 'expired retry budget must abort before dispatching a 2nd upstream turn');
  assert.equal(events.at(-1)?.type, 'error');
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
