import { L } from './i18n.js';
import {
  DEMO,
  GITHUB_REPO_URL,
  S,
  D,
  el,
  badge,
  notice,
  icon,
  gatewayOrigin,
  mcpEndpointEnabled,
  openDialog,
  toast,
  safeError,
} from './state.js';

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const CCSWITCH_PROVIDER_TARGETS = Object.freeze([
  Object.freeze({ app: 'claude', label: 'Claude Code', usesV1: false }),
  Object.freeze({ app: 'codex', label: 'Codex', usesV1: true }),
  Object.freeze({ app: 'agy', label: 'Antigravity', usesV1: false }),
  Object.freeze({ app: 'opencode', label: 'OpenCode', usesV1: true, apiFormat: 'openai_responses' }),
  Object.freeze({ app: 'pi', label: 'Pi', usesV1: true, apiFormat: 'openai_responses' }),
  Object.freeze({ app: 'openclaw', label: 'OpenClaw', usesV1: true, apiFormat: 'openai_responses' }),
]);

const CCSWITCH_DEFAULT_MCP_APPS = 'claude,codex,agy,opencode';

function utf8Bytes(input) {
  const str = String(input ?? '');
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const low = str.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i++;
      }
    }
    if (code <= 0x7f) {
      bytes.push(code);
    } else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code <= 0xffff) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return bytes;
}

function encodeCcSwitchBase64Url(input) {
  const bytes = utf8Bytes(input);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    out += BASE64URL_ALPHABET[b0 >> 2];
    out += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (has1) out += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)];
    if (has2) out += BASE64URL_ALPHABET[b2 & 0x3f];
  }
  return out;
}

function normalizeCcSwitchOrigin(rawOrigin) {
  const cleaned = String(rawOrigin || '').trim().replace(/\/v1(?:beta)?\/?$/, '').replace(/\/+$/, '');
  if (!cleaned) return '';
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return '';
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return '';
  }
  return parsed.origin;
}

function hasDynamicCcSwitchReference(value) {
  const s = String(value ?? '');
  if (!s || s.trimStart().startsWith('!')) return true;
  if (s.includes('${') || s.includes('{env:') || s.includes('{file:')) return true;
  return /\$[A-Za-z_]/.test(s);
}

function detectWindowsClient(nav = globalThis.navigator) {
  const platform = String(nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || '');
  return /\bwin(?:32|64|dows)\b/i.test(platform);
}

function buildCcSwitchProviderUrl({
  app,
  origin,
  apiKey,
  name = 'Gemini App2API',
  model = 'gemini-neon',
  haikuModel = 'gemini-helium',
} = {}) {
  const target = CCSWITCH_PROVIDER_TARGETS.find(item => item.app === app);
  const cleanOrigin = normalizeCcSwitchOrigin(origin);
  const cleanKey = String(apiKey || '').trim();
  const cleanName = String(name || 'Gemini App2API').trim() || 'Gemini App2API';
  const cleanModel = String(model || 'gemini-neon').trim() || 'gemini-neon';
  const cleanHaiku = String(haikuModel || 'gemini-helium').trim() || 'gemini-helium';
  if (!target || !cleanOrigin || !cleanKey) return '';
  if ([cleanName, cleanOrigin, cleanKey, cleanModel, cleanHaiku].some(hasDynamicCcSwitchReference)) return '';
  const endpoint = target.usesV1 ? `${cleanOrigin}/v1` : cleanOrigin;
  const params = new URLSearchParams([
    ['resource', 'provider'],
    ['app', target.app],
    ['name', cleanName],
    ['homepage', GITHUB_REPO_URL],
    ['endpoint', endpoint],
    ['apiKey', cleanKey],
    ['icon', 'gemini'],
    ['model', cleanModel],
  ]);
  if (target.app === 'claude') {
    params.set('sonnetModel', cleanModel);
    params.set('opusModel', cleanModel);
    params.set('haikuModel', cleanHaiku);
  }
  if (target.apiFormat) {
    params.set('apiFormat', target.apiFormat);
  }
  return `ccswitch://v1/import?${params.toString()}`;
}

