#!/usr/bin/env node
/**
 * Manual live upstream probe (Group 2 — never run in offline CI):
 * Probes raw Robin `ClientGenerateRequest` field 48 (`thinkingLevel`) across
 * candidate values (default: 0, 1, 4, 2, 5, 6 — intentionally skipping 3/Deep Think
 * unless --include-deep-think is passed) to verify real upstream thinking levels
 * (`field 42` resolvedThinkingLevel, `field 30` attribution, `field 12.1` thoughts)
 * and detect if Google introduces a new synchronous `XHigh` level (`>= 5`).
 *
 * Read-only on state.json / auth.json; never prints tokens or account emails;
 * cleans up non-temporary probe conversations via best-effort DeleteConversation.
 */
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { connectHttp2, resolveOutboundUserAgent } from "../src/gateway/outbound-proxy.mjs";
import {
  lengthDelimited as m,
  varintField as v,
  varint,
  parse,
} from "../native-wire/protobuf.mjs";
import {
  buildRequestMetadata,
  buildClientGenerate,
  GrpcMessageReader,
  frameGrpcMessage,
  decodeClientGenerateResponse,
  decodeContinuationResponse,
  NATIVE_VERSION,
} from "../native-wire/robin-current.mjs";
import {
  deleteNativeConversation,
  isValidConversationId,
} from "../src/gateway/native-conversation-cleanup.mjs";
import { ASYNC_DEEP_THINK_PLACEHOLDER_RE } from "../src/gateway/native-idle.mjs";
import { MODEL_MODES, canonicalModel } from "../src/openai-contract.mjs";
import {
  formatMode,
  formatThinking,
  formatTier,
  inspectAccount,
  loadProbeAccounts,
  parseCliArgs,
  renderTable,
  resolveAccessToken,
  sleep,
} from "./lib/upstream-probe.mjs";

const NATIVE_ORIGIN = "https://robinfrontend-pa.googleapis.com";
const NATIVE_RPC = "/assistant.mobile.robin.RobinService/ProcessQuery";
const FRAME2_LEAD = Buffer.concat([v(1, 1), varint(1007n * 8n + 2n)]);
const FRAME2_INNER_TAG = varint(1n * 8n + 2n);
const FRAME3_WIRE = frameGrpcMessage(Buffer.concat([v(1, 1), m(1007, m(2, Buffer.alloc(0)))]));

export const DEFAULT_PROBE_MODELS = Object.freeze(["gemini-helium", "gemini-neon"]);
export const DEFAULT_THINKING_LEVELS = Object.freeze([0, 1, 4, 2, 5, 6]);
const DEFAULT_PROMPT = "What is 17 * 29 + 13? Reply with only the integer.";

function printHelp() {
  console.log(`Usage: node scripts/probe-thinking-levels.mjs [options]

Probes raw Robin ClientGenerateRequest field 48 (thinkingLevel) on a real Gemini
account to verify supported synchronous levels (0=off, 1=low, 4=medium, 2=high)
and detect if Google introduces a new synchronous XHigh level (5, 6, ...).

Options:
  --account <filter>      Account id, index (#0), or cached tier (default: first eligible paid account)
  --models <csv>          Models to probe (default: gemini-helium,gemini-neon; e.g. add gemini-carbon)
  --levels <csv>          Comma-separated integer field-48 values (default: 0,1,4,2,5,6; 3 skipped unless --include-deep-think)
  --include-deep-think    Allow level 3 (async Deep Think) when explicitly listed in --levels
  --client-version <ver>  Override ROBINRequestMetadata clientVersion (default: ${NATIVE_VERSION})
  --state <path>          Explicit Gateway state.json path (read-only)
  --auth <path>           Explicit standalone MCP/Pi auth.json path (read-only)
  --delay <ms>            Delay between sequential probe turns (default: 700)
  --timeout <ms>          Per-turn timeout in ms (default: 45000)
  --no-cleanup            Skip DeleteConversation cleanup
  --json                  Emit machine-readable JSON
  --help                  Show this help message

Examples:
  npm run probe:thinking-levels
  npm run probe:thinking-levels -- --models gemini-neon --levels 2,4,5,6,7,8
  npm run probe:thinking-levels -- --client-version 1.170.0.0 --json
`);
}

export function parseLevelsArg(raw, { includeDeepThink = false } = {}) {
  if (!raw) return [...DEFAULT_THINKING_LEVELS];
  const parsed = String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      if (!/^\d+$/.test(s)) throw new Error(`Invalid thinking level "${s}": expected non-negative integer`);
      const n = Number(s);
      if (!Number.isSafeInteger(n) || n < 0 || n > 64) {
        throw new Error(`Thinking level out of range (0..64): ${n}`);
      }
      return n;
    });
  if (!parsed.length) return [...DEFAULT_THINKING_LEVELS];
  const unique = [...new Set(parsed)];
  if (!includeDeepThink && unique.includes(3)) {
    throw new Error("Level 3 (async Deep Think) is blocked by default; pass --include-deep-think to test it.");
  }
  return unique;
}

