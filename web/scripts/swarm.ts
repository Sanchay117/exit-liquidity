// Several test players in one round, each with its own plan, to exercise the
// whole loop including the payout. These are our bots, not real players, and
// they are named so.
//
//   node scripts/swarm.ts <table id> [seats] [buySol]
import { Keypair } from "@solana/web3.js";
import * as X from "../src/chain/exit.ts";
import { base, send, sleep, teeAs } from "./net.ts";

const id = Number(process.argv[2] ?? 9);
const n = Number(process.argv[3] ?? 6);
const buySol = Number(process.argv[4] ?? 0.4);
const table = X.tablePda(id);
// [buy at, sell at] in seconds of the round
const PLANS = [[0.5, 4], [0.5, 10], [2, 20], [5, 35], [12, 28], [30, 60]];

const bots = PLANS.slice(0, n).map(([buyAt, sellAt], seat) => ({ seat, buyAt, sellAt, key: Keypair.generate(), name: `bot-${sellAt}s`, bought: false, sold: false }));
const conns = await Promise.all(bots.map((b) => teeAs(b.key)));
const watch = conns[0];
const getTable = async () => X.decodeTable((await watch.getAccountInfo(table))!.data);

let t = await getTable();
for (let i = 0; i < 90 && t.status > 1; i++) {
  await sleep(1000);
  t = await getTable();
}
await Promise.all(bots.map((b, i) => send(conns[i], [X.joinIx(b.key.publicKey, table, b.seat, b.name)], [b.key], { quiet: true })));
console.log("seated", bots.map((b) => b.name).join(", "));
while ((t = await getTable()).status !== 3) {
  if (t.status === 0) throw new Error("table went idle");
  await sleep(250);
}
console.log("live: round", t.round);
while ((t = await getTable()).status === 3) {
  const now = t.elapsedMs / 1000;
  await Promise.all(
    bots.map(async (b, i) => {
      if (!b.bought && now >= b.buyAt) {
        b.bought = true;
        await send(conns[i], [X.buyIx(b.key.publicKey, table, b.seat, BigInt(Math.round(buySol * 1e9)))], [b.key], { quiet: true }).catch((e) => console.log(b.name, "buy failed", String(e.message).slice(0, 120)));
      } else if (b.bought && !b.sold && now >= b.sellAt) {
        b.sold = true;
        await send(conns[i], [X.sellIx(b.key.publicKey, table, b.seat, 18446744073709551615n)], [b.key], { quiet: true }).catch((e) => console.log(b.name, "sell failed", String(e.message).slice(0, 120)));
      }
    }),
  );
  await sleep(200);
}
console.log(`bell. unmask: ${t.revealSymbol} (${t.revealMint?.toBase58()}) launched ${new Date(t.revealT0 * 1000).toISOString()}`);
console.log(`dev first sold at ${t.revealDevSoldS === X.NEVER ? "never" : t.revealDevSoldS + " s"}; ${t.revealInProfit} of ${t.revealBuyers} real buyers in profit; peak ${t.revealPeakX100 / 100}x; drawn by ${t.revealFlags & X.R_VRF ? "VRF" : "fallback"}`);
for (const [i, s] of t.seats.entries()) if (s.occupied) console.log(` ${s.name.padEnd(9)} ${(s.pnlBps / 100).toFixed(2).padStart(7)}%  rank ${s.rank}  beat ${s.beat}/${t.revealBuyers}${i === t.winner ? "  WINNER" : ""}`);
const w = t.winner === X.NO_SEAT ? null : bots[t.winner];
for (let i = 0; i < 40; i++) {
  const b = X.decodeTable((await base.getAccountInfo(table))!.data);
  const z = X.decodePrize((await base.getAccountInfo(X.prizePda(table)))!.data);
  if (b.round >= t.round && (!w || z.lastRound >= t.round)) {
    console.log(`Solana: round ${b.round} committed, winner seat ${b.winner}, last paid round ${z.lastRound}`);
    break;
  }
  await sleep(1500);
}
if (w) {
  const bal = await base.getBalance(w.key.publicKey);
  console.log(`winner's wallet on Solana: ${bal / 1e9} SOL`);
  const sigs = await base.getSignaturesForAddress(w.key.publicKey, { limit: 3 });
  console.log("payout tx:", sigs.map((s) => s.signature).join(" ") || "(none yet)");
}