function buildCcSwitchDirectMcpUrl({
  apps = CCSWITCH_DEFAULT_MCP_APPS,
  isWindows = detectWindowsClient(),
  extraArgs = [],
} = {}) {
  const cleanApps = String(apps || CCSWITCH_DEFAULT_MCP_APPS).trim() || CCSWITCH_DEFAULT_MCP_APPS;
  const npxArgs = ['-y', 'mcp-gemini-app', ...extraArgs.filter(a => typeof a === 'string' && a.length > 0)];
  const serverSpec = isWindows
    ? { type: 'stdio', command: 'cmd', args: ['/c', 'npx', ...npxArgs] }
    : { type: 'stdio', command: 'npx', args: npxArgs };
  const config = encodeCcSwitchBase64Url(JSON.stringify({ mcpServers: { 'gemini-app': serverSpec } }));
  const params = new URLSearchParams([
    ['resource', 'mcp'],
    ['apps', cleanApps],
    ['enabled', 'true'],
    ['config', config],
  ]);
  return `ccswitch://v1/import?${params.toString()}`;
}

function buildCcSwitchGatewayHttpMcpUrl({
  origin,
  apiKey,
  apps = CCSWITCH_DEFAULT_MCP_APPS,
} = {}) {
  const cleanOrigin = normalizeCcSwitchOrigin(origin);
  const cleanKey = String(apiKey || '').trim();
  const cleanApps = String(apps || CCSWITCH_DEFAULT_MCP_APPS).trim() || CCSWITCH_DEFAULT_MCP_APPS;
  if (!cleanOrigin || !cleanKey || hasDynamicCcSwitchReference(cleanKey)) return '';
  const payload = {
    mcpServers: {
      'gemini-app2api': {
        type: 'http',
        url: `${cleanOrigin}/mcp`,
        headers: { Authorization: `Bearer ${cleanKey}` },
      },
    },
  };
  const params = new URLSearchParams([
    ['resource', 'mcp'],
    ['apps', cleanApps],
    ['enabled', 'true'],
    ['config', encodeCcSwitchBase64Url(JSON.stringify(payload))],
  ]);
  return `ccswitch://v1/import?${params.toString()}`;
}

function ccSwitchDirectMcpButton(attrs = {}) {
  const href = buildCcSwitchDirectMcpUrl();
  return el(
    'a',
    {
      href,
      class: 'button compact',
      'data-ccswitch-mcp': 'direct',
      title: L(
        'Standalone Direct-OAuth npx -y mcp-gemini-app (for Gateway /mcp + API key, use API Keys → CC Switch).',
        '獨立 Direct-OAuth npx -y mcp-gemini-app（如需匯入閘道 /mcp 與 API 金鑰，請到「API 金鑰 → CC Switch」）。',
        '独立 Direct-OAuth npx -y mcp-gemini-app（如需导入网关 /mcp 与 API 密钥，请前往「API 密钥 → CC Switch」）。',
      ),
      ...attrs,
    },
    icon('arrow'),
    L('Direct-OAuth MCP → CC Switch', '匯入 Direct MCP 至 CC Switch', '导入 Direct MCP 至 CC Switch'),
  );
}

function ccSwitchKeyImportBox(secret, { origin = gatewayOrigin('') } = {}) {
  const cleanOrigin = normalizeCcSwitchOrigin(origin);
  const links = [];
  const makeLink = (label, href, targetId) => {
    const anchor = el(
      'a',
      {
        href,
        class: 'button compact ccswitch-link',
        'data-ccswitch-target': targetId,
      },
      icon('arrow'),
      label,
    );
    links.push(anchor);
    return anchor;
  };

  const targetNodes = cleanOrigin
    ? CCSWITCH_PROVIDER_TARGETS.map(target => {
        const href = buildCcSwitchProviderUrl({ app: target.app, origin: cleanOrigin, apiKey: secret });
        return href ? makeLink(target.label, href, target.app) : null;
      }).filter(Boolean)
    : [];

  if (cleanOrigin && mcpEndpointEnabled()) {
    const mcpHref = buildCcSwitchGatewayHttpMcpUrl({ origin: cleanOrigin, apiKey: secret });
    if (mcpHref) targetNodes.push(makeLink('Gateway MCP (/mcp)', mcpHref, 'mcp-http'));
  }

  const node = el(
    'div',
    { class: 'ccswitch-box', 'data-ccswitch-box': 'provider' },
    el('span', { class: 'eyebrow' }, L('ONE-CLICK IMPORT · CC SWITCH', '一鍵匯入 · CC SWITCH', '一键导入 · CC SWITCH')),
    targetNodes.length
      ? el('div', { class: 'ccswitch-links' }, targetNodes)
      : el('p', { class: 'help' }, L('Open this console via HTTP(S) to generate CC Switch provider deep links.', '請透過 HTTP(S) 開啟此管理台以產生 CC Switch 匯入連結。', '请通过 HTTP(S) 打开此管理台以生成 CC Switch 导入链接。')),
    el(
      'p',
      { class: 'help' },
      L(
        'Opens the local CC Switch desktop app confirmation dialog with this endpoint, API key, and gemini-neon / gemini-helium defaults.',
        '開啟本機 CC Switch 桌面應用的確認視窗，自動預填此端點、API 金鑰及 gemini-neon／gemini-helium 預設模型。',
        '打开本机 CC Switch 桌面应用的确认窗口，自动预填此端点、API 密钥及 gemini-neon / gemini-helium 默认模型。',
      ),
    ),
  );

  const scrub = () => {
    for (const anchor of links) anchor.removeAttribute('href');
  };
  return { node, scrub };
}

