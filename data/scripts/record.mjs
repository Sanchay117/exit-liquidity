// Record pump.fun launches live, from their first second, trade by trade.
//
// Listens to every pump.fun program log on Solana mainnet (one websocket),
// starts a tape for each new SOL-priced launch, and after WINDOW_S seconds
// checks the tape is complete (every trade's reserves follow from the one
// before) and saves it to data/cache/<curve>.json with each trade's
// transaction signature. Launches with fewer than MIN_TRADES are only counted.
//
// Usage: node data/scripts/record.mjs   (runs until stopped)
import fs from "node:fs";
import path from "node:path";
import { eventsFromLogs, isSolQuoted, writeJson, CACHE_DIR, DATA_DIR, PUMP_PROGRAM } from "./lib.mjs";

const WS_URL = process.env.MAINNET_WS || "wss://solana-rpc.publicnode.com";
const WINDOW_S = Number(process.env.WINDOW_S || 1200);
const MIN_TRADES = Number(process.env.MIN_TRADES || 50);
const LIVE_DIR = path.join(DATA_DIR, "live");
fs.mkdirSync(LIVE_DIR, { recursive: true });
fs.mkdirSync(CACHE_DIR, { recursive: true });

const launches = new Map(); // mint -> launch being recorded
const stats = { startedAt: new Date().toISOString(), notes: 0, failedTx: 0, creates: 0, otherQuote: 0, finalized: 0, kept: 0, broken: 0, reconnects: 0 };
let arrival = 0;
let connectedAt = 0;

const big = (x) => BigInt(x);

// Reserves before a trade, worked back from the reserves the event reports after it.
function before(t) {
  const sol = big(t.sol);
  const tok = big(t.tokens);
  return t.isBuy ? [big(t.vSol) - sol, big(t.vTok) + tok] : [big(t.vSol) + sol, big(t.vTok) - tok];
}

// Put the trades in curve order and count breaks in the reserve chain.
function chain(launch) {
  const pending = launch.trades.slice().sort((a, b) => a.slot - b.slot || a.arrival - b.arrival);
  const out = [];
  let x = big(launch.create.vSol);
  let y = big(launch.create.vTok);
  let breaks = 0;
  while (pending.length) {
    let i = pending.findIndex((t) => {
      const [bx, by] = before(t);
      return bx === x && by === y;
    });
    if (i < 0) {
      breaks++;
      i = 0; // take the next in slot order and carry on from its reserves
    }
    const [t] = pending.splice(i, 1);
    out.push(t);
    x = big(t.vSol);
    y = big(t.vTok);
  }
  return { trades: out, breaks };
}

function finalize(mint, launch) {
  launches.delete(mint);
  stats.finalized++;
  const { trades, breaks } = chain(launch);
  const t0 = launch.create.ts;
  const row = {
    curve: launch.curve,
    mint,
    symbol: launch.create.symbol,
    t0,
    trades: trades.length,
    breaks,
    graduatedAtS: launch.complete ? launch.complete.ts - t0 : null,
    seenFromStart: launch.seenFromStart,
  };
  fs.appendFileSync(path.join(LIVE_DIR, "launches.jsonl"), JSON.stringify(row) + "\n");
  if (trades.length < MIN_TRADES) return;
  if (breaks > 0 || !launch.seenFromStart) {
    stats.broken++;
    return;
  }
  stats.kept++;
  writeJson(path.join(CACHE_DIR, launch.curve + ".json"), {
    curve: launch.curve,
    done: true,
    source: "live pump.fun program logs, confirmed commitment",
    recordedFrom: WS_URL,
    windowS: WINDOW_S,
    create: launch.create,
    completeAt: launch.complete,
    trades: trades.map(({ arrival: _a, ...t }) => t),
  });
}

function onNotification(v, slot) {
  stats.notes++;
  if (v.err) {
    stats.failedTx++;
    return;
  }
  const events = eventsFromLogs(v.logs);
  events.forEach((e, n) => {
    if (e.kind === "create") {
      stats.creates++;
      if (!isSolQuoted(e.quoteMint) || (e.depth ?? 0) !== 0) {
        stats.otherQuote++;
        return;
      }
      // Mayhem Mode coins are traded by an automated agent whose reserve moves do
      // not match the logged amounts, so they cannot be replayed on the curve.
      if (e.mayhem) {
        stats.mayhem = (stats.mayhem ?? 0) + 1;
        return;
      }
      const { kind: _k, ...create } = e;
      launches.set(e.mint, {
        curve: e.bondingCurve,
        create: { ...create, sig: v.signature, slot },
        trades: [],
        complete: null,
        // A launch is only complete if we were connected before it was created.
        seenFromStart: connectedAt > 0 && Date.now() - connectedAt > 2000,
      });
    } else if (e.kind === "trade") {
      const L = launches.get(e.mint);
      if (!L) return;
      if (e.ts - L.create.ts > WINDOW_S) return;
      const { kind: _k, mint: _m, creator: _c, feeRecipient: _f, quoteMint: _q, quoteAmount: _qa, vQuote: _vq, realQuote: _rq, shareholders, ...t } = e;
      L.trades.push({ ...t, shareholders: shareholders?.length ? shareholders : undefined, sig: v.signature, slot, n, arrival: arrival++ });
    } else if (e.kind === "complete") {
      const L = launches.get(e.mint);
      if (L && !L.complete) L.complete = { sig: v.signature, slot, ts: e.ts };
    }
  });
}

function connect() {
  const ws = new WebSocket(WS_URL);
  let alive = Date.now();
  ws.onopen = () => {
    connectedAt = Date.now();
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "logsSubscribe", params: [{ mentions: [PUMP_PROGRAM] }, { commitment: "confirmed" }] }));
  };
  ws.onmessage = (m) => {
    alive = Date.now();
    const j = JSON.parse(m.data);
    const r = j.params?.result;
    if (r?.value) onNotification(r.value, r.context.slot);
  };
  const watchdog = setInterval(() => {
    if (Date.now() - alive > 20000) ws.close();
  }, 5000);
  ws.onclose = () => {
    clearInterval(watchdog);
    connectedAt = 0;
    stats.reconnects++;
    // Anything being recorded now has a hole in it.
    for (const L of launches.values()) L.seenFromStart = false;
    setTimeout(connect, 2000);
  };
  ws.onerror = () => {};
}

setInterval(() => {
  const now = Math.floor(Date.now() / 1000);
  for (const [mint, L] of launches) if (now - L.create.ts > WINDOW_S + 30) finalize(mint, L);
  writeJson(path.join(LIVE_DIR, "status.json"), { ...stats, recording: launches.size, at: new Date().toISOString() });
}, 10000);

connect();
console.log("recording pump.fun launches, window", WINDOW_S, "s, keep from", MIN_TRADES, "trades");
