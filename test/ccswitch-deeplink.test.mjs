import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/admin-v2-static-helpers.mjs';
import { runMcpCli } from '../extensions/mcp/cli.js';

function findNodes(root, predicate, acc = []) {
  if (!root || typeof root !== 'object') return acc;
  if (predicate(root)) acc.push(root);
  if (Array.isArray(root.children)) {
    for (const child of root.children) findNodes(child, predicate, acc);
  }
  return acc;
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
  const apiKey = 'gsk_live_test_12345';

  // 1. Claude Code: omits /v1 and populates main/sonnet/opus=gemini-neon, haiku=gemini-helium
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

  // 2. Codex: appends /v1 without apiFormat override (uses CC Switch Codex default responses wire_api)
  const codexUrl = new URL(f.buildCcSwitchProviderUrl({ app: 'codex', origin: 'http://127.0.0.1:18989/v1/', apiKey }));
  assert.equal(codexUrl.searchParams.get('app'), 'codex');
  assert.equal(codexUrl.searchParams.get('endpoint'), 'http://127.0.0.1:18989/v1');
  assert.equal(codexUrl.searchParams.get('model'), 'gemini-neon');
  assert.equal(codexUrl.searchParams.get('haikuModel'), null);

  // 3. Antigravity (agy): omits /v1
  const agyUrl = new URL(f.buildCcSwitchProviderUrl({ app: 'agy', origin, apiKey }));
  assert.equal(agyUrl.searchParams.get('app'), 'agy');
  assert.equal(agyUrl.searchParams.get('endpoint'), 'http://127.0.0.1:18989');
  assert.equal(agyUrl.searchParams.get('model'), 'gemini-neon');

  // 4. Additive apps (OpenCode, Pi, OpenClaw): /v1 + apiFormat=openai_responses
  for (const app of ['opencode', 'pi', 'openclaw']) {
    const u = new URL(f.buildCcSwitchProviderUrl({ app, origin, apiKey }));
    assert.equal(u.searchParams.get('app'), app);
    assert.equal(u.searchParams.get('endpoint'), 'http://127.0.0.1:18989/v1');
    assert.equal(u.searchParams.get('apiFormat'), 'openai_responses');
    assert.equal(u.searchParams.get('model'), 'gemini-neon');
  }

  // 5. Rejects unknown apps, non-http(s) origins, credentials in URL, and dynamic env/shell references
  assert.equal(f.buildCcSwitchProviderUrl({ app: 'unknown', origin, apiKey }), '');
  assert.equal(f.buildCcSwitchProviderUrl({ app: 'claude', origin: 'ftp://127.0.0.1:18989', apiKey }), '');
  assert.equal(f.buildCcSwitchProviderUrl({ app: 'claude', origin: 'http://u:p@127.0.0.1:18989', apiKey }), '');
  for (const badKey of ['', '!cat /etc/passwd', '${OPENAI_API_KEY}', '$HOME_KEY', '{env:SECRET}', '{file:/tmp/k}']) {
    assert.equal(f.buildCcSwitchProviderUrl({ app: 'pi', origin, apiKey: badKey }), '');
    assert.equal(f.buildCcSwitchGatewayHttpMcpUrl({ origin, apiKey: badKey }), '');
  }
});

