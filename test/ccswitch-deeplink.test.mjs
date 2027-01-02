import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, plain } from './helpers/admin-v2-static-helpers.mjs';
import { runMcpCli } from '../extensions/mcp/cli.js';

function findNodes(root, predicate, acc = []) {
  if (!root || typeof root !== 'object') return acc;
  if (predicate(root)) acc.push(root);
  if (Array.isArray(root.children)) {
    for (const child of root.children) findNodes(child, predicate, acc);
  }
  return acc;
}

function attachAttrTracker(f) {
  const origCreate = f.document.createElement;
  f.document.createElement = tag => {
    const node = origCreate(tag);
    const attrs = new Map();
    const listeners = new Map();
    node.tagName = String(tag).toUpperCase();
    node.setAttribute = (k, v) => { attrs.set(k, String(v)); };
    node.removeAttribute = k => { attrs.delete(k); };
    node.getAttribute = k => attrs.get(k) ?? null;
    node.addEventListener = (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    };
    node.click = () => {
      if (node.disabled) return;
      for (const fn of listeners.get('click') || []) fn({ preventDefault() {} });
    };
    return node;
  };
}

test('encodeCcSwitchBase64Url encodes ASCII and multibyte UTF-8 identically to Node base64url', () => {
  const f = fixture();
  for (const sample of [
    '',
    '{"mcpServers":{"gemini-app":{"type":"stdio","command":"npx","args":["-y","mcp-gemini-app"]}}}',
    'Gemini App2API · 一鍵匯入 · 🚀',
  ]) {
    assert.equal(f.encodeCcSwitchBase64Url(sample), Buffer.from(sample, 'utf8').toString('base64url'));
  }
});

test('buildCcSwitchProviderUrl generates valid ccswitch://v1/import URLs for all 6 coding agents and rejects unsafe dynamic references', () => {
  const f = fixture();
  const origin = 'http://127.0.0.1:18989/';
  const apiKey = 'test-key-fixture-12345';

  const claudeUrl = new URL(f.buildCcSwitchProviderUrl({ app: 'claude', origin, apiKey }));
  assert.equal(claudeUrl.protocol, 'ccswitch:');
  assert.equal(claudeUrl.hostname, 'v1');
  assert.equal(claudeUrl.pathname, '/import');
  assert.equal(claudeUrl.searchParams.get('resource'), 'provider');
  assert.equal(claudeUrl.searchParams.get('app'), 'claude');
  assert.equal(claudeUrl.searchParams.get('endpoint'), 'http://127.0.0.1:18989');
  assert.equal(claudeUrl.searchParams.get('apiKey'), apiKey);
  assert.equal(claudeUrl.searchParams.get('icon'), 'gemini');
  assert.equal(claudeUrl.searchParams.get('model'), 'gemini-neon');
  assert.equal(claudeUrl.searchParams.get('sonnetModel'), 'gemini-neon');
  assert.equal(claudeUrl.searchParams.get('opusModel'), 'gemini-neon');
  assert.equal(claudeUrl.searchParams.get('haikuModel'), 'gemini-helium');
  assert.equal(claudeUrl.searchParams.get('apiFormat'), null);

  const codexUrl = new URL(f.buildCcSwitchProviderUrl({ app: 'codex', origin: 'http://127.0.0.1:18989/v1/', apiKey }));
  assert.equal(codexUrl.searchParams.get('app'), 'codex');
  assert.equal(codexUrl.searchParams.get('endpoint'), 'http://127.0.0.1:18989/v1');
  assert.equal(codexUrl.searchParams.get('model'), 'gemini-neon');

  const agyUrl = new URL(f.buildCcSwitchProviderUrl({ app: 'agy', origin, apiKey }));
  assert.equal(agyUrl.searchParams.get('app'), 'agy');
  assert.equal(agyUrl.searchParams.get('endpoint'), 'http://127.0.0.1:18989');
  assert.equal(agyUrl.searchParams.get('model'), 'gemini-neon');

  for (const app of ['opencode', 'pi', 'openclaw']) {
    const u = new URL(f.buildCcSwitchProviderUrl({ app, origin, apiKey }));
    assert.equal(u.searchParams.get('app'), app);
    assert.equal(u.searchParams.get('endpoint'), 'http://127.0.0.1:18989/v1');
    assert.equal(u.searchParams.get('apiFormat'), 'openai_responses');
    assert.equal(u.searchParams.get('model'), 'gemini-neon');
  }

  assert.equal(f.buildCcSwitchProviderUrl({ app: 'unknown', origin, apiKey }), '');
  assert.equal(f.buildCcSwitchProviderUrl({ app: 'claude', origin: 'ftp://127.0.0.1:18989', apiKey }), '');
  assert.equal(f.buildCcSwitchProviderUrl({ app: 'claude', origin: 'http://u:p@127.0.0.1:18989', apiKey }), '');
  for (const badKey of ['', '!cat /etc/passwd', '${OPENAI_API_KEY}', '$HOME_KEY', '{env:SECRET}', '{file:/tmp/k}']) {
    assert.equal(f.buildCcSwitchProviderUrl({ app: 'pi', origin, apiKey: badKey }), '');
    assert.equal(f.buildCcSwitchGatewayHttpMcpUrl({ origin, apiKey: badKey }), '');
  }
});

