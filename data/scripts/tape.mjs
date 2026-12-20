// Turn a recorded pump.fun launch into the exact bytes the game replays.
//
// Shared by build-vault.mjs (before any game) and verify.mjs (after a launch is
// played, from mainnet), so anyone can rebuild a played tape and check that its
// sha256 matches the hash the program publishes at the bell.
import crypto from "node:crypto";

export const WINDOW_S = 900;
export const WINDOW_MS = WINDOW_S * 1000;

// Replay clock. Most launches do almost everything in their first seconds, so
// the first 30 s play in real time, then 5x until minute 2, then 20x until
// minute 15: a round lasts 87 s. The same for every launch, so the clock itself
// never hints at what a launch will do.
export const WARP = [
  [0, 1],
  [30_000, 5],
  [120_000, 20],
];

/** Launch time (ms after creation) to game time (ms after the round starts). */
export function warp(realMs) {
  let g = 0;
  for (let i = 0; i < WARP.length; i++) {
    const [start, speed] = WARP[i];
    const end = i + 1 < WARP.length ? WARP[i + 1][0] : Infinity;
    if (realMs <= start) break;
    g += (Math.min(realMs, end) - start) / speed;
  }
  return Math.round(g);
}

export const ROUND_MS = warp(WINDOW_MS);

// Solana's block times are whole seconds; slots give the order inside a second. A
// launch's slot length is measured from its own block times. Over less than a
// minute that is too rough, so a shorter launch gets the usual length instead:
// the median of the 279 launches we measured on 20 Dec 2026 (215 to 219 ms for 90%
// of them).
export const SLOT_MS = 216;

// Tables 1, 2 and 9 were built before we noticed how short slots have become.
// Their tapes assume at least 350 ms a slot, so they replay about 1.6 times slow
// and squeeze the launch's last minutes into the bell. The old clock stays here so
// that anyone can still rebuild the tapes those tables played.
export const SLOW_CLOCK_TABLES = [1, 2, 9];

function slotLength(slots, seconds, slowClock) {
  if (slowClock) return slots > 0 && seconds > 0 ? Math.min(500, Math.max(350, (seconds * 1000) / slots)) : 400;
  return slots > 0 && seconds >= 60 ? Math.min(600, Math.max(100, (seconds * 1000) / slots)) : SLOT_MS;
}

// Vault layout: must match programs/exit-liquidity/src/lib.rs.
export const VAULT_MAGIC = Buffer.from("EXLQVLT1");
export const VH = 64;
export const DIR = 160;
export const TR = 12;
export const F_BUY = 1;
export const F_DEV = 2;
export const F_GRAD = 8;
export const D_GRADUATED = 1;
export const NEVER = 0xffff;

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function b58decode(s) {
  let n = 0n;
  for (const ch of s) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw new Error("bad base58: " + s);
    n = n * 58n + BigInt(v);
  }
  const out = [];
  while (n > 0n) {
    out.push(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of s) {
    if (ch !== "1") break;
    out.push(0);
  }
  return Buffer.from(out.reverse());
}

const big = (x) => BigInt(x ?? 0);

/** Put trades in the order the curve saw them: each trade's reserves before it
 *  must equal the previous trade's reserves after it. Returns breaks = how
 *  many times that chain could not be followed (0 means the tape is complete). */
export function chainOrder(create, trades) {
  const before = (t) =>
    t.isBuy ? [big(t.vSol) - big(t.sol), big(t.vTok) + big(t.tokens)] : [big(t.vSol) + big(t.sol), big(t.vTok) - big(t.tokens)];
  const pending = [...trades].sort((a, b) => a.slot - b.slot || (a.arrival ?? 0) - (b.arrival ?? 0));
  const out = [];
  let x = big(create.vSol);
  let y = big(create.vTok);
  let breaks = 0;
  while (pending.length) {
    let i = pending.findIndex((t) => {
      const [bx, by] = before(t);
      return bx === x && by === y;
    });
    if (i < 0) {
      breaks++;
      i = 0;
    }
    const [t] = pending.splice(i, 1);
    out.push(t);
    x = big(t.vSol);
    y = big(t.vTok);
  }
  return { trades: out, breaks };
}

/** The window the game and the outcome both use: the first 900 s, or until the
 *  curve completed (graduated), if sooner. */
export function windowOf(launch) {
  const t0 = launch.create.ts;
  const gradTs = launch.completeAt?.ts ?? null;
  const graduated = gradTs !== null && gradTs - t0 <= WINDOW_S;
  return { t0, graduated, endS: graduated ? gradTs - t0 : WINDOW_S };
}

/** Encode a launch's trades as 12-byte records:
 *  t_ms u32 (game ms: the launch's own slot clock, through warp()), amt u32 (buys in
 *  micro-SOL, sells in whole tokens), who u16 (0 = the dev, then wallets in order
 *  of first trade), flags u8, pad u8. `slowClock` is for tapes of SLOW_CLOCK_TABLES. */