test('Direct MCP and Gateway HTTP MCP deep links match CC Switch validation and CLI setup ccswitch output', async () => {
  const f = fixture();

  // POSIX vs Windows stdio MCP deep link
  const posixMcp = new URL(f.buildCcSwitchDirectMcpUrl({ isWindows: false }));
  assert.equal(posixMcp.searchParams.get('resource'), 'mcp');
  assert.equal(posixMcp.searchParams.get('apps'), 'claude,codex,agy,opencode');
  assert.equal(posixMcp.searchParams.get('enabled'), 'true');
  const posixDecoded = JSON.parse(Buffer.from(posixMcp.searchParams.get('config'), 'base64url').toString('utf8'));
  assert.deepEqual(posixDecoded, {
    mcpServers: {
      'gemini-app': { type: 'stdio', command: 'npx', args: ['-y', 'mcp-gemini-app'] },
    },
  });

  const winMcp = new URL(f.buildCcSwitchDirectMcpUrl({ isWindows: true, extraArgs: ['--profile', 'work'] }));
  const winDecoded = JSON.parse(Buffer.from(winMcp.searchParams.get('config'), 'base64url').toString('utf8'));
  assert.deepEqual(winDecoded, {
    mcpServers: {
      'gemini-app': { type: 'stdio', command: 'cmd', args: ['/c', 'npx', '-y', 'mcp-gemini-app', '--profile', 'work'] },
    },
  });

  // Gateway Streamable HTTP /mcp deep link
  const gwMcp = new URL(f.buildCcSwitchGatewayHttpMcpUrl({
    origin: 'http://127.0.0.1:18989',
    apiKey: 'gsk_http_mcp_key',
  }));
  const gwDecoded = JSON.parse(Buffer.from(gwMcp.searchParams.get('config'), 'base64url').toString('utf8'));
  assert.deepEqual(gwDecoded, {
    mcpServers: {
      'gemini-app2api': {
        type: 'http',
        url: 'http://127.0.0.1:18989/mcp',
        headers: { Authorization: 'Bearer gsk_http_mcp_key' },
      },
    },
  });

  // CLI `mcp-gemini-app setup ccswitch` parity
  let out = '';
  let err = '';
  const code = await runMcpCli(['setup', 'ccswitch', '--profile', 'work', '--enable-youtube'], {
    env: {},
    stdout: { write: s => { out += s; } },
    stderr: { write: s => { err += s; } },
  });
  assert.equal(code, 0);
  assert.equal(err, '');
  const urlMatch = out.match(/ccswitch:\/\/v1\/import\?[^"'\s]+/);
  assert.ok(urlMatch, `expected ccswitch:// URL in output: ${out}`);
  const cliUrl = new URL(urlMatch[0]);
  const cliDecoded = JSON.parse(Buffer.from(cliUrl.searchParams.get('config'), 'base64url').toString('utf8'));
  assert.equal(cliDecoded.mcpServers['gemini-app'].type, 'stdio');
  assert.ok(cliDecoded.mcpServers['gemini-app'].args.includes('--profile'));
  assert.ok(cliDecoded.mcpServers['gemini-app'].args.includes('work'));
  assert.ok(cliDecoded.mcpServers['gemini-app'].args.includes('--enable-youtube'));

  // Windows CLI `setup ccswitch` emits PowerShell-safe Start-Process + cmd /c npx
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

test('Admin V2 openCcSwitchKeyDialog fetches key on demand, scrubs secret hrefs on close, and handles DEMO safely', async () => {
  // 1. Live authenticated mode: secret is fetched only on click and scrubbed when dialog closes
  const live = fixture(false, undefined, { location: { origin: 'http://127.0.0.1:18989', href: 'http://127.0.0.1:18989/admin/' } });
  live.S.authenticated = true;
  live.S.route = 'keys';
  live.S.settings = { mcpEnabled: true };
  live.S.keys = [{ id: 'k1', label: 'Workstation', preview: 'gsk_••••1234', copyable: true }];

  // Extend StubNode setAttribute/removeAttribute tracking via ccSwitchKeyImportBox directly + dialog lifecycle
  const trackedAttrs = new WeakMap();
  const origCreate = live.document.createElement;
  live.document.createElement = tag => {
    const node = origCreate(tag);
    const map = new Map();
    trackedAttrs.set(node, map);
    node.setAttribute = (k, v) => { map.set(k, String(v)); };
    node.removeAttribute = k => { map.delete(k); };
    node.getAttribute = k => map.get(k) ?? null;
    return node;
  };

  let revealCalls = 0;
  await live.openCcSwitchKeyDialog(live.S.keys[0], async () => {
    revealCalls++;
    return 'test-key-fixture-999';
  });
  assert.equal(revealCalls, 1);

  const dialog = live.nodesById.get('action-dialog');
  assert.equal(dialog.open, true);
  const anchors = findNodes(dialog, n => typeof n.getAttribute === 'function' && n.getAttribute('data-ccswitch-target'));
  // 6 coding agents + 1 Gateway HTTP MCP link (since mcpEnabled: true)
  assert.equal(anchors.length, 7);
  for (const a of anchors) {
    assert.match(a.getAttribute('href') || '', /^ccswitch:\/\/v1\/import\?/);
  }

  // Closing dialog invokes D.cleanup -> removes every secret-bearing href attribute
  live.closeDialog();
  assert.equal(dialog.open, false);
  for (const a of anchors) {
    assert.equal(a.getAttribute('href'), null);
  }

  // 2. DEMO mode: never calls fetchKeySecret, explains synthetic key, and offers zero-key Direct MCP link
  const demo = fixture(true);
  demo.S.overview = demo.makeDemo();
  let demoRevealCalled = false;
  await demo.openCcSwitchKeyDialog({ id: 'demo_1', label: 'Demo', copyable: true }, async () => {
    demoRevealCalled = true;
    return 'gsk_demo_should_not_run';
  });
  assert.equal(demoRevealCalled, false);
  assert.match(demo.createdTexts.join(' | '), /synthetic placeholders/);
});
