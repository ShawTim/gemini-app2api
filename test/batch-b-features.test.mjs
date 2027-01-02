import test from 'node:test';
import assert from 'node:assert/strict';
import { formatGatewayClientEnv } from '../src/gateway/cli-env.mjs';
import { normalizeChatRequest } from '../src/openai-contract.mjs';
import { normalizeResponsesRequest } from '../src/openai-responses-contract.mjs';
import { normalizeAnthropicMessagesRequest } from '../src/anthropic-contract.mjs';
import { runMcpCli } from '../extensions/mcp/cli.js';
import { createDirectOpenAiBridge } from '../extensions/mcp/direct-bridge.js';
import {
  TINY_PNG,
  TINY_PNG_DATA_URL,
  SAMPLE_GG_DL_URL,
  makeFakeTurn,
  buildImageGenResponseFrame,
  installIsolatedMediaHome,
  setupMediaGateway,
} from './helpers/native-media-helpers.mjs';
import {
  buildTextFrame,
  makeMockAuthManager,
  rawHttpRequest,
} from './helpers/mcp-direct-bridge-helpers.mjs';
import { fixture as createAdminStaticFixture } from './helpers/admin-v2-static-helpers.mjs';

installIsolatedMediaHome();

test('POST /v1/images/edits supports zero-dep multipart/form-data (image & image[]), JSON, OpenAI model/quality aliases, and fail-closed mask/transparent checks', async (t) => {
  const uploadedBatches = [];
  const capturedTurns = [];

  const { gw, apiKey, base: baseUrl } = await setupMediaGateway(t, {
    prefix: 'batch-b-imgedit-',
    uploadImages: async (_tok, images) => {
      uploadedBatches.push(images);
      return images.map((img, idx) => ({ blobId: `blob_edit_${idx + 1}`, mimeType: img.mimeType }));
    },
    openTurn: (_tok, opts) => {
      capturedTurns.push(opts);
      return makeFakeTurn([buildImageGenResponseFrame({ url: SAMPLE_GG_DL_URL })]);
    },
    downloadGeneratedImage: async () => ({
      data: TINY_PNG,
      mimeType: 'image/png',
      width: 1024,
      height: 1024,
    }),
  });
  const authHeader = { Authorization: `Bearer ${apiKey}` };

  // 1. Multipart form-data with image[] (2 images: 1 explicit image/png + 1 application/octet-stream sniffed via PNG magic bytes),
  // OpenAI model alias `gpt-image-1`, and `quality: "medium"` -> `standard`.
  const form = new FormData();
  form.append('prompt', 'Merge these two icons into a glowing badge');
  form.append('model', 'gpt-image-1');
  form.append('quality', 'medium');
  form.append('size', '1024x1024');
  form.append('background', 'opaque');
  form.append('input_fidelity', 'high');
  form.append('moderation', 'auto');
  form.append('stream', 'false');
  form.append('n', '1');
  form.append('user', 'user_123');
  form.append('image[]', new Blob([TINY_PNG], { type: 'image/png' }), 'icon1.png');
  form.append('image[]', new Blob([TINY_PNG], { type: 'application/octet-stream' }), 'icon2.bin');

  const multiRes = await fetch(`${baseUrl}/v1/images/edits`, {
    method: 'POST',
    headers: authHeader,
    body: form,
  });
  assert.equal(multiRes.status, 200);
  assert.equal(multiRes.headers.get('x-gemini-image-quality'), 'standard');
  assert.equal(multiRes.headers.get('x-gemini-image-quality-routing'), 'standard_first');
  assert.equal(multiRes.headers.get('x-gemini-ignored-parameters'), 'input_fidelity');
  const multiBody = await multiRes.json();
  assert.equal(multiBody.model, 'nano-banana');
  assert.equal(multiBody.data.length, 1);
  assert.equal(multiBody.data[0].b64_json, TINY_PNG.toString('base64'));
  assert.equal(uploadedBatches.length, 1);
  assert.equal(uploadedBatches[0].length, 1, 'identical PNG bytes deduplicate to 1 upstream upload');
  assert.equal(capturedTurns[0]?.images?.length, 2, 'both image[] attachments are bound on the native turn');
  assert.equal(gw.overview().requests[0]?.path, '/v1/images/edits');
  assert.equal(gw.overview().requests[0]?.imageCount, 2);

  // 1b. Raw multipart file part WITHOUT part-level Content-Type (Node 22 defaults File.type to "text/plain")
  // sniffs PNG magic bytes cleanly.
  const rawBoundary = '----BatchBRawBoundary789';
  const rawMultipart = Buffer.concat([
    Buffer.from(
      `--${rawBoundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nEdit raw upload\r\n` +
      `--${rawBoundary}\r\nContent-Disposition: form-data; name="image"; filename="photo.png"\r\n\r\n`,
    ),
    TINY_PNG,
    Buffer.from(`\r\n--${rawBoundary}--\r\n`),
  ]);
  const rawNoMimeRes = await fetch(`${baseUrl}/v1/images/edits`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': `multipart/form-data; boundary=${rawBoundary}` },
    body: rawMultipart,
  });
  assert.equal(rawNoMimeRes.status, 200);

  // 1c. Pre-materialization DoS guard rejects 200-part multipart flood before Response.formData() allocation.
  const bombParts = [];
  for (let i = 0; i < 60; i++) {
    bombParts.push(`--${rawBoundary}\r\nContent-Disposition: form-data; name="extra_${i}"\r\n\r\nx\r\n`);
  }
  bombParts.push(`--${rawBoundary}--\r\n`);
  const bombRes = await fetch(`${baseUrl}/v1/images/edits`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': `multipart/form-data; boundary=${rawBoundary}` },
    body: bombParts.join(''),
  });
  assert.equal(bombRes.status, 413);
  assert.equal((await bombRes.json()).error.code, 'REQUEST_TOO_LARGE');

  // 1d. POST /v1/images/generations shares the exact same fail-closed mask & background:transparent checks (with error.param).
  const genTransparentRes = await fetch(`${baseUrl}/v1/images/generations`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-image-1', prompt: 'Sticker', background: 'transparent' }),
  });
  assert.equal(genTransparentRes.status, 400);
  const genTransparentErr = (await genTransparentRes.json()).error;
  assert.equal(genTransparentErr.code, 'UNSUPPORTED_IMAGE_BACKGROUND');
  assert.equal(genTransparentErr.param, 'background');

  const genMaskRes = await fetch(`${baseUrl}/v1/images/generations`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-image-1', prompt: 'Sticker', mask: TINY_PNG_DATA_URL }),
  });
  assert.equal(genMaskRes.status, 400);
  const genMaskErr = (await genMaskRes.json()).error;
  assert.equal(genMaskErr.code, 'UNSUPPORTED_IMAGE_MASK');
  assert.equal(genMaskErr.param, 'mask');

  // 2. JSON fallback on POST /v1/images/edits with `dall-e-3` alias & `quality: "low"` -> `standard`.
  const jsonRes = await fetch(`${baseUrl}/v1/images/edits`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'dall-e-3',
      prompt: 'Convert to monochrome blueprint',
      image: TINY_PNG_DATA_URL,
      quality: 'low',
    }),
  });
  assert.equal(jsonRes.status, 200);
  assert.equal((await jsonRes.json()).model, 'nano-banana');

  // 3. Fail-closed rejections: missing image, pixel mask, transparent background, stream: true, non-image bytes, wrong Content-Type.
  const noImgForm = new FormData();
  noImgForm.append('prompt', 'Missing image');
  const noImgRes = await fetch(`${baseUrl}/v1/images/edits`, { method: 'POST', headers: authHeader, body: noImgForm });
  assert.equal(noImgRes.status, 400);
  assert.equal((await noImgRes.json()).error.code, 'IMAGE_REQUIRED');

  const maskForm = new FormData();
  maskForm.append('prompt', 'Inpaint');
  maskForm.append('image', new Blob([TINY_PNG], { type: 'image/png' }), 'src.png');
  maskForm.append('mask', new Blob([TINY_PNG], { type: 'image/png' }), 'mask.png');
  const maskRes = await fetch(`${baseUrl}/v1/images/edits`, { method: 'POST', headers: authHeader, body: maskForm });
  assert.equal(maskRes.status, 400);
  const maskErr = (await maskRes.json()).error;
  assert.equal(maskErr.code, 'UNSUPPORTED_IMAGE_MASK');
  assert.equal(maskErr.param, 'mask');

  const transparentForm = new FormData();
  transparentForm.append('prompt', 'Cutout');
  transparentForm.append('image', new Blob([TINY_PNG], { type: 'image/png' }), 'src.png');
  transparentForm.append('background', 'transparent');
  const transparentRes = await fetch(`${baseUrl}/v1/images/edits`, { method: 'POST', headers: authHeader, body: transparentForm });
  assert.equal(transparentRes.status, 400);
  const transparentErr = (await transparentRes.json()).error;
  assert.equal(transparentErr.code, 'UNSUPPORTED_IMAGE_BACKGROUND');
  assert.equal(transparentErr.param, 'background');

  const streamTrueForm = new FormData();
  streamTrueForm.append('prompt', 'Stream partial');
  streamTrueForm.append('image', new Blob([TINY_PNG], { type: 'image/png' }), 'src.png');
  streamTrueForm.append('stream', 'true');
  const streamTrueRes = await fetch(`${baseUrl}/v1/images/edits`, { method: 'POST', headers: authHeader, body: streamTrueForm });
  assert.equal(streamTrueRes.status, 400);
  assert.equal((await streamTrueRes.json()).error.code, 'UNSUPPORTED_PARAMETER');

  const badBytesForm = new FormData();
  badBytesForm.append('prompt', 'Corrupt image');
  badBytesForm.append('image', new Blob([Buffer.from('not-an-image')], { type: 'image/png' }), 'bad.png');
  const badBytesRes = await fetch(`${baseUrl}/v1/images/edits`, { method: 'POST', headers: authHeader, body: badBytesForm });
  assert.equal(badBytesRes.status, 400);
  assert.equal((await badBytesRes.json()).error.code, 'INVALID_IMAGE_BYTES');

  const wrongCtRes = await fetch(`${baseUrl}/v1/images/edits`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'text/plain' },
    body: 'hello',
  });
  assert.equal(wrongCtRes.status, 415);
  assert.equal((await wrongCtRes.json()).error.code, 'UNSUPPORTED_MEDIA_TYPE');
});

