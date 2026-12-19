// A test player: sits down at a table with a fresh browser-style wallet, trades
// the round, and checks what it can and cannot read along the way.
//
//   node scripts/play.ts <table id> <seat> [buySol] [sellAtSecond]
import { Keypair, type Connection, type PublicKey } from "@solana/web3.js";
import * as X from "../src/chain/exit.ts";
import { base, logsOf, send, short, sleep, teeAnon, teeAs } from "./net.ts";

const [idArg, seatArg, buyArg, sellArg] = process.argv.slice(2);
const id = Number(idArg ?? 9);
const seat = Number(seatArg ?? 0);
const buySol = Number(buyArg ?? 0.3);
const sellAt = Number(sellArg ?? 12);
const table = X.tablePda(id);
const vault = X.vaultPda(table);
const me = Keypair.generate();
const name = "bot-" + me.publicKey.toBase58().slice(0, 4);
console.log("player", me.publicKey.toBase58(), "seat", seat, "table", id);

/** What a connection gets when it asks for an account: bytes, nothing, or a refusal. */
async function read(conn: Connection, k: PublicKey) {
  try {
    const a = await conn.getAccountInfo(k);
    return a ? `readable, ${a.data.length} bytes` : "nothing returned";
  } catch (e) {
    return "refused: " + String((e as Error).message ?? e).slice(0, 90);
  }
}

const tee = await teeAs(me);
const anon = teeAnon();
console.log("table, as this player:     ", await read(tee, table));
console.log("sealed tape, as this player:", await read(tee, vault));
console.log("sealed tape, no login:     ", await read(anon, vault));
const sigs = await tee.getSignaturesForAddress(vault, { limit: 5 }).then((s) => `${s.length} signatures`).catch((e) => "refused: " + String(e.message).slice(0, 90));
console.log("tape transaction history:  ", sigs);

const getTable = async () => X.decodeTable((await tee.getAccountInfo(table))!.data);
const getSeat = async () => {
  const a = await tee.getAccountInfo(X.seatPda(table, seat));
  return a ? X.decodeSeat(a.data) : null;
};

let t = await getTable();
console.log("status", X.STATUS[t.status], "round", t.round, "launches", t.nLaunches, "played", t.played);
const before = await base.getBalance(me.publicKey);
await send(tee, [X.joinIx(me.publicKey, table, seat, name)], [me]);
console.log("joined. my seat, as me:", await read(tee, X.seatPda(table, seat)));
console.log("my seat, no login:", await read(anon, X.seatPda(table, seat)));

const t0 = Date.now();
let last = "";
while (true) {
  t = await getTable();
  const s = `${X.STATUS[t.status]} ${(t.elapsedMs / 1000).toFixed(0)}s price ${X.priceSol(t.x, t.y).toExponential(2)} ghost ${t.ghostTrades}`;
  if (s !== last) console.log(`  +${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
  last = s;
  if (t.status === 3 && t.elapsedMs > 1500) break;
  if (t.status === 4 || Date.now() - t0 > 60_000) throw new Error("round did not go live, status " + X.STATUS[t.status]);
  await sleep(700);
}
console.log("live: buying", buySol, "SOL");
const sig = await send(tee, [X.buyIx(me.publicKey, table, seat, BigInt(Math.round(buySol * 1e9)))], [me]);
console.log((await logsOf(tee, sig)).filter((l) => l.includes("Program log")).join("\n"));
let sold = false;
for (;;) {
  t = await getTable();
  if (t.status !== 3) break;
  if (!sold && t.elapsedMs >= sellAt * 1000) {
    const me2 = await getSeat();
    console.log(`at ${(t.elapsedMs / 1000).toFixed(1)}s holding ${me2 ? Number(me2.tokens) / 1e6 : "?"} tokens; selling all`);
    await send(tee, [X.sellIx(me.publicKey, table, seat, 18446744073709551615n)], [me]);
    sold = true;
    const s2 = await getSeat();
    console.log("cash after selling:", s2 ? Number(s2.cash) / 1e9 : "?");
  }
  const recent = t.fills.filter((f) => f.flags & X.F_DEV).slice(-1)[0];
  console.log(`  ${(t.elapsedMs / 1000).toFixed(1)}s price ${X.priceSol(t.x, t.y).toExponential(2)} ghost ${t.ghostTrades} player ${t.playerTrades}${recent ? ` last dev trade ${recent.flags & X.F_BUY ? "buy" : "SELL"} at ${recent.tMs}ms` : ""}`);
  await sleep(1500);
}
console.log("bell:", X.STATUS[t.status]);
console.log("unmask:", t.revealSymbol, "/", t.revealName, "mint", t.revealMint?.toBase58(), "launched", new Date(t.revealT0 * 1000).toISOString());
console.log(`dev first sold at ${t.revealDevSoldS === X.NEVER ? "never" : t.revealDevSoldS + " s"}; ${t.revealInProfit} of ${t.revealBuyers} real buyers in profit; peak ${t.revealPeakX100 / 100}x; tape hash ${t.revealHash.slice(0, 16)}`);
for (const [i, s] of t.seats.entries())
  if (s.occupied) console.log(` seat ${i} ${s.name}: ${(s.pnlBps / 100).toFixed(2)}%, rank ${s.rank}, beat ${s.beat} of ${t.revealBuyers} real buyers${i === t.winner ? " WINNER" : ""}`);
const prizeWas = X.decodePrize((await base.getAccountInfo(X.prizePda(table)))!.data);
console.log("waiting for the result on Solana...");
for (let i = 0; i < 40; i++) {
  const b = await base.getAccountInfo(table);
  const onBase = X.decodeTable(b!.data);
  const z = X.decodePrize((await base.getAccountInfo(X.prizePda(table)))!.data);
  if (onBase.round >= t.round && onBase.status === 4) {
    console.log(`Solana has round ${onBase.round}: winner seat ${onBase.winner}; prize paid ${z.roundsPaid} rounds, last round ${z.lastRound}`);
    if (t.winner === 255 || z.lastRound >= t.round) break;
  }
  await sleep(1500);
}
const after = await base.getBalance(me.publicKey);
console.log(`my wallet on Solana: ${before / 1e9} -> ${after / 1e9} SOL`);
console.log("prize before", prizeWas.roundsPaid, "rounds paid");
