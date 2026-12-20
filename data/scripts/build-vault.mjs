// Build a table's sealed tape: every recorded launch that passes the filters,
// in random order, with its measured outcome alongside.
//
//   node data/scripts/build-vault.mjs <label>
//
// Needs data/private/outcomes.json (run outcomes.mjs first). Writes, all private:
//   data/private/vault-<label>.bin   the bytes the house writes into the vault
//   data/private/vault-<label>.json  what each vault slot holds (never published;
//                                     a slot's entry is published once it is played)
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CACHE_DIR, DATA_DIR, readJson, writeJson } from "./lib.mjs";
import { encodeTape, buildVault, ROUND_MS, TR } from "./tape.mjs";
import { outcomeHash } from "./outcomes.mjs";

const label = process.argv[2];
if (!label) throw new Error("usage: build-vault.mjs <label>");
// The bar is about how busy a launch was, never about how it ended.
// Table 1 was built with 80 trades and 10 buyers, test table 9 with 50 trades,
// and neither had a limit on silence.
const MIN_TRADES = Number(process.env.MIN_TRADES || 150);
const MIN_BUYERS = Number(process.env.MIN_BUYERS || 30);
const MAX_QUIET_S = Number(process.env.MAX_QUIET_S || 10);

/** The longest stretch of the round without a trade, in round seconds: from the
 *  opening, between trades, and up to the bell. */
function longestQuiet(tape) {
  let last = 0;
  let most = 0;
  for (let i = 0; i < tape.count; i++) {
    const t = tape.records.readUInt32LE(i * TR);
    most = Math.max(most, t - last);
    last = t;
  }
  return Math.max(most, ROUND_MS - last) / 1000;
}

// Coins with these in their name or symbol are left out of the game.
const BLOCK = [
  "nigg", "nig ", "fag", "retard", "rape", "nazi", "hitler", "kike", "porn", "pedo", "nsfw", "sex",
  "cock", "dick", "pussy", "cum", "jew", "isis", "kkk", "slut", "whore", "tits", "anal", "fuck",
];
// Short words that are only blocked on their own, not inside other words.
const BLOCK_WORDS = ["ass", "butt", "shit"];
const blocked = (s) => {
  const t = ` ${String(s ?? "").toLowerCase()} `;
  return BLOCK.some((w) => t.includes(w)) || BLOCK_WORDS.some((w) => new RegExp(`\\b${w}\\b`).test(t));
};

// A launch goes into a new table only if nobody has seen it in the game: no table played
// it, and no open table holds it. Launches a closed table never played are free again
// (web/scripts/house.ts retire).
const inOpenTable = new Set();
for (const f of fs.readdirSync(path.join(DATA_DIR, "private"))) {
  const m = f.match(/^vault-(.+)\.json$/);
  if (!m || m[1] === label) continue;
  const other = readJson(path.join(DATA_DIR, "private", f), { slots: [] });
  if (!other.retired) for (const slot of other.slots) inOpenTable.add(slot.curve);
}
const played = new Set(fs.readFileSync(path.join(DATA_DIR, "rounds.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).mint));

const outcomes = readJson(path.join(DATA_DIR, "private", "outcomes.json"), null);
if (!outcomes) throw new Error("run outcomes.mjs first");

const picked = [];
const skipped = { fewTrades: 0, fewBuyers: 0, tooQuiet: 0, blocked: 0, missing: 0, inOpenTable: 0, played: 0 };
for (const o of outcomes.launches) {
  if (inOpenTable.has(o.curve)) {
    skipped.inOpenTable++;
    continue;
  }
  if (played.has(o.mint)) {
    skipped.played++;
    continue;
  }
  const launch = readJson(path.join(CACHE_DIR, o.curve + ".json"), null);
  if (!launch) {
    skipped.missing++;
    continue;
  }
  if (o.trades < MIN_TRADES) {
    skipped.fewTrades++;
    continue;
  }
  if (o.realBuyers < MIN_BUYERS) {
    skipped.fewBuyers++;
    continue;
  }
  if (blocked(o.name) || blocked(o.symbol)) {
    skipped.blocked++;
    continue;
  }
  const tape = encodeTape(launch);
  if (tape.count !== o.trades) throw new Error(`trade count mismatch for ${o.curve}: ${tape.count} vs ${o.trades}`);
  if (longestQuiet(tape) > MAX_QUIET_S) {
    skipped.tooQuiet++;
    continue;
  }
  picked.push({ o, launch, tape });
}
if (!picked.length) throw new Error("no launches passed the filters");

// Catalog numbers follow creation time; vault order is random.
picked.sort((a, b) => a.o.createdAt.localeCompare(b.o.createdAt));
picked.forEach((p, i) => (p.catalog = i));
for (let i = picked.length - 1; i > 0; i--) {
  const j = crypto.randomInt(i + 1);
  [picked[i], picked[j]] = [picked[j], picked[i]];
}

const items = picked.map(({ o, launch, tape, catalog }) => ({
  tape,
  x0: launch.create.vSol,
  y0: launch.create.vTok,
  mint: o.mint,
  t0: launch.create.ts,
  catalog,
  buyers: o.realBuyers,
  inProfit: o.inProfit,
  devSoldS: o.dev?.firstSellAtS ?? null,
  peakMultiple: o.peakMultiple,
  returns: o.buyerReturnsBps,
  symbol: o.symbol,
  name: o.name,
}));
const vault = buildVault(items);
fs.writeFileSync(path.join(DATA_DIR, "private", `vault-${label}.bin`), vault);
writeJson(path.join(DATA_DIR, "private", `vault-${label}.json`), {
  label,
  builtAt: new Date().toISOString(),
  bytes: vault.length,
  sha256: crypto.createHash("sha256").update(vault).digest("hex"),
  filters: { minTrades: MIN_TRADES, minBuyers: MIN_BUYERS, maxQuietS: MAX_QUIET_S, blockedWords: BLOCK.length },
  slots: picked.map(({ o, tape, catalog }, slot) => ({
    slot,
    catalog,
    curve: o.curve,
    mint: o.mint,
    symbol: o.symbol,
    name: o.name,
    createdAt: o.createdAt,
    trades: tape.count,
    tapeSha256: tape.sha256,
    outcomeSha256: outcomeHash(o),
    sigs: tape.sigs,
  })),
});

const trades = picked.reduce((s, p) => s + p.tape.count, 0);
const grads = picked.filter((p) => p.tape.graduated).length;
const devSold = picked.filter((p) => p.o.dev?.firstSellAtS != null).length;
const rentSol = ((vault.length + 60) * 32) / 1e9;
console.log(`vault ${label}: ${picked.length} launches, ${trades} trades, ${grads} graduated, dev sold in ${devSold}`);
console.log(`bytes ${vault.length}, ephemeral rent ${rentSol.toFixed(4)} SOL, skipped`, skipped);