export function classifyThinkingProbeRow(row) {
  if (row.errCode || (row.grpcStatus !== null && row.grpcStatus !== 0) || (row.httpStatus !== null && row.httpStatus !== 200)) {
    return {
      verdict: "error",
      newLevelDetected: false,
      summary: `ERR(${row.errCode || `grpc=${row.grpcStatus}`})`,
    };
  }
  if (row.asyncDeepThink) {
    return {
      verdict: "async_deep_think",
      newLevelDetected: false,
      summary: "ASYNC_DEEP_THINK",
    };
  }
  if (row.resolvedMode !== null && row.resolvedMode !== row.reqMode) {
    return {
      verdict: "mode_downgraded",
      newLevelDetected: false,
      summary: `MODE_DOWNGRADE(${row.reqMode}->${row.resolvedMode})`,
    };
  }
  if (row.resolvedThinking === row.reqThinking) {
    const isNew = row.reqThinking >= 5;
    return {
      verdict: isNew ? "new_level_detected" : "exact",
      newLevelDetected: isNew,
      summary: isNew ? `NEW_LEVEL_DETECTED(t=${row.resolvedThinking})` : `EXACT(t=${row.resolvedThinking})`,
    };
  }
  if (row.resolvedThinking !== null) {
    const isNew = row.resolvedThinking >= 5;
    return {
      verdict: isNew ? "new_level_detected" : "downgraded",
      newLevelDetected: isNew,
      summary: `MAPPED(${row.reqThinking}->${row.resolvedThinking})`,
    };
  }
  return {
    verdict: "unknown",
    newLevelDetected: false,
    summary: "UNKNOWN",
  };
}

function buildRawInitial({ userText, modeCategory, thinkingLevel, clientVersion = NATIVE_VERSION }) {
  const metadata = {
    clientType: 21,
    languageCode: "en",
    interfaceLanguageCode: "en",
    clientVersion,
    clientInstanceId: crypto.randomUUID(),
    triggerType: 1,
    uiSource: 1,
  };
  const base = buildClientGenerate({
    userText,
    clientMetadata: metadata,
    temporaryChat: false,
    smartModelSelection: false,
    disableNativeTools: true,
  });
  const template = Buffer.concat([base, v(47, modeCategory), v(48, thinkingLevel)]);
  const initial = Buffer.concat([
    m(1, buildRequestMetadata(metadata)),
    m(1001, m(1, template)),
    m(1004, Buffer.alloc(0)),
  ]);
  return Buffer.concat([v(1, 1), m(1000, initial)]);
}

function buildWire(initial, text) {
  const textBytes = Buffer.from(text, "utf8");
  const innerLen = FRAME2_INNER_TAG.length + varint(textBytes.length).length + textBytes.length;
  const frame2 = Buffer.concat([FRAME2_LEAD, varint(innerLen), FRAME2_INNER_TAG, varint(textBytes.length), textBytes]);
  return Buffer.concat([frameGrpcMessage(initial), frameGrpcMessage(frame2), FRAME3_WIRE]);
}

