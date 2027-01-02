/** OpenAI Responses API (/v1/responses) request normalizer.
 * Separated from src/openai-contract.mjs so Chat-only extension bundles
 * (Pi, OpenClaw, OpenCode, CLI) stay compact without carrying Responses wire logic.
 */
import { TOOL_LIMITS } from '../native-wire/consumer-tool-codec.mjs';
import { plainObject } from './tool-protocol.mjs';
import { MAX_TOOL_CALL_ID_BYTES, resolvePromptToolLimits } from './prompt-tool-schema.mjs';
import { normalizeResponsesText } from './gateway/structured-output.mjs';
import { MAX_IMAGES, createValidatedImageCache, resolveMaxImages, collectImageInputs } from './image-input.mjs';
import { RESPONSE_TOOL_IDENTITIES, normalizeResponsesTools } from './responses-tool-namespaces.mjs';
import { IGNORED_SEARCH_PARAMETERS, normalizeResponsesWebSearchCompat } from './openai-search-compat.mjs';
import { _responsesContractInternals } from './openai-contract.mjs';

const {
  fail,
  keys,
  requestBudget,
  validateInertOpenAIFields,
  validateOpenAiStreamOptions,
  requestedModel,
  ignoresThinkingInput,
  compatibility,
  settings,
  text,
  strippedText,
  validBoundedChars,
  id,
  content,
  MAX_MESSAGES,
  normalizeChatRequest,
} = _responsesContractInternals;

// Unified OpenAI Responses SDK replay metadata validator (aligned with openai/lib/responses/ResponseInputItems).
// Keeps inert wire metadata consistent across message, reasoning, tool calls, and tool outputs.
const MAX_REASONING_PARTS = 256;
const TOOL_IDENTIFIER_RE = /^[A-Za-z0-9_-]{1,64}$/;
function validateReplayItemId(value, maxBytes = 256) {
  if (value === undefined || value === null) return;
  if (!validBoundedChars(value, maxBytes, maxBytes) || /[\u0000-\u001f\u007f]/.test(value)) {
    fail('INVALID_INPUT_ITEM', 400, 'input.id');
  }
}
function validateReplayItemMeta(item, { allowCaller = false, allowAsync = false, maxIdBytes = 256 } = {}) {
  validateReplayItemId(item.id, maxIdBytes);
  if (item.status !== undefined && item.status !== null && item.status !== 'completed') {
    fail('INVALID_INPUT_STATUS', 400, 'input.status');
  }
  if (allowCaller && item.caller !== undefined && item.caller !== null) {
    if (!plainObject(item.caller) || Object.keys(item.caller).some(k => k !== 'type') || item.caller.type !== 'direct') {
      fail('UNSUPPORTED_PARAMETER', 400, 'input.caller');
    }
  }
  if (allowAsync && item.async !== undefined && item.async !== null && item.async !== false) {
    fail('UNSUPPORTED_PARAMETER', 400, 'input.async');
  }
}
function validateReasoningItem(item) {
  keys(item, ['type', 'id', 'status', 'summary', 'content', 'encrypted_content'], 'input');
  validateReplayItemMeta(item);
  if (item.summary !== undefined && item.summary !== null) {
    if (!Array.isArray(item.summary) || item.summary.length > MAX_REASONING_PARTS) fail('INVALID_REASONING_ITEM', 400, 'input.summary');
    for (const part of item.summary) {
      keys(part, ['type', 'text'], 'input.summary');
      if (part.type !== 'summary_text') fail('UNSUPPORTED_CONTENT_TYPE', 400, 'input.summary');
      strippedText(part.text, 'input.summary');
    }
  }
  if (item.content !== undefined && item.content !== null) {
    if (!Array.isArray(item.content) || item.content.length > MAX_REASONING_PARTS) fail('INVALID_REASONING_ITEM', 400, 'input.content');
    for (const part of item.content) {
      keys(part, ['type', 'text'], 'input.content');
      if (part.type !== 'reasoning_text') fail('UNSUPPORTED_CONTENT_TYPE', 400, 'input.content');
      strippedText(part.text, 'input.content');
    }
  }
  if (item.encrypted_content !== undefined && item.encrypted_content !== null) {
    strippedText(item.encrypted_content, 'input.encrypted_content');
  }
}

