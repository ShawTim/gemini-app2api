/** Zero-mutation, zero-secret shell snippet formatter for `gemini-gateway env`.
 * Prints safe POSIX `export` statements using `${GEMINI_GATEWAY_KEY:-<YOUR_GATEWAY_API_KEY>}`
 * without reading `state.json` or emitting stored credentials.
 */
import { fault } from './oauth-client-defaults.mjs';

export const GATEWAY_ENV_TARGETS = Object.freeze(['claude', 'codex', 'openai', 'gemini', 'all']);

export function resolveSafeGatewayEnvOrigin({ urlArg = null, env = process.env } = {}) {
  let raw = typeof urlArg === 'string' && urlArg.trim() ? urlArg.trim() : '';
  if (!raw) {
    raw =
      (typeof env?.GEMINI_GATEWAY_URL === 'string' && env.GEMINI_GATEWAY_URL.trim()) ||
      (typeof env?.GATEWAY_PUBLIC_ORIGIN === 'string' && env.GATEWAY_PUBLIC_ORIGIN.trim()) ||
      '';
  }
  if (!raw) {
    const rawPort = env?.PORT !== undefined && String(env.PORT).trim() !== '' ? String(env.PORT).trim() : '18989';
    if (!/^[1-9][0-9]{0,4}$/.test(rawPort) || Number(rawPort) > 65535) {
      throw fault('INVALID_GATEWAY_URL');
    }
    raw = `http://127.0.0.1:${rawPort}`;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw fault('INVALID_GATEWAY_URL');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== '/' && parsed.pathname !== '')
  ) {
    throw fault('INVALID_GATEWAY_URL');
  }
  const safeOrigin = parsed.origin;
  if (/["`$\\\r\n;|\s]/.test(safeOrigin)) {
    throw fault('INVALID_GATEWAY_URL');
  }
  return safeOrigin;
}

export function parseGatewayEnvArgs(args = []) {
  let target = 'all';
  let targetSet = false;
  let urlArg = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--url') {
      const next = args[++i];
      if (!next || next.startsWith('-')) throw fault('UNSUPPORTED_ARGUMENT');
      urlArg = next;
      continue;
    }
    if (typeof arg === 'string' && arg.startsWith('--url=')) {
      urlArg = arg.slice('--url='.length);
      if (!urlArg) throw fault('UNSUPPORTED_ARGUMENT');
      continue;
    }
    if (typeof arg !== 'string' || arg.startsWith('-') || targetSet) {
      throw fault('UNSUPPORTED_ARGUMENT');
    }
    const normalized = arg.trim().toLowerCase();
    if (!GATEWAY_ENV_TARGETS.includes(normalized)) {
      throw fault('UNSUPPORTED_ARGUMENT');
    }
    target = normalized;
    targetSet = true;
  }
  return { target, urlArg };
}

export function formatGatewayClientEnv(args = [], { env = process.env } = {}) {
  const { target, urlArg } = parseGatewayEnvArgs(args);
  const origin = resolveSafeGatewayEnvOrigin({ urlArg, env });
  const keyExpr = '${GEMINI_GATEWAY_KEY:-<YOUR_GATEWAY_API_KEY>}';

  const claudeBlock = [
    `export ANTHROPIC_BASE_URL="${origin}"`,
    `export ANTHROPIC_AUTH_TOKEN="${keyExpr}"`,
    'export ANTHROPIC_MODEL="gemini-neon"',
    'export ANTHROPIC_DEFAULT_HAIKU_MODEL="gemini-helium"',
  ].join('\n');

  const openaiBlock = [
    `export OPENAI_BASE_URL="${origin}/v1"`,
    `export OPENAI_API_KEY="${keyExpr}"`,
  ].join('\n');

  const geminiBlock = [
    `export GOOGLE_GEMINI_BASE_URL="${origin}"`,
    `export GEMINI_API_KEY="${keyExpr}"`,
  ].join('\n');

  if (target === 'claude') return claudeBlock;
  if (target === 'codex' || target === 'openai') return openaiBlock;
  if (target === 'gemini') return geminiBlock;

  return [
    '# Claude Code (eval "$(gemini-gateway env claude)")',
    claudeBlock,
    '',
    '# Codex CLI / OpenAI SDKs (eval "$(gemini-gateway env codex)")',
    openaiBlock,
    '',
    '# Gemini CLI / @google/genai (eval "$(gemini-gateway env gemini)")',
    geminiBlock,
  ].join('\n');
}
