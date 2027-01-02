// Shared ingress compatibility mapping from OpenAI Chat `web_search_options` and
// Responses `tools: [{ type: "web_search*" }]` into canonical `native_search`.
// Request-only compatibility: keeps caller-owned tool protocols function-only and
// never fabricates OpenAI `web_search_call` output items.
import { PROMPT_TOOL_LIMITS, resolvePromptToolLimits } from './prompt-tool-schema.mjs';
import { plainObject, protocolError } from './tool-protocol.mjs';

export const RESPONSES_WEB_SEARCH_TOOL_TYPES = Object.freeze(new Set([
  'web_search',
  'web_search_2025_08_26',
  'web_search_preview',
  'web_search_preview_2025_03_11',
]));
const SEARCH_CONTEXT_SIZES = Object.freeze(new Set(['low', 'medium', 'high']));
const CHAT_WEB_SEARCH_KEYS = Object.freeze(['search_context_size', 'user_location']);
const RESPONSES_WEB_SEARCH_KEYS = Object.freeze([
  'type',
  'search_context_size',
  'user_location',
  'filters',
  'external_web_access',
]);

export const IGNORED_SEARCH_PARAMETERS = Symbol('openaiIgnoredSearchParameters');

const fail = (code, param = null) => { throw protocolError(code, 400, param); };

export function hasNativeToolInput(payload) {
  return Boolean(
    payload &&
    (payload.native_search === true ||
      payload.native_search === 'auto' ||
      payload.native_youtube === true ||
      plainObject(payload.web_search_options)),
  );
}

export function collectOpenAiIgnoredParameters(body) {
  const ignoredTokenParameters = ['max_tokens', 'max_completion_tokens'].filter(
    key => body && typeof body === 'object' && body[key] !== undefined,
  );
  const ignoredSearchParameters = Array.isArray(body?.[IGNORED_SEARCH_PARAMETERS])
    ? [...body[IGNORED_SEARCH_PARAMETERS]]
    : [];
  const ignoredParameters = [...ignoredTokenParameters, ...ignoredSearchParameters];
  return { ignoredTokenParameters, ignoredSearchParameters, ignoredParameters };
}

export function buildIgnoredParameterHeaders(source, { lowercase = false } = {}) {
  const tokenParams = Array.isArray(source?.ignoredTokenParameters) ? source.ignoredTokenParameters : [];
  const allParams = Array.isArray(source?.ignoredParameters) && source.ignoredParameters.length
    ? source.ignoredParameters
    : tokenParams;
  if (!tokenParams.length && !allParams.length) return {};
  const tokenKey = lowercase ? 'x-gemini-token-limit' : 'X-Gemini-Token-Limit';
  const ignoredKey = lowercase ? 'x-gemini-ignored-parameters' : 'X-Gemini-Ignored-Parameters';
  return {
    ...(tokenParams.length ? { [tokenKey]: 'not-enforced' } : {}),
    ...(allParams.length ? { [ignoredKey]: allParams.join(', ') } : {}),
  };
}

function validateSearchContextSize(value, param) {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'string' || !SEARCH_CONTEXT_SIZES.has(value)) fail('UNSUPPORTED_PARAMETER', param);
  return true;
}

export function normalizeChatWebSearchCompat(payload) {
  const inherited = Array.isArray(payload?.[IGNORED_SEARCH_PARAMETERS])
    ? [...payload[IGNORED_SEARCH_PARAMETERS]]
    : [];
  const raw = payload?.web_search_options;
  if (raw === undefined || raw === null) {
    return { effectivePayload: payload, ignoredSearchParameters: inherited };
  }
  if (!plainObject(raw)) fail('UNSUPPORTED_PARAMETER', 'web_search_options');
  for (const key of Object.keys(raw)) {
    if (!CHAT_WEB_SEARCH_KEYS.includes(key)) fail('UNSUPPORTED_PARAMETER', `web_search_options.${key}`);
  }
  if (raw.user_location !== undefined && raw.user_location !== null) {
    fail('UNSUPPORTED_PARAMETER', 'web_search_options.user_location');
  }
  const ignoredSearchParameters = [...inherited];
  if (validateSearchContextSize(raw.search_context_size, 'web_search_options.search_context_size')) {
    ignoredSearchParameters.push('web_search_options.search_context_size');
  }
  if (payload.native_search !== undefined) fail('NATIVE_SEARCH_TOOL_CONFLICT', 'web_search_options');
  return {
    effectivePayload: { ...payload, native_search: true },
    ignoredSearchParameters,
  };
}

export function normalizeResponsesWebSearchCompat(payload, toolLimits = undefined) {
  const rawTools = payload?.tools;
  if (!Array.isArray(rawTools) || !rawTools.length) {
    return { effectivePayload: payload, ignoredSearchParameters: [] };
  }
  const searchTools = rawTools.filter(tool => plainObject(tool) && RESPONSES_WEB_SEARCH_TOOL_TYPES.has(tool.type));
  if (!searchTools.length) {
    return { effectivePayload: payload, ignoredSearchParameters: [] };
  }
  const limits = toolLimits === undefined ? PROMPT_TOOL_LIMITS : resolvePromptToolLimits(toolLimits);
  if (rawTools.length > limits.tools) fail('TOOL_SIZE_LIMIT', 'tools.count');
  if (Buffer.byteLength(JSON.stringify(rawTools)) > limits.declarationBytes) fail('TOOL_SIZE_LIMIT', 'tools.bytes');
  if (searchTools.length > 1) fail('INVALID_TOOL_DECLARATION', 'tools');
  if (rawTools.length > 1) fail('NATIVE_SEARCH_TOOL_CONFLICT', 'tools');

  const tool = searchTools[0];
  for (const key of Object.keys(tool)) {
    if (!RESPONSES_WEB_SEARCH_KEYS.includes(key)) fail('UNSUPPORTED_PARAMETER', `tools.${key}`);
  }
  if (tool.user_location !== undefined && tool.user_location !== null) {
    fail('UNSUPPORTED_PARAMETER', 'tools.user_location');
  }
  if (tool.filters !== undefined && tool.filters !== null) {
    fail('UNSUPPORTED_PARAMETER', 'tools.filters');
  }
  if (tool.external_web_access !== undefined && tool.external_web_access !== null && tool.external_web_access !== true) {
    fail('UNSUPPORTED_PARAMETER', 'tools.external_web_access');
  }
  const ignoredSearchParameters = [];
  if (validateSearchContextSize(tool.search_context_size, 'tools.search_context_size')) {
    ignoredSearchParameters.push('tools.search_context_size');
  }
  if (payload.native_search !== undefined) fail('NATIVE_SEARCH_TOOL_CONFLICT', 'tools');

  const choice = payload.tool_choice;
  let nativeSearchMode;
  if (choice === undefined || choice === 'auto') {
    nativeSearchMode = 'auto';
  } else if (choice === 'required') {
    nativeSearchMode = true;
  } else if (choice === 'none') {
    nativeSearchMode = undefined;
  } else if (
    plainObject(choice) &&
    Object.keys(choice).length === 1 &&
    choice.type === tool.type
  ) {
    nativeSearchMode = true;
  } else {
    fail('UNSUPPORTED_TOOL_CHOICE', 'tool_choice');
  }

  return {
    effectivePayload: {
      ...payload,
      tools: [],
      tool_choice: 'auto',
      ...(nativeSearchMode !== undefined ? { native_search: nativeSearchMode } : {}),
    },
    ignoredSearchParameters: nativeSearchMode !== undefined ? ignoredSearchParameters : [],
  };
}
