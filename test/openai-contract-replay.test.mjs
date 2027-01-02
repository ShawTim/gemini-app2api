import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeChatRequest } from '../src/native-provider.mjs';
import { normalizeResponsesRequest } from '../src/openai-responses-contract.mjs';
import { CANONICAL_PROMPT_CHARS, CANONICAL_IMAGE_COUNT, buildCanonicalPrompt } from '../src/openai-contract.mjs';
import { estimateUsage } from '../src/openai-usage.mjs';

const tool = { type: 'function', function: { name: 'lookup', description: 'Caller lookup', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } } };
const user = { role: 'user', content: 'hello' };
const invalid = (fn, code = 'UNSUPPORTED_PARAMETER', param = undefined) => assert.throws(fn, e => e.status >= 400 && e.status < 500 && e.code === code && e.type === 'invalid_request_error' && !e.message.includes('secret') && (param === undefined || e.param === param));

test('canonical prompt places gateway tool protocol after caller system prompt and appends recency reminder only when tools are enabled', () => {
  const callerSystem = { role: 'system', content: 'caller system prompt' };
  const enabledPrompt = buildCanonicalPrompt(normalizeChatRequest({
    model: 'gemini-argon',
    messages: [callerSystem, user],
    tools: [tool],
    tool_choice: 'auto',
  })).messages[0].content;
  assert.ok(enabledPrompt.includes('caller system prompt'));
  assert.ok(enabledPrompt.includes('# Available Local Tools'));
  assert.ok(enabledPrompt.indexOf('caller system prompt') < enabledPrompt.indexOf('# Available Local Tools'));
  assert.ok(enabledPrompt.includes('[Tool Protocol Reminder]'));
  assert.ok(enabledPrompt.includes('`lookup`'));
  assert.ok(enabledPrompt.includes('in your visible assistant response.'));
  assert.ok(enabledPrompt.endsWith('Stop immediately after your tool_call block(s) and never emit [Caller tool result] yourself.'));

  for (const disabledBody of [
    normalizeChatRequest({ model: 'gemini-argon', messages: [callerSystem, user] }),
    normalizeChatRequest({ model: 'gemini-argon', messages: [callerSystem, user], tools: [tool], tool_choice: 'none' }),
  ]) {
    const disabledPrompt = buildCanonicalPrompt(disabledBody).messages[0].content;
    assert.equal(disabledPrompt.includes('[Tool Protocol Reminder]'), false);
  }
});

test('assistant replay reasoning_content and reasoning metadata are accepted and stripped cleanly while non-assistant roles stay rejected', () => {
  const replayed = normalizeChatRequest({
    model: 'gemini-helium',
    messages: [
      user,
      { role: 'assistant', content: 'Checking now.', reasoning_content: 'Internal reasoning text that must be stripped', reasoning: null },
      { role: 'user', content: 'Continue' },
      { role: 'assistant', content: 'Done.', reasoning_content: null, reasoning: 'Secondary reasoning trace' },
      { role: 'user', content: 'Verify' },
    ],
  });
  assert.equal(replayed.messages.length, 5);
  assert.equal(Object.hasOwn(replayed.messages[1], 'reasoning_content'), false);
  assert.equal(Object.hasOwn(replayed.messages[1], 'reasoning'), false);
  const rendered = buildCanonicalPrompt(replayed).messages[0].content;
  assert.equal(rendered.includes('Internal reasoning text that must be stripped'), false);
  assert.equal(rendered.includes('Secondary reasoning trace'), false);

  for (const role of ['user', 'system', 'developer']) {
    invalid(() => normalizeChatRequest({ messages: [{ role, content: 'x', reasoning_content: 'nope' }, user] }), 'UNSUPPORTED_PARAMETER', 'messages.reasoning_content');
    invalid(() => normalizeChatRequest({ messages: [{ role, content: 'x', reasoning: 'nope' }, user] }), 'UNSUPPORTED_PARAMETER', 'messages.reasoning');
  }
  invalid(() => normalizeChatRequest({ messages: [user, { role: 'assistant', content: 'x', reasoning_content: 123 }] }), 'UNSUPPORTED_PARAMETER', 'messages.reasoning_content');
  invalid(() => normalizeChatRequest({ messages: [user, { role: 'assistant', content: 'x', reasoning: { text: 'bad' } }] }), 'UNSUPPORTED_PARAMETER', 'messages.reasoning');
});