export function normalizeResponsesRequest(payload, { allowAutoModel = false, maxImages = MAX_IMAGES, nativeSearchMaxPromptBytes, toolLimits = undefined, defaultThinkingLevel, includePrompts = true } = {}) {
  const imageLimit = resolveMaxImages(maxImages);
  const resolvedToolLimits = toolLimits === undefined ? undefined : resolvePromptToolLimits(toolLimits);
  const imageCache = createValidatedImageCache();
  keys(payload, ['model', 'input', 'instructions', 'tools', 'tool_choice', 'thinking_level', 'reasoning_effort', 'stream', 'stream_options', 'store', 'parallel_tool_calls', 'reasoning', 'include', 'prompt_cache_key', 'prompt_cache_retention', 'safety_identifier', 'background', 'client_metadata', 'native_search', 'native_youtube', 'temperature', 'top_p', 'max_output_tokens', 'text', 'user', 'metadata', 'service_tier', 'truncation']);
  requestBudget(payload, { maxImages: imageLimit });
  validateInertOpenAIFields(payload, { responses: true });
  const { effectivePayload, ignoredSearchParameters } = normalizeResponsesWebSearchCompat(payload, resolvedToolLimits);
  const requested = requestedModel(effectivePayload);
  const ignoreEffort = typeof requested.alias === 'string' && ignoresThinkingInput(requested.alias, { nativeTool: requested.nativeTool });
  const compat = compatibility(effectivePayload, true, { ignoreEffort });
  const resolved = settings(effectivePayload, { allowAutoModel, defaultThinkingLevel });
  validateOpenAiStreamOptions(effectivePayload.stream_options, {
    stream: resolved.stream,
    allowIncludeUsage: false,
  });
  const response_format = normalizeResponsesText(effectivePayload.text);
  const messages = [];
  if (effectivePayload.instructions !== undefined && effectivePayload.instructions !== null) messages.push({ role: 'system', content: text(effectivePayload.instructions) });
  const input = typeof effectivePayload.input === 'string' ? [{ role: 'user', content: effectivePayload.input }] : effectivePayload.input;
  if (!Array.isArray(input) || !input.length) fail('INPUT_REQUIRED');
  if (input.length > MAX_MESSAGES) fail('REQUEST_TOO_LARGE', 413, 'input');
  const { tools, choice, callName, identities } = normalizeResponsesTools(effectivePayload, resolvedToolLimits);
  const deferredToolImages = [];
  let toolImageSeq = 0;
  const openCalls = new Map();
  const seenCalls = new Set();
  let hasNormalizedInput = false;
  const flushToolImages = () => {
    if (deferredToolImages.length) messages.push({ role: 'user', content: deferredToolImages.splice(0) });
  };
  const pushToolOutput = (callId, output) => {
    if (Array.isArray(output)) {
      const normalized = content(output, { user: true, responses: true, toolOutput: true, prefix: 'input.output', imageCache });
      if (Array.isArray(normalized)) {
        const toolTextParts = [];
        for (const part of normalized) {
          if (part.type === 'text') {
            toolTextParts.push(part.text);
          } else {
            const label = `[Tool image ${++toolImageSeq} for ${callId}]`;
            toolTextParts.push(toolTextParts.length ? `\n${label}\n` : label);
            deferredToolImages.push({ type: 'text', text: `${label}:` }, part);
          }
        }
        messages.push({ role: 'tool', tool_call_id: callId, content: toolTextParts.join('') });
      } else {
        messages.push({ role: 'tool', tool_call_id: callId, content: normalized });
      }
    } else {
      messages.push({ role: 'tool', tool_call_id: callId, content: text(output) });
    }
  };
  for (const item of input) {
    if (!plainObject(item)) fail('INVALID_INPUT_ITEM');
    // Replayed reasoning scratchpad items are validated and stripped transparently
    // without flushing deferred tool images or creating empty assistant messages.
    if (item.type === 'reasoning') {
      validateReasoningItem(item);
      continue;
    }
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      flushToolImages();
      hasNormalizedInput = true;
      let call;
      if (item.type === 'function_call') {
        keys(item, ['type', 'id', 'status', 'call_id', 'namespace', 'name', 'arguments', 'parsed_arguments', 'caller', 'async'], 'input');
        if (item.parsed_arguments !== undefined && item.parsed_arguments !== null) fail('UNSUPPORTED_PARAMETER', 400, 'input.parsed_arguments');
        validateReplayItemMeta(item, { allowCaller: true, allowAsync: true, maxIdBytes: MAX_TOOL_CALL_ID_BYTES });
        const callId = id(item.call_id);
        if (seenCalls.has(callId)) fail('INVALID_TOOL_CALL');
        const resolvedName = callName(item.name, item.namespace);
        seenCalls.add(callId);
        openCalls.set(callId, { kind: 'function_call', name: item.name, namespace: item.namespace ?? null });
        call = { id: callId, type: 'function', function: { name: resolvedName, arguments: item.arguments } };
      } else {
        keys(item, ['type', 'id', 'status', 'call_id', 'namespace', 'name', 'input', 'caller', 'async'], 'input');
        validateReplayItemMeta(item, { allowCaller: true, allowAsync: true, maxIdBytes: MAX_TOOL_CALL_ID_BYTES });
        const callId = id(item.call_id);
        if (seenCalls.has(callId)) fail('INVALID_TOOL_CALL');
        const rawInput = text(item.input);
        if (Buffer.byteLength(rawInput, 'utf8') > TOOL_LIMITS.bytes) fail('INVALID_TOOL_ARGUMENTS', 400, 'input.input');
        const wrapped = JSON.stringify({ input: rawInput });
        if (Buffer.byteLength(wrapped, 'utf8') > TOOL_LIMITS.bytes) fail('INVALID_TOOL_ARGUMENTS', 400, 'input.input');
        const resolvedName = callName(item.name, item.namespace);
        seenCalls.add(callId);
        openCalls.set(callId, { kind: 'custom_tool_call', name: item.name, namespace: item.namespace ?? null });
        call = { id: callId, type: 'function', function: { name: resolvedName, arguments: wrapped } };
      }
      const previous = messages.at(-1);
      if (previous?.role === 'assistant') (previous.tool_calls ??= []).push(call);
      else messages.push({ role: 'assistant', content: null, tool_calls: [call] });
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      hasNormalizedInput = true;
      const isFunctionOutput = item.type === 'function_call_output';
      keys(
        item,
        isFunctionOutput
          ? ['type', 'id', 'status', 'call_id', 'output', 'caller', 'name', 'namespace']
          : ['type', 'id', 'status', 'call_id', 'output', 'caller'],
        'input',
      );
      validateReplayItemMeta(item, { allowCaller: true, maxIdBytes: MAX_TOOL_CALL_ID_BYTES });
      if (isFunctionOutput) {
        if (item.name !== undefined && item.name !== null && (typeof item.name !== 'string' || !TOOL_IDENTIFIER_RE.test(item.name))) {
          fail('INVALID_TOOL_RESULT', 400, 'input.name');
        }
        if (item.namespace !== undefined && item.namespace !== null && (typeof item.namespace !== 'string' || !TOOL_IDENTIFIER_RE.test(item.namespace))) {
          fail('INVALID_TOOL_RESULT', 400, 'input.namespace');
        }
      }
      const callId = id(item.call_id);
      const expectedKind = isFunctionOutput ? 'function_call' : 'custom_tool_call';
      const openCall = openCalls.get(callId);
      if (openCall !== undefined && openCall.kind !== expectedKind) fail('INVALID_TOOL_RESULT');
      if (openCall === undefined) {
        // Avoid decoding base64/PNG images on unlinked outputs; normalizeChatRequest will reject
        // the orphan call_id with INVALID_TOOL_RESULT after validating earlier call arguments.
        messages.push({ role: 'tool', tool_call_id: callId, content: '' });
      } else {
        if (isFunctionOutput) {
          if (item.name !== undefined && item.name !== null && item.name !== openCall.name) {
            fail('INVALID_TOOL_RESULT', 400, 'input.name');
          }
          if (item.namespace !== undefined && item.namespace !== null && item.namespace !== openCall.namespace) {
            fail('INVALID_TOOL_RESULT', 400, 'input.namespace');
          }
        }
        openCalls.delete(callId);
        pushToolOutput(callId, item.output);
      }
    } else if (item.type === 'input_text') {
      flushToolImages();
      hasNormalizedInput = true;
      keys(item, ['type', 'text'], 'input'); messages.push({ role: 'user', content: text(item.text) });
    } else if (item.type === 'input_image' || item.type === 'input_file') {
      flushToolImages();
      hasNormalizedInput = true;
      messages.push({ role: 'user', content: content([item], { user: true, responses: true, prefix: 'input', imageCache }) });
    } else if (item.type === undefined || item.type === 'message') {
      flushToolImages();
      hasNormalizedInput = true;
      keys(item, ['type', 'id', 'status', 'role', 'content', 'phase'], 'input');
      validateReplayItemMeta(item);
      if (item.phase !== undefined && item.phase !== null) {
        if (item.role !== 'assistant' || !['commentary', 'final_answer'].includes(item.phase)) {
          fail('UNSUPPORTED_PARAMETER', 400, 'input.phase');
        }
      }
      const normalizedContent = content(item.content, { assistant: item.role === 'assistant', user: item.role === 'user', responses: true, prefix: 'input.content', imageCache });
      const previous = messages.at(-1);
      // A single OpenAI Responses turn can interleave assistant commentary messages
      // with parallel tool calls before tool outputs arrive; coalesce assistant text
      // onto the open assistant turn so sibling calls stay in one tool batch.
      if (openCalls.size > 0 && item.role === 'assistant' && previous?.role === 'assistant') {
        if (typeof normalizedContent === 'string' && normalizedContent.length) {
          previous.content = previous.content ? `${previous.content}\n${normalizedContent}` : normalizedContent;
        }
      } else {
        messages.push({ role: item.role, content: normalizedContent });
      }
    } else {
      fail('UNSUPPORTED_INPUT_TYPE', 400, 'input.type');
    }
  }
  flushToolImages();
  if (!hasNormalizedInput) fail('INPUT_REQUIRED', 400, 'input');
  if (messages.length > MAX_MESSAGES) fail('REQUEST_TOO_LARGE', 413, 'input');
  const { include: _include, ...inertCompat } = compat;
  const body = normalizeChatRequest({ ...resolved, ...inertCompat, ...(response_format ? { response_format } : {}), messages, tools, tool_choice: choice, [RESPONSE_TOOL_IDENTITIES]: identities, ...(ignoredSearchParameters.length ? { [IGNORED_SEARCH_PARAMETERS]: ignoredSearchParameters } : {}) }, { allowAutoModel, maxImages: imageLimit, nativeSearchMaxPromptBytes, toolLimits: resolvedToolLimits, defaultThinkingLevel, _imageCache: imageCache });
  if (!includePrompts) return { body };
  const projected = collectImageInputs(body.messages, undefined, imageCache, imageLimit).messages;
  return {
    body,
    systemPrompt: projected.filter(m => ['system', 'developer'].includes(m.role)).map(m => m.content).join('\n'),
    userPrompt: projected.filter(m => m.role === 'user').map(m => m.content).join('\n'),
  };
}
