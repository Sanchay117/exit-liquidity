// Shared helpers for the launch-tape pipeline: mainnet RPC with retries,
// GeckoTerminal discovery, and pump.fun event decoding.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CACHE_DIR = path.join(DATA_DIR, "cache");
export const RPC = process.env.MAINNET_RPC || "https://solana-rpc.publicnode.com";
export const GT = "https://api.geckoterminal.com/api/v2";
export const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

export const DISC_TRADE = "bddb7fd34ee661ee"; // sha256("event:TradeEvent")[..8]
export const DISC_CREATE = "1b72a94ddeeb6376"; // sha256("event:CreateEvent")[..8]
export const DISC_COMPLETE = "5f72619cd42e9808"; // sha256("event:CompleteEvent")[..8]

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let rpcCalls = 0;
export function rpcCount() {
  return rpcCalls;
}

export async function rpc(method, params) {
  for (let attempt = 0; attempt < 10; attempt++) {
    rpcCalls++;
    let r;
    try {
      r = await fetch(RPC, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    } catch (e) {
      await sleep(1000 * (attempt + 1));
      continue;
    }
    if (r.status === 429 || r.status >= 500) {
      await sleep(Math.min(15000, 1200 * 2 ** attempt));
      continue;
    }
    const j = await r.json();
    if (j.error) {
      if (j.error.code === -32429 || /rate|too many/i.test(j.error.message || "")) {
        await sleep(Math.min(15000, 1200 * 2 ** attempt));
        continue;
      }
      throw new Error(method + " " + JSON.stringify(j.error));
    }
    return j.result;
  }
  throw new Error(method + " gave up after retries");
}

export async function gt(p) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const r = await fetch(GT + p, { headers: { accept: "application/json" } });
    if (r.status === 429) {
      await sleep(2500 * (attempt + 1));
      continue;
    }
    if (!r.ok) throw new Error("GT " + r.status + " " + p);
    return r.json();
  }
  throw new Error("GT rate limited " + p);
}

// Run async fn over items with a fixed number in flight.
export async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ---- base58 (for pubkeys) ----
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function b58(buf) {
  let n = 0n;
  for (const b of buf) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of buf) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}

class Reader {
  constructor(buf) {
    this.b = buf;
    this.o = 0;
  }
  left() {
    return this.b.length - this.o;
  }
  u8() {
    return this.b[this.o++];
  }
  u16() {
    const v = this.b.readUInt16LE(this.o);
    this.o += 2;
    return v;
  }
  u32() {
    const v = this.b.readUInt32LE(this.o);
    this.o += 4;
    return v;
  }
  u64() {
    const v = this.b.readBigUInt64LE(this.o);
    this.o += 8;
    return v;
  }
  i64() {
    const v = this.b.readBigInt64LE(this.o);
    this.o += 8;
    return v;
  }
  key() {
    const k = b58(this.b.subarray(this.o, this.o + 32));
    this.o += 32;
    return k;
  }
  str() {
    const n = this.u32();
    const s = this.b.subarray(this.o, this.o + n).toString("utf8");
    this.o += n;
    return s;
  }
}

export const DEFAULT_KEY = "11111111111111111111111111111111";
export const WSOL = "So11111111111111111111111111111111111111112";

// A launch priced in SOL (the classic curve). Since late 2026 pump.fun also
// prices launches in other tokens; those report sol = 0 and use quote fields.
export function isSolQuoted(quoteMint) {
  return !quoteMint || quoteMint === DEFAULT_KEY || quoteMint === WSOL;
}