test('2027 protocol friction removal: GET /v1/models/:id, Codex/OpenAI inert hints, Anthropic output_config.format, and @google/genai v1 :generateContent', async (t) => {
  // 1. Contract unit checks for OpenAI Chat/Responses & Anthropic output_config.format
  const chatNorm = normalizeChatRequest({
    model: 'gemini-neon',
    stream: true,
    stream_options: { include_usage: true, include_obfuscation: false },
    prompt_cache_retention: 'in-memory',
    safety_identifier: 'hashed_caller_42',
    background: false,
    messages: [{ role: 'user', content: 'Hello' }],
  });
  assert.equal(chatNorm.model, 'gemini-neon');
  assert.deepEqual(chatNorm.stream_options, { include_usage: true });

  assert.throws(
    () => normalizeChatRequest({
      model: 'gemini-neon',
      stream: true,
      stream_options: { include_obfuscation: true },
      messages: [{ role: 'user', content: 'Hi' }],
    }),
    (err) => err?.code === 'UNSUPPORTED_PARAMETER' && err?.param === 'stream_options.include_obfuscation',
  );
  assert.throws(
    () => normalizeResponsesRequest({
      input: 'Hi',
      stream: true,
      stream_options: { include_obfuscation: true },
    }),
    (err) => err?.code === 'UNSUPPORTED_PARAMETER' && err?.param === 'stream_options.include_obfuscation',
  );
  assert.throws(
    () => normalizeChatRequest({
      model: 'gemini-neon',
      background: true,
      messages: [{ role: 'user', content: 'Hi' }],
    }),
    (err) => err?.code === 'UNSUPPORTED_PARAMETER' && err?.param === 'background',
  );

  assert.throws(
    () => normalizeChatRequest({
      model: 'gemini-neon',
      safety_identifier: 'x'.repeat(257),
      messages: [{ role: 'user', content: 'Hi' }],
    }),
    (err) => err?.code === 'INVALID_SAFETY_IDENTIFIER' && err?.status === 400,
  );
  assert.throws(
    () => normalizeResponsesRequest({ input: 'Hi', background: true }),
    (err) => err?.code === 'UNSUPPORTED_PARAMETER' && err?.param === 'background',
  );

  const anthNorm = normalizeAnthropicMessagesRequest({
    model: 'claude-sonnet-4-5',
    max_tokens: 1024,
    output_config: {
      effort: 'high',
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: { verdict: { type: 'string' } },
          required: ['verdict'],
          additionalProperties: false,
        },
      },
    },
    messages: [{ role: 'user', content: 'Return verdict JSON' }],
  });
  assert.equal(anthNorm.response_format?.type, 'json_schema');
  assert.equal(anthNorm.response_format?.json_schema?.name, 'anthropic_structured_output');

  assert.throws(
    () => normalizeAnthropicMessagesRequest({
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      output_config: { format: { type: 'xml' } },
      messages: [{ role: 'user', content: 'Hi' }],
    }),
    (err) => err?.code === 'UNSUPPORTED_PARAMETER' && err?.param === 'output_config.format.type',
  );

  // 2. End-to-end Gateway routes: GET /v1/models/:id, POST /v1/messages with output_config.format, and POST /v1/models/{model}:generateContent
  let replyText = '{"verdict":"ship_it"}';
  const { apiKey, base: baseUrl } = await setupMediaGateway(t, {
    prefix: 'batch-b-proto-',
    openTurn: () => ({
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: 'frame', bytes: buildTextFrame(replyText, { mode: 3, thinking: 2 }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    }),
  });

  // OpenAI GET /v1/models/:id (canonical + legacy alias + 404)
  const modelRes = await fetch(`${baseUrl}/v1/models/gemini-argon`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  assert.equal(modelRes.status, 200);
  const modelJson = await modelRes.json();
  assert.equal(modelJson.id, 'gemini-neon');
  assert.equal(modelJson.object, 'model');
  assert.equal(modelJson.context_window, 256000);

  const missingModelRes = await fetch(`${baseUrl}/v1/models/nonexistent-model`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  assert.equal(missingModelRes.status, 404);
  assert.equal((await missingModelRes.json()).error.code, 'MODEL_NOT_FOUND');

  // Colon-tagged GET /v1/models/unknown:latest stays on OpenAI model lookup (MODEL_NOT_FOUND), not Gemini RPC NOT_FOUND.
  const colonGetRes = await fetch(`${baseUrl}/v1/models/unknown:latest`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  assert.equal(colonGetRes.status, 404);
  assert.equal((await colonGetRes.json()).error?.code, 'MODEL_NOT_FOUND');

  // Anthropic POST /v1/messages with output_config.format validates JSON schema
  replyText = '```json\n{"verdict":"ship_it"}\n```';
  const anthOk = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      max_tokens: 512,
      output_config: {
        format: {
          type: 'json_schema',
          schema: {
            type: 'object',
            properties: { verdict: { type: 'string' } },
            required: ['verdict'],
            additionalProperties: false,
          },
        },
      },
      messages: [{ role: 'user', content: 'Give verdict' }],
    }),
  });
  assert.equal(anthOk.status, 200);
  const anthBody = await anthOk.json();
  assert.deepEqual(JSON.parse(anthBody.content[0].text), { verdict: 'ship_it' });

  // @google/genai v1 POST /v1/models/{model}:generateContent & :countTokens (+ Google RPC error format on bad key)
  replyText = 'Hello from Gemini v1 route';
  const gemV1Res = await fetch(`${baseUrl}/v1/models/gemini-2.5-pro:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: 'Ping v1' }] }],
    }),
  });
  assert.equal(gemV1Res.status, 200);
  const gemV1Body = await gemV1Res.json();
  assert.equal(gemV1Body.candidates?.[0]?.content?.parts?.[0]?.text, 'Hello from Gemini v1 route');

  const gemV1Count = await fetch(`${baseUrl}/v1/models/gemini-neon:countTokens`, {
    method: 'POST',
    headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: 'Count me' }] }],
    }),
  });
  assert.equal(gemV1Count.status, 200);
  assert.ok((await gemV1Count.json()).totalTokens > 0);

  const gemV1Unauth = await fetch(`${baseUrl}/v1/models/gemini-2.5-pro:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': 'wrong_key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: 'Hi' }] }] }),
  });
  assert.equal(gemV1Unauth.status, 401);
  assert.equal((await gemV1Unauth.json()).error?.status, 'UNAUTHENTICATED');

  // 3. Direct Bridge GET /v1/models/:id
  const bridge = createDirectOpenAiBridge({
    authManager: makeMockAuthManager({ signedIn: true, tier: 'pro' }),
    config: { version: 1, bridgeId: 'bridge-models-id', port: 0, apiKey: 'gab_models_id_key' },
    env: {},
    version: '1.26.1',
  });
  const { port: bridgePort } = await bridge.start();
  t.after(() => bridge.stop());
  const bridgeHeaders = { Authorization: 'Bearer gab_models_id_key' };

  const bridgeOk = await rawHttpRequest({ port: bridgePort, reqPath: '/v1/models/gemini-neon', headers: bridgeHeaders });
  assert.equal(bridgeOk.status, 200);
  assert.equal(bridgeOk.json?.id, 'gemini-neon');

  const bridge404 = await rawHttpRequest({ port: bridgePort, reqPath: '/v1/models/unknown', headers: bridgeHeaders });
  assert.equal(bridge404.status, 404);
  assert.equal(bridge404.json?.error?.code, 'MODEL_NOT_FOUND');
});

