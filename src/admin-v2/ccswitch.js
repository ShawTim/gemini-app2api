import { L } from './i18n.js';
import {
  DEMO,
  GITHUB_REPO_URL,
  S,
  D,
  el,
  btn,
  badge,
  notice,
  icon,
  gatewayOrigin,
  mcpEndpointEnabled,
  openDialog,
  closeDialog,
  toast,
  safeError,
  api,
  hooks,
} from './state.js';
import { modelExcludedByPlan } from './accounts.js';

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
const CCSWITCH_DOWNLOAD_URL = 'https://github.com/farion1231/cc-switch/releases/latest';

function ccSwitchInstallHint() {
  return el(
    'p',
    { class: 'help', 'data-ccswitch-install-hint': '1' },
    L('Requires the CC Switch desktop app (', '需要安裝 CC Switch 桌面應用（', '需要安装 CC Switch 桌面应用（'),
    el(
      'a',
      { href: CCSWITCH_DOWNLOAD_URL, target: '_blank', rel: 'noopener noreferrer' },
      L('Get CC Switch ↗', '下載 CC Switch ↗', '下载 CC Switch ↗'),
    ),
    L('). If you do not use CC Switch, copy the config or API key directly instead.', '）。如未使用 CC Switch，可直接複製配置或 API 金鑰。', '）。如未使用 CC Switch，可直接复制配置或 API 密钥。'),
  );
}

function ccSwitchLaunchToast() {
  toast(
    L(
      'Opening CC Switch… If nothing happens, install CC Switch or copy your API key manually.',
      '正在喚起 CC Switch… 如無反應，請先安裝 CC Switch 或改為手動複製金鑰。',
      '正在唤起 CC Switch… 如无反应，请先安装 CC Switch 或改为手动复制密钥。',
    ),
  );
}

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