export async function rawThinkingProbe(
  token,
  { modeCategory, thinkingLevel, prompt = DEFAULT_PROMPT, clientVersion = NATIVE_VERSION, timeoutMs = 45_000 },
) {
  const t0 = performance.now();
  const initial = buildRawInitial({ userText: prompt, modeCategory, thinkingLevel, clientVersion });
  const wire = buildWire(initial, prompt);
  const client = connectHttp2(NATIVE_ORIGIN);
  return await new Promise((resolve) => {
    let httpStatus = null;
    let grpcStatus = null;
    let grpcMessage = null;
    let text = "";
    let thoughtBytes = 0;
    let resolvedMode = null;
    let resolvedThinking = null;
    let attribution = null;
    let fallback = null;
    let downgrade = null;
    let convId = null;
    let complete = false;
    let errCode = null;
    const unknownFields = new Set();
    const reader = new GrpcMessageReader({ maxBytes: 1024 * 1024, maxDecodedBytes: 8 * 1024 * 1024 });

    const req = client.request({
      ":method": "POST",
      ":path": NATIVE_RPC,
      "content-type": "application/grpc",
      te: "trailers",
      "user-agent": resolveOutboundUserAgent(),
      authorization: `Bearer ${token}`,
    });

    const timer = setTimeout(() => {
      errCode = "TIMEOUT";
      try { req.close(); } catch {}
      try { client.close(); } catch {}
    }, timeoutMs);

    req.on("response", (headers) => {
      httpStatus = Number(headers[":status"]);
      if (headers["grpc-status"] !== undefined) grpcStatus = Number(headers["grpc-status"]);
      if (headers["grpc-message"] !== undefined) grpcMessage = decodeURIComponent(String(headers["grpc-message"])).slice(0, 200);
    });
    req.on("trailers", (headers) => {
      if (headers["grpc-status"] !== undefined) grpcStatus = Number(headers["grpc-status"]);
      if (headers["grpc-message"] !== undefined) grpcMessage = decodeURIComponent(String(headers["grpc-message"])).slice(0, 200);
    });
    req.on("data", (chunk) => {
      try {
        for (const msg of reader.push(chunk)) {
          const outer = parse(msg);
          for (const f of outer) {
            if (f.number === 1014 && f.wire === 2) {
              const c = decodeContinuationResponse(f.payload);
              if (c?.conversationId && isValidConversationId(c.conversationId)) convId = c.conversationId;
            }
            if (f.number === 1003 && f.wire === 2) {
              const inner = parse(f.payload);
              const f1 = inner.find((x) => x.number === 1 && x.wire === 2);
              if (!f1) continue;
              const dec = decodeClientGenerateResponse(f1.payload);
              if (dec.text) text = dec.text;
              if (dec.thoughtPayload?.length) thoughtBytes = Math.max(thoughtBytes, dec.thoughtPayload.length);
              if (dec.resolvedModeCategory !== null) resolvedMode = dec.resolvedModeCategory;
              if (dec.thinkingLevel !== null) resolvedThinking = dec.thinkingLevel;
              if (dec.attribution) attribution = dec.attribution;
              for (const uf of dec.unknownFieldNumbers ?? []) unknownFields.add(uf);
              if (dec.fallback !== null) fallback = dec.fallback;
              if (dec.downgradeReason !== null) downgrade = dec.downgradeReason;
              if (dec.completed) complete = true;
              if (dec.conversationId && isValidConversationId(dec.conversationId)) convId = dec.conversationId;
            }
          }
        }
      } catch (e) {
        errCode = e?.message || "DECODE_ERR";
      }
    });

    const finish = () => {
      clearTimeout(timer);
      try { client.close(); } catch {}
      const trimmed = text.trim();
      const row = {
        reqMode: modeCategory,
        reqThinking: thinkingLevel,
        httpStatus,
        grpcStatus,
        grpcMessage,
        errCode,
        elapsedMs: Math.round(performance.now() - t0),
        complete,
        resolvedMode,
        resolvedThinking,
        attribution,
        fallback,
        downgrade,
        thoughtBytes,
        asyncDeepThink: ASYNC_DEEP_THINK_PLACEHOLDER_RE.test(trimmed),
        unknownFields: [...unknownFields].sort((a, b) => a - b),
        convId,
      };
      resolve({ ...row, classification: classifyThinkingProbeRow(row) });
    };

    req.on("error", (e) => {
      errCode = e?.code || e?.message || "REQ_ERR";
      finish();
    });
    req.on("close", finish);
    req.end(wire);
  });
}