test('MCP deep links distinguish Gateway origin/keyId and CLI profile/youtube flags without exposing secrets in server IDs', async () => {
  const f = fixture();

  // Default vs profiled/youtube Direct MCP IDs
  const defaultMcp = new URL(f.buildCcSwitchDirectMcpUrl({ isWindows: false }));
  const defaultDecoded = JSON.parse(Buffer.from(defaultMcp.searchParams.get('config'), 'base64url').toString('utf8'));
  assert.deepEqual(Object.keys(defaultDecoded.mcpServers), ['gemini-app']);

  const winProfileMcp = new URL(f.buildCcSwitchDirectMcpUrl({ isWindows: true, profile: 'work', enableYoutube: true }));
  const winDecoded = JSON.parse(Buffer.from(winProfileMcp.searchParams.get('config'), 'base64url').toString('utf8'));
  assert.deepEqual(Object.keys(winDecoded.mcpServers), ['gemini-app-work-yt']);
  assert.deepEqual(winDecoded.mcpServers['gemini-app-work-yt'], {
    type: 'stdio',
    command: 'cmd',
    args: ['/c', 'npx', '-y', 'mcp-gemini-app', '--profile', 'work', '--enable-youtube'],
  });

  // Gateway HTTP /mcp IDs differ across origins and rotated key IDs, and never contain the secret
  const gwA = new URL(f.buildCcSwitchGatewayHttpMcpUrl({ origin: 'http://127.0.0.1:18989', apiKey: 'secret-token-alpha', keyId: 'key_a1' }));
  const gwB = new URL(f.buildCcSwitchGatewayHttpMcpUrl({ origin: 'http://127.0.0.1:18989', apiKey: 'secret-token-beta', keyId: 'key_b2' }));
  const gwC = new URL(f.buildCcSwitchGatewayHttpMcpUrl({ origin: 'http://127.0.0.1:19999', apiKey: 'secret-token-alpha', keyId: 'key_a1' }));
  const idA = Object.keys(JSON.parse(Buffer.from(gwA.searchParams.get('config'), 'base64url').toString('utf8')).mcpServers)[0];
  const idB = Object.keys(JSON.parse(Buffer.from(gwB.searchParams.get('config'), 'base64url').toString('utf8')).mcpServers)[0];
  const idC = Object.keys(JSON.parse(Buffer.from(gwC.searchParams.get('config'), 'base64url').toString('utf8')).mcpServers)[0];
  assert.notEqual(idA, idB);
  assert.notEqual(idA, idC);
  assert.doesNotMatch(idA, /secret-token/);

  // CLI `mcp-gemini-app setup ccswitch` uses the same profile/youtube server ID and PowerShell Start-Process on Windows
  let out = '';
  let err = '';
  const code = await runMcpCli(['setup', 'ccswitch', '--profile', 'work', '--enable-youtube'], {
    env: {},
    stdout: { write: s => { out += s; } },
    stderr: { write: s => { err += s; } },
  });
  assert.equal(code, 0);
  assert.equal(err, '');
  const cliUrl = new URL(out.match(/ccswitch:\/\/v1\/import\?[^"'\s]+/)[0]);
  const cliDecoded = JSON.parse(Buffer.from(cliUrl.searchParams.get('config'), 'base64url').toString('utf8'));
  assert.deepEqual(Object.keys(cliDecoded.mcpServers), ['gemini-app-work-yt']);

  let winOut = '';
  const winCode = await runMcpCli(['setup', 'ccswitch'], {
    env: { OS: 'Windows_NT' },
    stdout: { write: s => { winOut += s; } },
    stderr: { write: () => {} },
  });
  assert.equal(winCode, 0);
  assert.match(winOut, /^# CC Switch[^\n]*\nStart-Process "ccswitch:\/\/v1\/import\?/);
  const winCliUrl = new URL(winOut.match(/ccswitch:\/\/v1\/import\?[^"'\s]+/)[0]);
  const winCliDecoded = JSON.parse(Buffer.from(winCliUrl.searchParams.get('config'), 'base64url').toString('utf8'));
  assert.equal(winCliDecoded.mcpServers['gemini-app'].command, 'cmd');
  assert.deepEqual(winCliDecoded.mcpServers['gemini-app'].args.slice(0, 2), ['/c', 'npx']);
});

test('resolveCcSwitchDefaultModels selects gemini-auto for Free-only key scopes and paid defaults otherwise', () => {
  const f = fixture();
  const accounts = [
    { id: 'acc-free', enabled: true, planExcludedModels: ['gemini-neon', 'gemini-carbon', 'gemini-helium'] },
    { id: 'acc-plus', enabled: true, planExcludedModels: ['gemini-neon', 'gemini-carbon'] },
    { id: 'acc-pro', enabled: true, planExcludedModels: [] },
  ];
  assert.deepEqual(plain(f.resolveCcSwitchDefaultModels(['acc-free'], accounts)), {
    model: 'gemini-auto',
    haikuModel: 'gemini-auto',
  });
  assert.deepEqual(plain(f.resolveCcSwitchDefaultModels(['acc-plus'], accounts)), {
    model: 'gemini-helium',
    haikuModel: 'gemini-helium',
  });
  assert.deepEqual(plain(f.resolveCcSwitchDefaultModels(['acc-pro'], accounts)), {
    model: 'gemini-neon',
    haikuModel: 'gemini-helium',
  });
  assert.deepEqual(plain(f.resolveCcSwitchDefaultModels(null, accounts)), {
    model: 'gemini-neon',
    haikuModel: 'gemini-helium',
  });
});

test('openCcSwitchKeyDialog guards async reveal races by D.generation, uses lazy click-only buttons, and scrubs secrets on close', async () => {
  const live = fixture(false, undefined, { location: { origin: 'http://127.0.0.1:18989', href: 'http://127.0.0.1:18989/admin/' } });
  attachAttrTracker(live);
  live.S.authenticated = true;
  live.S.route = 'keys';
  live.S.settings = { mcpEnabled: true };
  live.S.accounts = [{ id: 'acc-free', enabled: true, planExcludedModels: ['gemini-neon', 'gemini-carbon', 'gemini-helium'] }];
  live.S.keys = [
    { id: 'kA', label: 'Key A', preview: 'gsk_••••AAAA', copyable: true, allowedAccountIds: ['acc-free'] },
    { id: 'kB', label: 'Key B', preview: 'gsk_••••BBBB', copyable: true, allowedAccountIds: ['acc-free'] },
  ];

  const launched = [];
  live.hooks.launchCcSwitchUrl = url => { launched.push(url); };

  // Deferred promises to simulate out-of-order async reveal: A slow, B fast
  let resolveA, resolveB;
  const pendingA = live.openCcSwitchKeyDialog(live.S.keys[0], () => new Promise(r => { resolveA = r; }));
  const pendingB = live.openCcSwitchKeyDialog(live.S.keys[1], () => new Promise(r => { resolveB = r; }));

  // B resolves first -> opens dialog for B with 7 buttons and ZERO pre-populated secret hrefs
  resolveB('test-key-secret-B');
  await pendingB;
  const dialog = live.nodesById.get('action-dialog');
  assert.equal(dialog.open, true);
  const buttonsB = findNodes(dialog, n => n.tagName === 'BUTTON' && n.getAttribute('data-ccswitch-target'));
  const anchorsWithHref = findNodes(dialog, n => n.tagName === 'A' && n.getAttribute('href'));
  assert.equal(buttonsB.length, 7);
  assert.equal(anchorsWithHref.length, 1, 'only the non-secret CC Switch download link may have an href before click');
  assert.equal(anchorsWithHref[0].getAttribute('href'), 'https://github.com/farion1231/cc-switch/releases/latest');

  // Clicking Claude Code lazily builds URL with Free-only model=gemini-auto and Key B secret, and shows fallback toast
  buttonsB[0].click();
  assert.equal(launched.length, 1);
  const launchedClaude = new URL(launched[0]);
  assert.equal(launchedClaude.searchParams.get('apiKey'), 'test-key-secret-B');
  assert.equal(launchedClaude.searchParams.get('model'), 'gemini-auto');
  assert.equal(launchedClaude.searchParams.get('haikuModel'), 'gemini-auto');
  const dialogToasts = findNodes(dialog, n => n.id === 'dialog-toast' || n.getAttribute?.('id') === 'dialog-toast');
  const dialogToastText = dialogToasts.map(n => n.textContent || '').join('\n');
  assert.match(dialogToastText || live.nodesById.get('toast')?.textContent || '', /Opening CC Switch/);
  assert.ok(findNodes(dialog, n => n.getAttribute?.('data-ccswitch-install-hint') === '1').length === 1);

  // Closing B disables buttons and scrubs closure secret; clicking a retained button reference does nothing
  live.closeDialog();
  assert.equal(dialog.open, false);
  assert.equal(buttonsB[0].disabled, true);
  buttonsB[0].click();
  assert.equal(launched.length, 1);

  // Now older slow A resolves AFTER B closed -> MUST NOT reopen dialog or leak Key A
  resolveA('test-key-secret-A');
  await pendingA;
  assert.equal(dialog.open, false);

  // Also test slow A resolving while B is still open -> MUST NOT displace B
  let resolveA2, resolveB2;
  const pA2 = live.openCcSwitchKeyDialog(live.S.keys[0], () => new Promise(r => { resolveA2 = r; }));
  const pB2 = live.openCcSwitchKeyDialog(live.S.keys[1], () => new Promise(r => { resolveB2 = r; }));
  resolveB2('test-key-secret-B2');
  await pB2;
  resolveA2('test-key-secret-A2');
  await pA2;
  const activeButtons = findNodes(dialog, n => n.tagName === 'BUTTON' && n.getAttribute('data-ccswitch-target'));
  activeButtons[0].click();
  assert.equal(new URL(launched.at(-1)).searchParams.get('apiKey'), 'test-key-secret-B2');
  live.closeDialog();

  // DEMO mode never invokes fetchKeySecret
  const demo = fixture(true);
  demo.S.overview = demo.makeDemo();
  let demoCalled = false;
  await demo.openCcSwitchKeyDialog({ id: 'demo_1', label: 'Demo', copyable: true }, async () => {
    demoCalled = true;
    return 'unused';
  });
  assert.equal(demoCalled, false);
});

test('openCcSwitchPickerDialog is always surfaced on Overview/Client setup and handles 0, 1, and multi-key flows cleanly', async () => {
  // 1. Always-visible buttons on Overview (default Codex tab) & Client setup (default cURL tab)
  const ui = fixture(true);
  ui.S.overview = ui.makeDemo();
  ui.S.accounts = ui.S.overview.accounts;
  attachAttrTracker(ui);
  const deck = ui.bottomDeck();
  assert.equal(findNodes(deck, n => n.getAttribute?.('id') === 'overview-ccswitch-import').length, 1);
  const clientPanels = ui.modelsPage();
  assert.equal(findNodes({ children: clientPanels }, n => n.getAttribute?.('id') === 'client-ccswitch-import').length, 1);

  // 2. Single copyable key on fresh load (S.keys === null): fetches /keys and jumps straight to import box
  let fetchKeysCalls = 0;
  const single = fixture(
    false,
    async url => {
      if (String(url).includes('/admin/api/keys')) {
        fetchKeysCalls++;
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          json: async () => ({ keys: [{ id: 'k1', label: 'Primary', preview: 'gsk_••••1111', copyable: true }] }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
    { location: { origin: 'http://127.0.0.1:18989', href: 'http://127.0.0.1:18989/admin/' } },
  );
  attachAttrTracker(single);
  single.S.authenticated = true;
  single.S.route = 'overview';
  single.S.keys = null;
  await single.openCcSwitchPickerDialog(async () => 'test-key-single-1');
  assert.equal(fetchKeysCalls, 1);
  const singleDialog = single.nodesById.get('action-dialog');
  assert.equal(singleDialog.open, true);
  assert.equal(findNodes(singleDialog, n => n.getAttribute?.('data-ccswitch-target')).length, 7);
  single.closeDialog();

  // 3. Multiple keys: renders key picker with each copyable key + standalone MCP button
  single.S.keys = [
    { id: 'k1', label: 'Primary', preview: 'gsk_••••1111', copyable: true },
    { id: 'k2', label: 'Secondary', preview: 'gsk_••••2222', copyable: true },
    { id: 'k3', label: 'Legacy', preview: 'gsk_••••3333', copyable: false },
  ];
  await single.openCcSwitchPickerDialog(async () => 'unused');
  assert.equal(findNodes(singleDialog, n => n.getAttribute?.('data-ccswitch-pick-key')).length, 2);
  assert.equal(findNodes(singleDialog, n => n.getAttribute?.('id') === 'ccswitch-picker-standalone-mcp').length, 1);
  single.closeDialog();

  // 4. Zero copyable keys: shows Create API key CTA + standalone MCP button
  single.S.keys = [];
  await single.openCcSwitchPickerDialog(async () => 'unused');
  assert.equal(findNodes(singleDialog, n => n.getAttribute?.('id') === 'ccswitch-create-key').length, 1);
  assert.equal(findNodes(singleDialog, n => n.getAttribute?.('id') === 'ccswitch-empty-standalone-mcp').length, 1);
  single.closeDialog();
});