test('Zero-mutation setup & env CLIs never emit stored secrets or mutate files and reject unsafe URLs', async () => {
  // 1. gemini-gateway env
  const secretEnv = {
    PORT: '49688',
    GEMINI_GATEWAY_KEY: 'SUPER_SECRET_CALLER_KEY_DO_NOT_PRINT',
    GATEWAY_ADMIN_PASSWORD: 'SUPER_SECRET_ADMIN_PASSWORD',
  };
  const claudeExports = formatGatewayClientEnv(['claude'], { env: secretEnv });
  assert.match(claudeExports, /export ANTHROPIC_BASE_URL="http:\/\/127\.0\.0\.1:49688"/);
  assert.match(claudeExports, /\$\{GEMINI_GATEWAY_KEY:-<YOUR_GATEWAY_API_KEY>\}/);
  assert.doesNotMatch(claudeExports, /SUPER_SECRET/);

  const codexExports = formatGatewayClientEnv(['codex', '--url', 'https://gw.example.com'], { env: secretEnv });
  assert.match(codexExports, /export OPENAI_BASE_URL="https:\/\/gw\.example\.com\/v1"/);

  const geminiExports = formatGatewayClientEnv(['gemini'], { env: secretEnv });
  assert.match(geminiExports, /export GOOGLE_GEMINI_BASE_URL="http:\/\/127\.0\.0\.1:49688"/);

  for (const badArgs of [
    ['claude', '--url', 'http://user:pass@example.com'],
    ['claude', '--url', 'ftp://example.com'],
    ['claude', '--url', 'https://example.com/subpath'],
    ['claude', '--url', 'https://example.com?x=1'],
    ['unknown-target'],
  ]) {
    assert.throws(() => formatGatewayClientEnv(badArgs, { env: {} }));
  }

  // 2. mcp-gemini-app setup
  let out = '';
  let err = '';
  const codeAll = await runMcpCli(['setup'], {
    env: {},
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
  });
  assert.equal(codeAll, 0);
  assert.equal(err, '');
  assert.match(out, /claude mcp add --scope user gemini-app -- npx -y mcp-gemini-app/);
  assert.match(out, /codex mcp add gemini-app -- npx -y mcp-gemini-app/);

  out = '';
  const codeCursor = await runMcpCli(['setup', 'cursor', '--profile', 'work', '--enable-youtube'], {
    env: {},
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
  });
  assert.equal(codeCursor, 0);
  const jsonStart = out.indexOf('{');
  const parsedCursor = JSON.parse(out.slice(jsonStart));
  assert.deepEqual(parsedCursor.mcpServers['gemini-app'], {
    command: 'npx',
    args: ['-y', 'mcp-gemini-app', '--profile', 'work', '--enable-youtube'],
  });

  const badCode = await runMcpCli(['setup', 'cursor', '--profile', '../evil'], {
    env: {},
    stdout: { write: () => {} },
    stderr: { write: (s) => { err += s; } },
  });
  assert.equal(badCode, 2);
});

