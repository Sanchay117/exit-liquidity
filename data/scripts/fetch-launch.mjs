// Fetch the first WINDOW_S seconds of a pump.fun launch, trade by trade, from
// Solana mainnet. Usage: node fetch-launch.mjs <bondingCurve> [...more]
// Writes data/cache/<curve>.json with the create event and every trade event,
// each tagged with its transaction signature and slot.
import path from "node:path";
import fs from "node:fs";
import { rpc, pool, eventsFromLogs, writeJson, readJson, CACHE_DIR, rpcCount } from "./lib.mjs";

const WINDOW_S = Number(process.env.WINDOW_S || 1200);
const MAX_PAGES = Number(process.env.MAX_PAGES || 60);
const CONCURRENCY = Number(process.env.CONCURRENCY || 12); // the RPC client sets the pace

/**
 * Read a launch from mainnet: every transaction that touched its curve in the
 * first WINDOW_S seconds, or only the ones in `only` (create and trades). With
 * `only`, chainOrder() in tape.mjs tells whether a trade is missing.
 */
export async function fetchLaunch(curve, log = console.log, { cache = true, only = null } = {}) {
  const out = path.join(CACHE_DIR, curve + ".json");
  const prev = cache ? readJson(out, null) : null;
  if (prev?.done) return prev;

  // 1) Page signatures back to the curve's creation.
  let before;
  let sigs = [];
  for (let page = 0; page < MAX_PAGES && !only; page++) {
    const batch = await rpc("getSignaturesForAddress", [curve, { limit: 1000, before }]);
    sigs = sigs.concat(batch);
    if (batch.length < 1000) break;
    before = batch.at(-1).signature;
    if (page === MAX_PAGES - 1) {
      log(curve, "too many signatures, skipped");
      if (cache) writeJson(out, { curve, done: true, skipped: "too-many-signatures" });
      return null;
    }
  }
  sigs.reverse(); // oldest first; within a slot, ledger order
  const t0 = sigs[0]?.blockTime;
  const inWindow = only?.map((signature) => ({ signature })) ?? sigs.filter((s) => s.err === null && s.blockTime !== null && s.blockTime - t0 <= WINDOW_S);
  log(curve, "signatures", sigs.length, "in window", inWindow.length);

  // 2) Fetch each transaction and decode pump.fun events.
  const txs = await pool(inWindow, CONCURRENCY, async (s) => {
    const tx = await rpc("getTransaction", [s.signature, { maxSupportedTransactionVersion: 1, encoding: "json" }]);
    if (only && (!tx || tx.meta?.err)) throw new Error(`mainnet has no successful transaction ${s.signature}`);
    return { sig: s.signature, slot: s.slot ?? tx.slot, blockTime: s.blockTime ?? tx.blockTime, events: eventsFromLogs(tx?.meta?.logMessages) };
  });

  let create = null;
  let completeAt = null;
  const trades = [];
  for (const t of txs) {
    t.events.forEach((e, i) => {
      if (e.kind === "create" && !create) create = { ...e, sig: t.sig, slot: t.slot };
      else if (e.kind === "complete" && completeAt === null) completeAt = { slot: t.slot, sig: t.sig, blockTime: t.blockTime, ts: e.ts };
      else if (e.kind === "trade") trades.push({ ...e, sig: t.sig, slot: t.slot, blockTime: t.blockTime, n: i });
    });
  }
  // A transaction can trade several coins at once (bundles, bots): keep only this coin.
  const own = create ? trades.filter((t) => t.mint === create.mint) : trades;
  trades.length = 0;
  trades.push(...own);
  const result = {
    curve,
    done: true,
    fetchedAt: new Date().toISOString(),
    windowS: WINDOW_S,
    totalSignatures: sigs.length,
    create,
    completeAt,
    trades,
  };
  if (cache) writeJson(out, result);
  log(curve, "trades", trades.length, "create", create ? create.symbol : "MISSING", "complete", !!completeAt, "rpc calls so far", rpcCount());
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const t = Date.now();
  for (const curve of process.argv.slice(2)) await fetchLaunch(curve);
  console.log("seconds", ((Date.now() - t) / 1000).toFixed(1));
}