function fnv1a32Hex(input) {
  let hash = 0x811c9dc5;
  for (const b of utf8Bytes(input)) {
    hash ^= b;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function sanitizeCcSwitchIdPart(value, maxLen = 16) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
}

function buildCcSwitchGatewayMcpServerId({ origin, keyId = '' } = {}) {
  const cleanOrigin = normalizeCcSwitchOrigin(origin);
  if (!cleanOrigin) return 'gemini-app2api';
  const originHash = fnv1a32Hex(cleanOrigin);
  const keySlug = sanitizeCcSwitchIdPart(keyId, 16);
  return keySlug ? `gemini-app2api-${originHash}-${keySlug}` : `gemini-app2api-${originHash}`;
}

function buildCcSwitchDirectMcpServerId({ profile = 'default', enableYoutube = false } = {}) {
  const cleanProfile = sanitizeCcSwitchIdPart(profile, 24);
  const parts = ['gemini-app'];
  if (cleanProfile && cleanProfile !== 'default') parts.push(cleanProfile);
  if (enableYoutube) parts.push('yt');
  return parts.join('-');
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

function resolveCcSwitchDefaultModels(allowedAccountIds = null, accounts = S.accounts || S.overview?.accounts || []) {
  const list = Array.isArray(accounts) ? accounts : [];
  const scoped = Array.isArray(allowedAccountIds)
    ? list.filter(a => allowedAccountIds.includes(a.id))
    : list;
  const active = scoped.filter(a => a.enabled);
  const pool = active.length ? active : scoped;
  if (!pool.length) return { model: 'gemini-neon', haikuModel: 'gemini-helium' };
  const supports = m => pool.some(a => !modelExcludedByPlan(a, m));
  const model = supports('gemini-neon')
    ? 'gemini-neon'
    : supports('gemini-carbon')
      ? 'gemini-carbon'
      : supports('gemini-helium')
        ? 'gemini-helium'
        : 'gemini-auto';
  const haikuModel = supports('gemini-helium') ? 'gemini-helium' : 'gemini-auto';
  return { model, haikuModel };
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
  profile = 'default',
  enableYoutube = false,
  extraArgs = [],
} = {}) {
  const cleanApps = String(apps || CCSWITCH_DEFAULT_MCP_APPS).trim() || CCSWITCH_DEFAULT_MCP_APPS;
  const cleanProfile = String(profile || 'default').trim() || 'default';
  const npxArgs = [
    '-y',
    'mcp-gemini-app',
    ...(cleanProfile !== 'default' ? ['--profile', cleanProfile] : []),
    ...(enableYoutube ? ['--enable-youtube'] : []),
    ...extraArgs.filter(a => typeof a === 'string' && a.length > 0),
  ];
  const serverSpec = isWindows
    ? { type: 'stdio', command: 'cmd', args: ['/c', 'npx', ...npxArgs] }
    : { type: 'stdio', command: 'npx', args: npxArgs };
  const serverId = buildCcSwitchDirectMcpServerId({ profile: cleanProfile, enableYoutube });
  const config = encodeCcSwitchBase64Url(JSON.stringify({ mcpServers: { [serverId]: serverSpec } }));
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
  keyId = '',
  apps = CCSWITCH_DEFAULT_MCP_APPS,
} = {}) {
  const cleanOrigin = normalizeCcSwitchOrigin(origin);
  const cleanKey = String(apiKey || '').trim();
  const cleanApps = String(apps || CCSWITCH_DEFAULT_MCP_APPS).trim() || CCSWITCH_DEFAULT_MCP_APPS;
  if (!cleanOrigin || !cleanKey || hasDynamicCcSwitchReference(cleanKey)) return '';
  const serverId = buildCcSwitchGatewayMcpServerId({ origin: cleanOrigin, keyId });
  const payload = {
    mcpServers: {
      [serverId]: {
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

function launchCcSwitchUrl(url) {
  if (!url || !url.startsWith('ccswitch://v1/import?')) return false;
  if (typeof hooks.launchCcSwitchUrl === 'function') {
    hooks.launchCcSwitchUrl(url);
    ccSwitchLaunchToast();
    return true;
  }
  const anchor = el('a', { href: url });
  if (typeof anchor.click === 'function') anchor.click();
  anchor.removeAttribute('href');
  ccSwitchLaunchToast();
  return true;
}

function ccSwitchDirectMcpButton(attrs = {}) {
  const href = buildCcSwitchDirectMcpUrl();
  return el(
    'a',
    {
      href,
      class: 'button compact',
      'data-ccswitch-mcp': 'standalone',
      onclick: () => ccSwitchLaunchToast(),
      title: L(
        'Installs standalone npx -y mcp-gemini-app (uses your MCP profile connection mode; for Gateway /mcp + API key, use API Keys → CC Switch).',
        '安裝獨立 npx -y mcp-gemini-app（沿用你的 MCP profile 連線模式；如需匯入閘道 /mcp 與 API 金鑰，請到「API 金鑰 → CC Switch」）。',
        '安装独立 npx -y mcp-gemini-app（沿用你的 MCP profile 连接模式；如需导入网关 /mcp 与 API 密钥，请前往「API 密钥 → CC Switch」）。',
      ),
      ...attrs,
    },
    icon('arrow'),
    L('Standalone MCP (stdio) → CC Switch', '匯入獨立 MCP (stdio) 至 CC Switch', '导入独立 MCP (stdio) 至 CC Switch'),
  );
}

function ccSwitchKeyImportBox(secret, { origin = gatewayOrigin(''), keyId = '', allowedAccountIds = null } = {}) {
  const cleanOrigin = normalizeCcSwitchOrigin(origin);
  const { model, haikuModel } = resolveCcSwitchDefaultModels(allowedAccountIds);
  const secretBox = { value: String(secret || '').trim() };
  const buttons = [];

  const makeAction = (label, targetId, buildUrl) => {
    const control = btn(
      [icon('arrow'), label],
      () => {
        if (!secretBox.value) return;
        const url = buildUrl(secretBox.value);
        if (url) launchCcSwitchUrl(url);
      },
      { class: 'compact ccswitch-link', 'data-ccswitch-target': targetId },
    );
    buttons.push(control);
    return control;
  };

  const targetNodes = cleanOrigin && secretBox.value
    ? CCSWITCH_PROVIDER_TARGETS.map(target =>
        makeAction(target.label, target.app, liveKey =>
          buildCcSwitchProviderUrl({ app: target.app, origin: cleanOrigin, apiKey: liveKey, model, haikuModel }),
        ),
      )
    : [];

  if (cleanOrigin && secretBox.value && mcpEndpointEnabled()) {
    targetNodes.push(
      makeAction('Gateway MCP (/mcp)', 'mcp-http', liveKey =>
        buildCcSwitchGatewayHttpMcpUrl({ origin: cleanOrigin, apiKey: liveKey, keyId }),
      ),
    );
  }

  const modelSummary = model === haikuModel ? model : `${model} / ${haikuModel}`;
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
        `Built on click only (not placed in DOM links). Passes this endpoint, API key, and ${modelSummary} defaults to the local CC Switch confirmation dialog. If an MCP server ID already exists in CC Switch, remove or edit it there to replace settings.`,
        `點擊按鈕時才即時產生連結（不會預先寫入頁面連結），將此端點、API 金鑰與 ${modelSummary} 預設模型傳送至本機 CC Switch 確認視窗。如 CC Switch 已存在相同 MCP 伺服器 ID，請先於 CC Switch 編輯或移除舊項目。`,
        `点击按钮时才即时生成链接（不会预先写入页面链接），将此端点、API 密钥与 ${modelSummary} 默认模型传送至本机 CC Switch 确认窗口。如 CC Switch 已存在相同 MCP 服务器 ID，请先在 CC Switch 中编辑或移除旧项目。`,
      ),
    ),
    ccSwitchInstallHint(),
  );

  const scrub = () => {
    secretBox.value = '';
    for (const control of buttons) control.disabled = true;
  };
  return { node, scrub, model, haikuModel };
}

async function openCcSwitchKeyDialog(k, fetchKeySecret) {
  if (DEMO) {
    openDialog(
      L('Import into CC Switch', '匯入至 CC Switch', '导入至 CC Switch'),
      L(
        'Demo API keys are synthetic placeholders and are not valid credentials. You can still test standalone MCP (stdio) import below.',
        '示範模式的 API 金鑰為合成佔位值，並非有效憑證。你仍可在下方測試獨立 MCP (stdio) 一鍵匯入。',
        '演示模式的 API 密钥为合成占位值，并非有效凭证。你仍可在下方测试独立 MCP (stdio) 一键导入。',
      ),
      el(
        'div',
        { class: 'form-stack' },
        notice(L('Run a live local gateway to import real provider API keys into CC Switch.', '請於本機啟動真實閘道以將有效 API 金鑰匯入 CC Switch。', '请在本机启动真实网关以将有效 API 密钥导入 CC Switch。'), 'amber'),
        el('div', { class: 'row' }, ccSwitchDirectMcpButton({ id: 'ccswitch-demo-direct-mcp' })),
        ccSwitchInstallHint(),
      ),
      null,
    );
    return;
  }
  if (!S.authenticated || k?.copyable === false) return;
  const epoch = S.epoch, routeEpoch = S.routeEpoch, startRoute = S.route;
  openDialog(
    L('Import into CC Switch', '匯入至 CC Switch', '导入至 CC Switch'),
    L('Loading API key for local CC Switch handoff…', '正在讀取 API 金鑰以準備本機 CC Switch 匯入…', '正在读取 API 密钥以准备本机 CC Switch 导入…'),
    el('div', { class: 'loading' }, L('Loading…', '載入中…', '加载中…')),
    null,
  );
  const dialogGen = D.generation;
  const stale = () =>
    epoch !== S.epoch ||
    routeEpoch !== S.routeEpoch ||
    D.generation !== dialogGen ||
    !S.authenticated ||
    S.route !== startRoute ||
    (Array.isArray(S.keys) && !S.keys.some(item => item.id === k.id && !item.revokedAt));
  try {
    const secret = await fetchKeySecret(k);
    if (stale()) return;
    const { node, scrub } = ccSwitchKeyImportBox(secret, {
      keyId: k.id,
      allowedAccountIds: k.allowedAccountIds,
    });
    openDialog(
      L('Import into CC Switch', '匯入至 CC Switch', '导入至 CC Switch'),
      L(
        'Select a target client to pass this endpoint and API key to the local CC Switch confirmation dialog. No key is embedded in page links before you click.',
        '選擇目標客戶端以將此端點與 API 金鑰傳送至本機 CC Switch 確認視窗。點擊前不會將金鑰寫入頁面連結。',
        '选择目标客户端以将此端点与 API 密钥传送至本机 CC Switch 确认窗口。点击前不会将密钥写入页面链接。',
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
    if (!stale()) { closeDialog(); toast(safeError(error)); }
  }
}

async function openCcSwitchPickerDialog(fetchKeySecret) {
  if (DEMO) {
    await openCcSwitchKeyDialog(null, fetchKeySecret);
    return;
  }
  if (!S.authenticated) return;
  const epoch = S.epoch, routeEpoch = S.routeEpoch, startRoute = S.route;
  let keys = Array.isArray(S.keys) ? S.keys : null;
  if (!keys) {
    openDialog(
      L('Import into CC Switch', '匯入至 CC Switch', '导入至 CC Switch'),
      L('Loading active API keys…', '正在讀取有效 API 金鑰…', '正在读取有效 API 密钥…'),
      el('div', { class: 'loading' }, L('Loading…', '載入中…', '加载中…')),
      null,
    );
    const dialogGen = D.generation;
    const stale = () =>
      epoch !== S.epoch ||
      routeEpoch !== S.routeEpoch ||
      D.generation !== dialogGen ||
      !S.authenticated ||
      S.route !== startRoute;
    try {
      const result = await api('/keys');
      if (stale()) return;
      if (!Array.isArray(result?.keys)) throw { code: 'INVALID_RESPONSE' };
      S.keys = result.keys;
      keys = result.keys;
    } catch (error) {
      if (!stale()) { closeDialog(); toast(safeError(error)); }
      return;
    }
  }
  const copyable = keys.filter(k => !k.revokedAt && k.copyable !== false);
  if (copyable.length === 1) {
    await openCcSwitchKeyDialog(copyable[0], fetchKeySecret);
    return;
  }
  if (copyable.length === 0) {
    const hasLegacy = keys.some(k => !k.revokedAt && k.copyable === false);
    openDialog(
      L('Import into CC Switch', '匯入至 CC Switch', '导入至 CC Switch'),
      hasLegacy
        ? L(
            'Only legacy hashed API keys exist on this gateway. Create a new copyable key to enable one-click provider import, or import standalone MCP (stdio) below.',
            '此閘道目前只有舊版雜湊金鑰。請建立新金鑰以支援一鍵匯入供應商，或直接在下方匯入獨立 MCP (stdio)。',
            '此网关目前只有旧版哈希密钥。请创建新密钥以支持一键导入供应商，或直接在下方导入独立 MCP (stdio)。',
          )
        : L(
            'Create an API key first to import Gateway providers (Claude Code, Codex, Antigravity, OpenCode, Pi, OpenClaw), or import standalone MCP (stdio) without a key below.',
            '請先建立一把 API 金鑰以匯入閘道供應商（Claude Code、Codex、Antigravity、OpenCode、Pi、OpenClaw），或直接在下方免金鑰匯入獨立 MCP (stdio)。',
            '请先创建一把 API 密钥以导入网关供应商（Claude Code、Codex、Antigravity、OpenCode、Pi、OpenClaw），或直接在下方免密钥导入独立 MCP (stdio)。',
          ),
      el(
        'div',
        { class: 'form-stack' },
        el('div', { class: 'row' }, btn([icon('plus'), L('Create API key', '建立 API 金鑰', '创建 API 密钥')], () => hooks.createKey(), { id: 'ccswitch-create-key', class: 'primary' }), ccSwitchDirectMcpButton({ id: 'ccswitch-empty-standalone-mcp' })),
        ccSwitchInstallHint(),
      ),
      null,
    );
    return;
  }
  openDialog(
    L('Import into CC Switch', '匯入至 CC Switch', '导入至 CC Switch'),
    L(
      'Choose which API key to import into CC Switch, or use standalone MCP (stdio) below.',
      '選擇要匯入至 CC Switch 的 API 金鑰，或在下方匯入獨立 MCP (stdio)。',
      '选择要导入至 CC Switch 的 API 密钥，或在下方导入独立 MCP (stdio)。',
    ),
    el(
      'div',
      { class: 'form-stack' },
      el(
        'div',
        { class: 'ccswitch-key-list', 'data-ccswitch-key-picker': '1' },
        copyable.map(k =>
          btn(
            [
              el('strong', {}, k.label || '—'),
              k.preview && badge(k.preview),
              icon('arrow'),
            ],
            () => openCcSwitchKeyDialog(k, fetchKeySecret),
            { class: 'ccswitch-key-option', 'data-ccswitch-pick-key': k.id },
          ),
        ),
      ),
      el('div', { class: 'row' }, ccSwitchDirectMcpButton({ id: 'ccswitch-picker-standalone-mcp' })),
      ccSwitchInstallHint(),
    ),
    null,
  );
}

export {
  CCSWITCH_PROVIDER_TARGETS,
  CCSWITCH_DEFAULT_MCP_APPS,
  encodeCcSwitchBase64Url,
  buildCcSwitchGatewayMcpServerId,
  buildCcSwitchDirectMcpServerId,
  resolveCcSwitchDefaultModels,
  buildCcSwitchProviderUrl,
  buildCcSwitchDirectMcpUrl,
  buildCcSwitchGatewayHttpMcpUrl,
  launchCcSwitchUrl,
  ccSwitchDirectMcpButton,
  ccSwitchKeyImportBox,
  openCcSwitchKeyDialog,
  openCcSwitchPickerDialog,
};