test('Admin V2 Overview 1014 Prefix Cache card renders grounded hit rate, wire bytes saved, empty/disabled states, and trilingual copy', () => {
  const f = createAdminStaticFixture(true);
  f.S.overview = f.makeDemo();
  f.S.accounts = f.S.overview.accounts;

  // Demo fixture: 42 hits / (42 + 14) = 75% hit rate, 482304 bytes = 471.0 KB saved
  f.createdTexts.length = 0;
  const card = f.overviewPrefixCacheCard();
  assert.ok(card);
  const enJoined = f.createdTexts.join(' | ');
  assert.match(enJoined, /1014 Prefix Cache Efficiency/);
  assert.match(enJoined, /Prompt bytes saved/);
  assert.match(enJoined, /75/);
  assert.match(enJoined, /42 hits · 14 misses/);
  assert.match(enJoined, /471 KB/);

  // zh-HK & zh-CN localization + empty lookups state (`No lookups` / `尚無查詢` / `暂无查询`)
  f.S.overview.prefixCache = {
    ...f.S.overview.prefixCache,
    enabled: false,
    hits: 0,
    misses: 0,
    savedWireBytes: 0,
  };
  f.S.lang = 'zh-HK';
  f.createdTexts.length = 0;
  f.overviewPrefixCacheCard();
  const hkJoined = f.createdTexts.join(' | ');
  assert.match(hkJoined, /1014 前綴重用效率/);
  assert.match(hkJoined, /尚無查詢/);
  assert.match(hkJoined, /前往設定啟用/);

  f.S.lang = 'zh-CN';
  f.createdTexts.length = 0;
  f.overviewPrefixCacheCard();
  const cnJoined = f.createdTexts.join(' | ');
  assert.match(cnJoined, /1014 前缀复用效率/);
  assert.match(cnJoined, /暂无查询/);
  assert.match(cnJoined, /前往设置启用/);
});