test('Responses replay accepts unified SDK metadata, assistant message.phase, strips bounded reasoning items with canonical prompt usage, and fails closed on compaction/unknown input types', () => {
  // 1. Assistant message.phase ("commentary", "final_answer", null) and unified replay id/status metadata on all message roles
  const phased = normalizeResponsesRequest({
    model: 'gemini-neon',
    input: [
      { type: 'message', id: null, role: 'developer', status: 'completed', content: 'Be terse.' },
      { type: 'message', id: '', role: 'user', status: 'completed', phase: null, content: 'Check file' },
      { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking the file.' }] },
      { type: 'message', id: 'msg_2', role: 'assistant', status: null, phase: 'final_answer', content: [{ type: 'output_text', text: 'All good.' }] },
      { type: 'message', id: 'msg_3', role: 'assistant', status: 'completed', phase: null, content: [{ type: 'output_text', text: 'Done.' }] },
      { role: 'user', content: 'Next' },
    ],
  });
  assert.equal(phased.body.messages.length, 6);
  assert.equal(phased.body.messages[2].content, 'Checking the file.');
  assert.equal(phased.body.messages[3].content, 'All good.');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'message', role: 'user', phase: 'final_answer', content: 'Hi' }] }), 'UNSUPPORTED_PARAMETER', 'input.phase');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'message', role: 'assistant', phase: 'thinking', content: 'Hi' }] }), 'UNSUPPORTED_PARAMETER', 'input.phase');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'message', id: 'bad\nid', role: 'user', content: 'Hi' }] }), 'INVALID_INPUT_ITEM', 'input.id');

  // 2. Replayed reasoning items (empty placeholder and populated summary/content/encrypted_content) are validated and stripped cleanly;
  //    canonical prompt char count is byte-for-byte invariant regardless of stripped reasoning blobs.
  const encryptedBlob = 'gAAAAAB_' + 'A'.repeat(20_000);
  const bare = normalizeResponsesRequest({
    model: 'gemini-neon',
    input: [
      { role: 'user', content: 'Hi' },
      { type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: 'Hello' }] },
      { role: 'user', content: 'Follow up' },
    ],
  });
  const withReasoning = normalizeResponsesRequest({
    model: 'gemini-neon',
    include: ['reasoning.encrypted_content'],
    input: [
      { role: 'user', content: 'Hi' },
      { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: null },
      {
        type: 'reasoning',
        id: '',
        status: 'completed',
        summary: [{ type: 'summary_text', text: 'PRIVATE_SUMMARY_TRACE' }],
        content: [{ type: 'reasoning_text', text: 'PRIVATE_REASONING_TRACE' }],
        encrypted_content: encryptedBlob,
      },
      { type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: 'Hello' }] },
      { role: 'user', content: 'Follow up' },
    ],
  });
  assert.equal(withReasoning.body.messages.length, 3);
  assert.equal(withReasoning.body[CANONICAL_PROMPT_CHARS], bare.body[CANONICAL_PROMPT_CHARS]);
  assert.equal(withReasoning.body[CANONICAL_IMAGE_COUNT], 0);
  assert.deepEqual(
    estimateUsage({ promptChars: withReasoning.body[CANONICAL_PROMPT_CHARS] }),
    estimateUsage({ promptChars: bare.body[CANONICAL_PROMPT_CHARS] }),
  );
  const promptText = buildCanonicalPrompt(withReasoning.body).messages[0].content;
  assert.equal(promptText.includes('PRIVATE_SUMMARY_TRACE'), false);
  assert.equal(promptText.includes('PRIVATE_REASONING_TRACE'), false);
  assert.equal(promptText.includes('gAAAAAB_'), false);

  // Stripped reasoning encrypted_content uses its own 16 MiB budget separate from 4 MiB plaintext budget
  const multiTurnEncrypted = Array.from({ length: 5 }, (_, i) => ({
    type: 'reasoning',
    id: `rs_${i}`,
    summary: [],
    encrypted_content: 'E'.repeat(1024 * 1024),
  }));
  const multiTurnNorm = normalizeResponsesRequest({ model: 'gemini-neon', input: [...multiTurnEncrypted, { role: 'user', content: 'short prompt' }] });
  assert.equal(multiTurnNorm.body.messages.length, 1);
  assert.ok(multiTurnNorm.body[CANONICAL_PROMPT_CHARS] < 2000);
  const overStrippedLimit = Array.from({ length: 17 }, (_, i) => ({
    type: 'reasoning',
    id: `rs_over_${i}`,
    summary: [],
    encrypted_content: 'E'.repeat(1024 * 1024),
  }));
  invalid(() => normalizeResponsesRequest({ model: 'gemini-neon', input: [...overStrippedLimit, { role: 'user', content: 'short' }] }), 'REQUEST_TOO_LARGE');

  // 3. Input containing ONLY reasoning items (with or without instructions) fails with INPUT_REQUIRED
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'reasoning', id: 'rs_only', summary: [], encrypted_content: null }] }), 'INPUT_REQUIRED', 'input');
  invalid(() => normalizeResponsesRequest({ instructions: 'be brief', input: [{ type: 'reasoning', id: 'rs_only', summary: [], encrypted_content: null }] }), 'INPUT_REQUIRED', 'input');

  // 4. Malformed reasoning items fail closed
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'reasoning', status: 'in_progress', summary: [] }, user] }), 'INVALID_INPUT_STATUS');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'reasoning', summary: 'bad' }, user] }), 'INVALID_REASONING_ITEM', 'input.summary');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'reasoning', summary: [{ type: 'output_text', text: 'x' }] }, user] }), 'UNSUPPORTED_CONTENT_TYPE', 'input.summary');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'reasoning', content: [{ type: 'summary_text', text: 'x' }] }, user] }), 'UNSUPPORTED_CONTENT_TYPE', 'input.content');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'reasoning', extra_key: 1 }, user] }), 'UNSUPPORTED_PARAMETER', 'input.extra_key');

  // 5. Compaction, additional_tools, configuration_update, and unknown item types fail BEFORE message keys() with UNSUPPORTED_INPUT_TYPE
  for (const unsupportedItem of [
    { type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque-blob' },
    { type: 'additional_tools', role: 'developer', tools: [] },
    { type: 'configuration_update', reasoning: { effort: 'high' } },
    { type: 'web_search_call', id: 'ws_1', status: 'completed' },
  ]) {
    invalid(() => normalizeResponsesRequest({ input: [user, unsupportedItem] }), 'UNSUPPORTED_INPUT_TYPE', 'input.type');
  }
});