export async function runThinkingLevelsProbe(
  accounts,
  {
    models = DEFAULT_PROBE_MODELS,
    levels = DEFAULT_THINKING_LEVELS,
    clientVersion = NATIVE_VERSION,
    delayMs = 700,
    timeoutMs = 45_000,
    cleanup = true,
    deps = {},
  } = {},
) {
  const getToken = deps.resolveAccessToken || resolveAccessToken;
  const inspect = deps.inspectAccount || inspectAccount;
  const probe = deps.rawThinkingProbe || rawThinkingProbe;
  const delConv = deps.deleteConversation || deleteNativeConversation;
  const wait = deps.sleep || sleep;

  const eligible = [];
  for (const acc of accounts) {
    if (acc.enabled === false) continue;
    try {
      const token = await getToken(acc);
      const info = await inspect(token);
      if (info?.history?.enabled === false) continue;
      const tier = info?.subscription?.tier ?? "unknown";
      eligible.push({
        token,
        tier,
        tierLabel: formatTier(info?.subscription),
        rank: ["ultra", "ultra_neon"].includes(tier) ? 0 : tier === "pro" ? 1 : tier === "plus" ? 2 : 3,
      });
    } catch {
      // skip unreachable account
    }
  }
  eligible.sort((a, b) => a.rank - b.rank);
  if (!eligible.length) throw new Error("No eligible account with Gemini History enabled found.");

  const convsToClean = [];
  const modelReports = [];
  let newLevelsDetected = false;

  try {
    for (const rawModel of models) {
      const model = canonicalModel(rawModel);
      const modeCategory = MODEL_MODES[model];
      if (!Number.isInteger(modeCategory)) {
        throw new Error(`Unsupported explicit model for thinking probe: "${rawModel}"`);
      }

      // Select first candidate account with available quota on baseline level 2.
      let chosen = null;
      let baseline = null;
      for (const cand of eligible) {
        if (model === "gemini-neon" && cand.tier === "free") continue;
        if (model === "gemini-carbon" && !["pro", "ultra", "ultra_neon"].includes(cand.tier)) continue;
        const res = await probe(cand.token, { modeCategory, thinkingLevel: 2, clientVersion, timeoutMs });
        if (res.convId) convsToClean.push({ token: cand.token, convId: res.convId });
        if (res.classification.verdict === "exact") {
          chosen = cand;
          baseline = res;
          break;
        }
        if (delayMs > 0) await wait(delayMs);
      }
      if (!chosen) {
        modelReports.push({ model, modeCategory, error: "No account had available quota for baseline thinkingLevel=2", rows: [] });
        continue;
      }

      const rows = [];
      for (const lvl of levels) {
        if (lvl === 2 && baseline) {
          rows.push({ ...baseline, convId: undefined });
          continue;
        }
        if (delayMs > 0) await wait(delayMs);
        const res = await probe(chosen.token, { modeCategory, thinkingLevel: lvl, clientVersion, timeoutMs });
        if (res.convId) convsToClean.push({ token: chosen.token, convId: res.convId });
        if (res.classification.newLevelDetected) newLevelsDetected = true;
        rows.push({ ...res, convId: undefined });
      }
      modelReports.push({ model, modeCategory, tierLabel: chosen.tierLabel, rows });
    }
  } finally {
    if (cleanup) {
      for (const { token, convId } of convsToClean) {
        try { await delConv(token, convId); } catch {}
      }
    }
  }

  return {
    clientVersion,
    levels: [...levels],
    newLevelsDetected,
    cleanedUpCount: cleanup ? convsToClean.length : 0,
    models: modelReports,
  };
}

async function main() {
  const { opts } = parseCliArgs(process.argv.slice(2));
  if (opts.help || opts.h) {
    printHelp();
    return;
  }
  const models = typeof opts.models === "string" && opts.models.trim()
    ? opts.models.split(",").map((s) => s.trim()).filter(Boolean)
    : [...DEFAULT_PROBE_MODELS];
  const levels = parseLevelsArg(typeof opts.levels === "string" ? opts.levels : null, {
    includeDeepThink: opts["include-deep-think"] === true,
  });
  const delayMs = opts.delay !== undefined ? Number(opts.delay) : 700;
  const timeoutMs = opts.timeout !== undefined ? Number(opts.timeout) : 45_000;
  const clientVersion = typeof opts["client-version"] === "string" && opts["client-version"].trim()
    ? opts["client-version"].trim()
    : NATIVE_VERSION;

  const accounts = loadProbeAccounts({
    accountFilter: typeof opts.account === "string" ? opts.account : null,
    statePath: typeof opts.state === "string" ? opts.state : null,
    authPath: typeof opts.auth === "string" ? opts.auth : null,
  });
  const report = await runThinkingLevelsProbe(accounts, {
    models,
    levels,
    clientVersion,
    delayMs,
    timeoutMs,
    cleanup: opts["no-cleanup"] !== true,
  });

  if (opts.json === true) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`\nRobin ThinkingLevel Probe (clientVersion=${report.clientVersion}, cleaned=${report.cleanedUpCount})`);
  for (const mReport of report.models) {
    console.log(`\n=== ${mReport.model} (${formatMode(mReport.modeCategory)})${mReport.tierLabel ? ` · ${mReport.tierLabel}` : ""} ===`);
    if (mReport.error) {
      console.log(`  SKIP: ${mReport.error}`);
      continue;
    }
    const headers = ["Req f48", "Resolved f42", "Attribution (f30)", "Mode f41", "Elapsed", "Verdict"];
    const tableRows = mReport.rows.map((r) => [
      formatThinking(r.reqThinking),
      formatThinking(r.resolvedThinking),
      r.attribution || "-",
      formatMode(r.resolvedMode),
      `${r.elapsedMs}ms`,
      r.classification.summary,
    ]);
    console.log(renderTable(headers, tableRows));
  }
  if (report.newLevelsDetected) {
    console.log("\n[!] NEW SYNCHRONOUS THINKING LEVEL (>=5) DETECTED UPSTREAM!");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("probe:thinking-levels failed:", err?.message || err);
    process.exit(1);
  });
}
