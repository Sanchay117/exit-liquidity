// Write the public numbers the site reads, from the private outcome records.
// Only totals leave this script: no names, mints, creation times or anything
// else that would let a player find a launch before it is played.
//
//   node data/scripts/site-data.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const out = path.join(root, "web/public/data");
fs.mkdirSync(out, { recursive: true });

const o = JSON.parse(fs.readFileSync(path.join(root, "data/private/outcomes.json"), "utf8"));
const L = o.launches;
const buyers = L.reduce((s, l) => s + l.realBuyers, 0);
const inProfit = L.reduce((s, l) => s + l.inProfit, 0);
const shares = L.map((l) => l.inProfit / l.realBuyers).sort((a, b) => a - b);
const median = shares.length % 2 ? shares[(shares.length - 1) / 2] : (shares[shares.length / 2 - 1] + shares[shares.length / 2]) / 2;
const devSoldS = L.map((l) => (l.dev && l.dev.firstSellAtS != null ? l.dev.firstSellAtS : null)).sort((a, b) => (a ?? Infinity) - (b ?? Infinity));
const halfPeak = L.filter((l) => l.endMultiple < l.peakMultiple / 2).length;

const stats = {
  measuredAt: o.measuredAt,
  windowS: o.windowS,
  launches: L.length,
  buyers,
  inProfit,
  medianShareInProfit: Math.round(median * 1000) / 1000,
  endedBelowHalfPeak: halfPeak,
  devSoldS,
  rule: L[0]?.rule ?? "",
  // The latest devnet timestamp of the fingerprint list (web/scripts/stamp.ts).
  stamp: (() => {
    const log = path.join(root, "data/stamps.jsonl");
    const all = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    const s = all.at(-1);
    return s ? { tx: s.tx, stampedAt: s.stampedAt, lines: s.lines, sha256: s.sha256 } : null;
  })(),
};
fs.writeFileSync(path.join(out, "stats.json"), JSON.stringify(stats, null, 1) + "\n");
fs.copyFileSync(path.join(root, "data/outcomes.sha256"), path.join(out, "outcomes.sha256"));
console.log(`stats.json: ${L.length} launches, ${inProfit} of ${buyers} buyers in profit, median launch ${(median * 100).toFixed(0)}%`);