async function openCcSwitchKeyDialog(k, fetchKeySecret) {
  if (DEMO) {
    openDialog(
      L('Import into CC Switch', '匯入至 CC Switch', '导入至 CC Switch'),
      L(
        'Demo API keys are synthetic placeholders and are not valid credentials. You can still test one-click Direct-OAuth MCP import below.',
        '示範模式的 API 金鑰為合成佔位值，並非有效憑證。你仍可在下方測試免金鑰 Direct-OAuth MCP 一鍵匯入。',
        '演示模式的 API 密钥为合成占位值，并非有效凭证。你仍可在下方测试免密钥 Direct-OAuth MCP 一键导入。',
      ),
      el(
        'div',
        { class: 'form-stack' },
        notice(L('Run a live local gateway to import real provider API keys into CC Switch.', '請於本機啟動真實閘道以將有效 API 金鑰匯入 CC Switch。', '请在本机启动真实网关以将有效 API 密钥导入 CC Switch。'), 'amber'),
        el('div', { class: 'row' }, ccSwitchDirectMcpButton({ id: 'ccswitch-demo-direct-mcp' })),
      ),
      null,
    );
    return;
  }
  if (!S.authenticated || k?.copyable === false) return;
  const epoch = S.epoch, routeEpoch = S.routeEpoch, startRoute = S.route;
  const stale = () =>
    epoch !== S.epoch ||
    routeEpoch !== S.routeEpoch ||
    !S.authenticated ||
    S.route !== startRoute ||
    (Array.isArray(S.keys) && !S.keys.some(item => item.id === k.id && !item.revokedAt));
  try {
    const secret = await fetchKeySecret(k);
    if (stale()) return;
    const { node, scrub } = ccSwitchKeyImportBox(secret);
    openDialog(
      L('Import into CC Switch', '匯入至 CC Switch', '导入至 CC Switch'),
      L(
        'Select a target client to launch CC Switch confirmation. Your API key is embedded only in these temporary links and cleared when this dialog closes.',
        '選擇目標客戶端以開啟 CC Switch 確認視窗。API 金鑰僅存在於此暫時連結中，關閉視窗時會即時清除。',
        '选择目标客户端以打开 CC Switch 确认窗口。API 密钥仅存在于此临时链接中，关闭窗口时会立即清除。',
      ),
      el(
        'div',
        { class: 'form-stack' },
        el('div', { class: 'dialog-context' }, el('strong', {}, k.label || '—'), k.preview && [' · ', badge(k.preview)]),
        node,
      ),
      null,
    );
    D.cleanup = scrub;
  } catch (error) {
    if (!stale()) toast(safeError(error));
  }
}

export {
  CCSWITCH_PROVIDER_TARGETS,
  CCSWITCH_DEFAULT_MCP_APPS,
  encodeCcSwitchBase64Url,
  buildCcSwitchProviderUrl,
  buildCcSwitchDirectMcpUrl,
  buildCcSwitchGatewayHttpMcpUrl,
  ccSwitchDirectMcpButton,
  ccSwitchKeyImportBox,
  openCcSwitchKeyDialog,
};