export function encodeTape(launch, { slowClock = false } = {}) {
  const c = launch.create;
  const { t0, graduated, endS } = windowOf(launch);
  const trades = launch.trades.filter((t) => t.ts - t0 <= endS);
  const slot0 = c.slot;
  const last = trades.at(-1);
  const msPerSlot = last ? slotLength(last.slot - slot0, last.ts - t0, slowClock) : SLOT_MS;
  const devs = new Set([c.user, c.creator]);
  const who = new Map();
  let next = 1;
  const recs = Buffer.alloc(trades.length * TR);
  let prev = 0;
  let gradAt = -1;
  if (graduated) {
    for (let i = trades.length - 1; i >= 0; i--) {
      if (trades[i].sig === launch.completeAt.sig) {
        gradAt = i;
        break;
      }
    }
    if (gradAt < 0) gradAt = trades.length - 1;
  }
  trades.forEach((t, i) => {
    let ms = warp(Math.min(Math.round((t.slot - slot0) * msPerSlot), WINDOW_MS));
    ms = Math.max(ms, prev);
    prev = ms;
    const isDev = devs.has(t.user);
    let w = 0;
    if (!isDev) {
      if (!who.has(t.user)) who.set(t.user, next++);
      w = who.get(t.user);
    }
    const amt = t.isBuy ? Number((big(t.sol) + 500n) / 1000n) : Number((big(t.tokens) + 500_000n) / 1_000_000n);
    if (amt > 0xffffffff) throw new Error("amount too large in " + t.sig);
    const flags = (t.isBuy ? F_BUY : 0) | (isDev ? F_DEV : 0) | (i === gradAt ? F_GRAD : 0);
    const o = i * TR;
    recs.writeUInt32LE(ms, o);
    recs.writeUInt32LE(amt, o + 4);
    recs.writeUInt16LE(w, o + 8);
    recs.writeUInt8(flags, o + 10);
  });
  return {
    records: recs,
    count: trades.length,
    sha256: crypto.createHash("sha256").update(recs).digest("hex"),
    sigs: [...new Set(trades.map((t) => t.sig))],
    wallets: who.size,
    msPerSlot,
    graduated,
  };
}

function fixedText(s, len) {
  const out = Buffer.alloc(len);
  let used = 0;
  for (const ch of s ?? "") {
    const b = Buffer.from(ch, "utf8");
    if (used + b.length > len) break;
    b.copy(out, used);
    used += b.length;
  }
  return out;
}

/** Build the vault: header, directory, then each launch's trades and its real
 *  buyers' returns (sorted, i32 basis points). `items` are in vault order. */
export function buildVault(items) {
  const n = items.length;
  let size = VH + n * DIR;
  for (const it of items) size += it.tape.records.length + it.returns.length * 4;
  const v = Buffer.alloc(size);
  VAULT_MAGIC.copy(v, 0);
  v.writeUInt16LE(n, 8);
  v.writeUInt8(0, 10);
  v.writeUInt16LE(0xffff, 12);
  v.writeUInt32LE(0, 16);
  let at = VH + n * DIR;
  items.forEach((it, i) => {
    const o = VH + i * DIR;
    const tradesAt = at;
    it.tape.records.copy(v, at);
    at += it.tape.records.length;
    const retAt = at;
    it.returns.forEach((r, k) => v.writeInt32LE(Math.max(-2147483648, Math.min(2147483647, r)), retAt + k * 4));
    at += it.returns.length * 4;
    v.writeUInt32LE(tradesAt, o);
    v.writeUInt32LE(it.tape.count, o + 4);
    v.writeBigUInt64LE(big(it.x0), o + 8);
    v.writeBigUInt64LE(big(it.y0), o + 16);
    v.writeUInt32LE(ROUND_MS, o + 24);
    v.writeUInt32LE(it.tape.graduated ? D_GRADUATED : 0, o + 28);
    b58decode(it.mint).copy(v, o + 32);
    v.writeBigInt64LE(BigInt(it.t0), o + 64);
    v.writeUInt16LE(it.catalog, o + 72);
    v.writeUInt16LE(Math.min(it.buyers, 0xfffe), o + 74);
    v.writeUInt16LE(Math.min(it.inProfit, 0xfffe), o + 76);
    v.writeUInt16LE(it.devSoldS === null ? NEVER : Math.min(it.devSoldS, 0xfffe), o + 78);
    v.writeUInt16LE(Math.min(Math.round(it.peakMultiple * 100), 0xfffe), o + 80);
    v.writeUInt16LE(it.returns.length, o + 82);
    v.writeUInt32LE(retAt, o + 84);
    fixedText(it.symbol, 16).copy(v, o + 88);
    fixedText(it.name, 32).copy(v, o + 104);
  });
  return v;
}

/** A played launch's real price path on the replay clock, for showing it after
 *  the unmask. Always on the true clock; prices from the curve's own virtual
 *  reserves after each trade. Returns [{ t: game ms, m: multiple of the start
 *  price, dev, buy }], starting at { t: 0, m: 1 }. */
export function pathOf(launch) {
  const c = launch.create;
  const { t0, endS } = windowOf(launch);
  const trades = launch.trades.filter((t) => t.ts - t0 <= endS);
  if (!trades.length) return [];
  const slot0 = c.slot;
  const last = trades.at(-1);
  const msPerSlot = slotLength(last.slot - slot0, last.ts - t0, false);
  const devs = new Set([c.user, c.creator]);
  const f = trades[0];
  const x0 = big(f.vSol) + (f.isBuy ? -big(f.sol) : big(f.sol));
  const y0 = big(f.vTok) + (f.isBuy ? big(f.tokens) : -big(f.tokens));
  const start = Number(x0) / Number(y0);
  const out = [{ t: 0, m: 1, dev: false, buy: true }];
  let prev = 0;
  for (const t of trades) {
    let ms = warp(Math.min(Math.round((t.slot - slot0) * msPerSlot), WINDOW_MS));
    ms = Math.max(ms, prev);
    prev = ms;
    out.push({ t: ms, m: Number(big(t.vSol)) / Number(big(t.vTok)) / start, dev: devs.has(t.user), buy: t.isBuy });
  }
  return out;
}