test('Chat Completions validates and strips replayed assistant tool_calls[].extra_content.google.thought_signature (Issue #16)', () => {
  const readTool = [{ type: 'function', function: { name: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
  const makeReq = (extraContent) => ({
    model: 'gemini-neon',
    tools: readTool,
    messages: [
      { role: 'user', content: 'Inspect README.md' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'Read', arguments: '{"path":"README.md"}' },
            ...(extraContent !== undefined ? { extra_content: extraContent } : {}),
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'README contents' },
      { role: 'user', content: 'Summarize' },
    ],
  });

  const bare = normalizeChatRequest(makeReq(undefined));
  for (const validExtra of [
    null,
    {},
    { google: null },
    { google: {} },
    { google: { thought_signature: null } },
    { google: { thought_signature: 'skip_thought_signature_validator' } },
    { google: { thought_signature: 'CgQIBhAB' + 'A'.repeat(2048) } },
  ]) {
    const norm = normalizeChatRequest(makeReq(validExtra));
    assert.equal(Object.hasOwn(norm.messages[1].tool_calls[0], 'extra_content'), false);
    assert.equal(norm[CANONICAL_PROMPT_CHARS], bare[CANONICAL_PROMPT_CHARS]);
    assert.deepEqual(
      estimateUsage({ promptChars: norm[CANONICAL_PROMPT_CHARS] }),
      estimateUsage({ promptChars: bare[CANONICAL_PROMPT_CHARS] }),
    );
    const rendered = buildCanonicalPrompt(norm).messages[0].content;
    assert.equal(rendered.includes('skip_thought_signature_validator'), false);
    assert.equal(rendered.includes('CgQIBhAB'), false);
  }

  // Stripped thought_signature uses dedicated 16 MiB strippedSlots budget separate from 4 MiB plaintext budget
  const makeMultiTurnSigReq = (turns, sigBytes) => ({
    model: 'gemini-neon',
    tools: readTool,
    messages: [
      { role: 'user', content: 'Start' },
      ...Array.from({ length: turns }, (_, i) => [
        {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: `call_sig_${i}`,
            type: 'function',
            function: { name: 'Read', arguments: '{"path":"README.md"}' },
            extra_content: { google: { thought_signature: 'S'.repeat(sigBytes) } },
          }],
        },
        { role: 'tool', tool_call_id: `call_sig_${i}`, content: 'ok' },
      ]).flat(),
      { role: 'user', content: 'Done' },
    ],
  });
  const fiveMiB = normalizeChatRequest(makeMultiTurnSigReq(5, 1024 * 1024));
  assert.ok(fiveMiB[CANONICAL_PROMPT_CHARS] < 4000);
  invalid(() => normalizeChatRequest(makeMultiTurnSigReq(17, 1024 * 1024)), 'REQUEST_TOO_LARGE');
  invalid(() => normalizeChatRequest(makeMultiTurnSigReq(1, 4 * 1024 * 1024 + 1)), 'REQUEST_TOO_LARGE', 'messages.tool_calls.extra_content.google.thought_signature');

  // Fail-closed rejections
  for (const [badExtra, expectedCode, expectedParam] of [
    ['not-an-object', 'UNSUPPORTED_PARAMETER', 'messages.tool_calls.extra_content'],
    [['arr'], 'UNSUPPORTED_PARAMETER', 'messages.tool_calls.extra_content'],
    [123, 'UNSUPPORTED_PARAMETER', 'messages.tool_calls.extra_content'],
    [{ openai: { x: 1 } }, 'UNSUPPORTED_PARAMETER', 'messages.tool_calls.extra_content.openai'],
    [{ google: 'bad' }, 'UNSUPPORTED_PARAMETER', 'messages.tool_calls.extra_content.google'],
    [{ google: { other: 'x' } }, 'UNSUPPORTED_PARAMETER', 'messages.tool_calls.extra_content.google.other'],
    [{ google: { thought_signature: 123 } }, 'UNSUPPORTED_PARAMETER', 'messages.tool_calls.extra_content.google.thought_signature'],
    [{ google: { thought_signature: '\ud800' } }, 'INVALID_TEXT', 'messages.tool_calls.extra_content.google.thought_signature'],
  ]) {
    invalid(() => normalizeChatRequest(makeReq(badExtra)), expectedCode, expectedParam);
  }

  // native_search and native_youtube continue rejecting tool_calls history even with extra_content
  invalid(
    () => normalizeChatRequest({
      model: 'gemini-helium',
      thinking_level: 1,
      native_search: true,
      messages: makeReq({ google: { thought_signature: 'skip_thought_signature_validator' } }).messages,
    }),
    'NATIVE_SEARCH_TOOL_HISTORY_UNSUPPORTED',
  );
  invalid(
    () => normalizeChatRequest({
      model: 'gemini-helium',
      thinking_level: 1,
      native_youtube: true,
      messages: makeReq({ google: { thought_signature: 'skip_thought_signature_validator' } }).messages,
    }),
    'NATIVE_YOUTUBE_TOOL_HISTORY_UNSUPPORTED',
  );
});