// TradeEvent, field for field as in pump.fun's published IDL
// (github.com/pump-fun/pump-public-docs, idl/pump.json, read 19 Dec 2026).
// Older, shorter events stop early; the fields they lack stay undefined.
export function decodeTrade(buf) {
  const r = new Reader(buf);
  r.o = 8;
  const t = {
    mint: r.key(),
    sol: r.u64(),
    tokens: r.u64(),
    isBuy: r.u8() === 1,
    user: r.key(),
    ts: Number(r.i64()),
    vSol: r.u64(),
    vTok: r.u64(),
    realSol: r.u64(),
    realTok: r.u64(),
    feeRecipient: r.key(),
    feeBps: r.u64(),
    fee: r.u64(),
    creator: r.key(),
  };
  if (r.left() >= 16) {
    t.creatorFeeBps = r.u64();
    t.creatorFee = r.u64();
  }
  if (r.left() >= 33) {
    t.trackVolume = r.u8() === 1;
    r.o += 32; // total_unclaimed_tokens, total_claimed_tokens, current_sol_volume, last_update_timestamp
  }
  if (r.left() >= 4) t.ix = r.str();
  if (r.left() >= 33) {
    t.mayhem = r.u8() === 1;
    t.cashbackBps = r.u64();
    t.cashback = r.u64();
    t.buybackBps = r.u64();
    t.buybackFee = r.u64();
  }
  if (r.left() >= 4) {
    const n = r.u32();
    t.shareholders = [];
    for (let i = 0; i < n && r.left() >= 34; i++) t.shareholders.push({ address: r.key(), bps: r.u16() });
  }
  if (r.left() >= 32) t.quoteMint = r.key();
  if (r.left() >= 64) {
    t.quoteAmount = r.u64();
    t.vQuote = r.u64();
    t.realQuote = r.u64();
    t.holderRewardsBps = r.u64();
    t.holderRewards = r.u64();
    t.creatorFeeUnclaimed = r.u64();
    t.quoteTransferFee = r.u64();
    t.block0Fee = r.u64();
  }
  return t;
}

export function decodeCreate(buf) {
  const r = new Reader(buf);
  r.o = 8;
  const name = r.str();
  const symbol = r.str();
  const uri = r.str();
  const c = {
    name,
    symbol,
    uri,
    mint: r.key(),
    bondingCurve: r.key(),
    user: r.key(),
    creator: r.key(),
    ts: Number(r.i64()),
    vTok: r.u64(),
    vSol: r.u64(),
    realTok: r.u64(),
    supply: r.u64(),
  };
  if (r.left() >= 34) {
    c.tokenProgram = r.key();
    c.mayhem = r.u8() === 1;
    c.cashback = r.u8() === 1;
  }
  if (r.left() >= 48) {
    c.quoteMint = r.key();
    c.vQuote = r.u64();
    c.creatorFeeBps = r.u64();
  }
  if (r.left() >= 2) {
    c.holderReward = r.u8() === 1;
    c.depth = r.u8();
  }
  return c;
}

export function decodeComplete(buf) {
  const r = new Reader(buf);
  r.o = 8;
  const c = { user: r.key(), mint: r.key(), bondingCurve: r.key(), ts: Number(r.i64()) };
  if (r.left() >= 32) c.quoteMint = r.key();
  return c;
}

// Pull pump.fun events out of a transaction's "Program data:" log lines,
// keeping only lines emitted while the pump program is the active frame.
export function eventsFromLogs(logs) {
  const out = [];
  const stack = [];
  for (const l of logs || []) {
    const inv = l.match(/^Program (\w+) invoke \[(\d+)\]/);
    if (inv) {
      stack.push(inv[1]);
      continue;
    }
    if (/^Program \w+ (success|failed)/.test(l)) {
      stack.pop();
      continue;
    }
    if (l.startsWith("Program data: ") && stack.at(-1) === PUMP_PROGRAM) {
      const buf = Buffer.from(l.slice(14), "base64");
      const disc = buf.subarray(0, 8).toString("hex");
      if (disc === DISC_TRADE) out.push({ kind: "trade", ...decodeTrade(buf) });
      else if (disc === DISC_CREATE) out.push({ kind: "create", ...decodeCreate(buf) });
      else if (disc === DISC_COMPLETE) out.push({ kind: "complete", ...decodeComplete(buf) });
    }
  }
  return out;
}

export function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJson(p, v) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 1));
}