test('normalizeResponsesRequest includePrompts=false matches full body parity and normalizeChatRequest isolates cloned tools', () => {
  const callerTools = [{
    type: 'function',
    function: {
      name: 'lookup',
      description: 'Find record',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false },
    },
  }];
  const responsesPayload = {
    model: 'gemini-neon',
    instructions: 'Be concise.',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'First turn' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'Acknowledged.' }] },
      { role: 'user', content: 'Second turn' },
    ],
    tools: [{ type: 'function', name: 'lookup', description: 'Find record', parameters: callerTools[0].function.parameters }],
  };
  const full = normalizeResponsesRequest(responsesPayload);
  const bodyOnly = normalizeResponsesRequest(responsesPayload, { includePrompts: false });
  assert.equal(full.systemPrompt, 'Be concise.');
  assert.equal(full.userPrompt, 'First turn\nSecond turn');
  assert.equal(Object.hasOwn(bodyOnly, 'systemPrompt'), false);
  assert.equal(Object.hasOwn(bodyOnly, 'userPrompt'), false);
  assert.deepEqual(bodyOnly.body, full.body);
  assert.equal(bodyOnly.body[CANONICAL_PROMPT_CHARS], full.body[CANONICAL_PROMPT_CHARS]);
  assert.equal(bodyOnly.body[CANONICAL_IMAGE_COUNT], full.body[CANONICAL_IMAGE_COUNT]);

  // Defensive clone isolation on normalizeChatRequest tools
  const chatBody = normalizeChatRequest({ model: 'gemini-neon', messages: [user], tools: callerTools });
  callerTools[0].function.parameters.properties.q.type = 'number';
  assert.equal(chatBody.tools[0].function.parameters.properties.q.type, 'string');
  const noToolsBody = normalizeChatRequest({ model: 'gemini-neon', messages: [user] });
  assert.deepEqual(noToolsBody.tools, []);
});
