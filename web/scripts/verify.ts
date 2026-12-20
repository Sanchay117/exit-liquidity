// Check every recorded round with no keys and no login.
//
//  1. Outcome: find the launch's outcome record among the fingerprints
//     (data/outcomes.sha256), check its numbers against the unmask, and find the
//     first devnet memo that timestamped a list holding it (data/stamps.jsonl),
//     to see whether that came before the bell.
//  2. Replay: read every trade of the launch's first 15 minutes from Solana
//     mainnet, check that none is missing, rebuild the tape and match the sha256
//     the program published at the bell. Then measure the launch's outcome again
//     from the same trades.
//  3. Result: put the committed table back together from its transactions on
//     Solana devnet, and match the coin, its numbers and every player's result.
//     Recount how many real buyers each player beat.
//  4. Prize: read the payment in the same transaction, and the winner's balance.
//  Last: replaying all of a table's commits has to give the table's account on
//  devnet, byte for byte.
//
//   node scripts/verify.ts             every round on devnet, and the latest tape from mainnet
//   node scripts/verify.ts --all       rebuild every tape from mainnet (slow on public servers)
//   node scripts/verify.ts 9:3         one round in full (table:round)
//   node scripts/verify.ts --devnet    no mainnet rebuild
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import * as X from "../src/chain/exit.ts";
import { CommitReader, replay, type Commit } from "../src/chain/commits.ts";
import { DEVNET, rpcClient } from "../src/chain/rpc.ts";
// @ts-ignore plain ESM helpers shared with the data pipeline
import { fetchLaunch } from "../../data/scripts/fetch-launch.mjs";
// @ts-ignore
import { chainOrder, encodeTape, SLOW_CLOCK_TABLES, windowOf } from "../../data/scripts/tape.mjs";
// @ts-ignore
import { eventsFromLogs, rpc as mainnet } from "../../data/scripts/lib.mjs";
// @ts-ignore
import { measure } from "../../data/scripts/outcomes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const devnet = rpcClient(DEVNET);
const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

interface Player { name: string; wallet: string; pnlBps: number; beat: number; rank: number }
interface Round {
  table: number; round: number; bellAt: string; symbol: string; mint: string; tapeSha256: string; tx: string; paid: boolean;
  prizeLamports: number; winner: string | null; players: Player[];
  devSoldS: number | null; inProfit: number; buyers: number; peak: number;
}
interface Outcome { mint: string; realBuyers: number; inProfit: number; peakMultiple: number; dev?: { firstSellAtS: number | null } | null; buyerReturnsBps: number[] }
interface Stamp { file: string; sha256: string; lines: number; tx: string; stampedAt: string }

const jsonl = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const hashLines = (text: string) => text.split("\n").map((l) => l.trim()).filter((l) => /^[0-9a-f]{64}$/.test(l));
const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;

const args = process.argv.slice(2);
const only = args.find((a) => /^\d+:\d+$/.test(a));
// Newest first.
const rounds: Round[] = jsonl(path.join(ROOT, "data/rounds.jsonl")).filter((r: Round) => !only || `${r.table}:${r.round}` === only).sort((a: Round, b: Round) => b.bellAt.localeCompare(a.bellAt));
const rebuilds = args.includes("--devnet") ? 0 : only || args.includes("--all") ? rounds.length : 1;
const fingerprints = new Set(hashLines(fs.readFileSync(path.join(ROOT, "data/outcomes.sha256"), "utf8")));
const stamps: Stamp[] = jsonl(path.join(ROOT, "data/stamps.jsonl"));

if (!rounds.length) {
  console.log(only ? `There's no table ${only.replace(":", ", round ")} in data/rounds.jsonl.` : "data/rounds.jsonl has no rounds.");
  process.exit(1);
}

let failures = 0;
const ok = (s: string) => console.log(`  ok    ${s}`);
const bad = (s: string) => { failures++; console.log(`  FAIL  ${s}`); };
const note = (s: string) => console.log(`  note  ${s}`);

// ───────────── 1. outcome ─────────────
function checkOutcome(r: Round): { rec: Outcome; hash: string } | null {
  const file = path.join(ROOT, "data/revealed", `${r.mint}.json`);
  if (!fs.existsSync(file)) return bad(`no revealed outcome record at data/revealed/${r.mint}.json`), null;
  const rec: Outcome = JSON.parse(fs.readFileSync(file, "utf8"));
  const hash = sha256(JSON.stringify(rec));
  if (fingerprints.has(hash)) ok(`outcome record is fingerprint ${hash.slice(0, 12)} in data/outcomes.sha256`);
  else bad(`outcome record hashes to ${hash.slice(0, 12)}, which is not in data/outcomes.sha256`);
  const same = rec.mint === r.mint && rec.realBuyers === r.buyers && rec.inProfit === r.inProfit && (rec.dev?.firstSellAtS ?? null) === r.devSoldS && Math.abs(rec.peakMultiple - r.peak) < 0.006;
  if (same) ok(`its numbers match the unmask: dev first sold at ${r.devSoldS ?? "never"} s, ${r.inProfit} of ${r.buyers} real buyers in profit, peak ${r.peak}x`);
  else bad("its numbers differ from the unmask");
  return { rec, hash };
}

/** When was this launch's fingerprint first timestamped on devnet, and was that before the bell? */
async function checkStamp(r: Round, hash: string) {
  const s = stamps.filter((x) => hashLines(fs.readFileSync(path.join(ROOT, x.file), "utf8")).includes(hash)).sort((a, b) => a.stampedAt.localeCompare(b.stampedAt))[0];
  if (!s) return note("no devnet timestamp holds this fingerprint yet");
  if (sha256(fs.readFileSync(path.join(ROOT, s.file), "utf8")) !== s.sha256) return bad(`${s.file} doesn't hash to the stamped ${s.sha256.slice(0, 12)}`);
  const tx = await devnet("getTransaction", [s.tx, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
  if (!tx || tx.meta.err) return bad(`devnet has no successful stamp transaction ${s.tx.slice(0, 10)}`);
  const keys: string[] = tx.transaction.message.accountKeys;
  const memo = tx.transaction.message.instructions.some((ix: { programIdIndex: number }) => keys[ix.programIdIndex] === MEMO_PROGRAM);
  if (!memo || !(tx.meta.logMessages ?? []).some((l: string) => l.includes(s.sha256))) return bad(`stamp ${s.tx.slice(0, 10)} has no memo with sha256 ${s.sha256.slice(0, 12)}`);
  const at = tx.blockTime * 1000;
  if (at < Date.parse(r.bellAt)) ok(`its fingerprint was timestamped on devnet at ${utc(at)} (memo ${s.tx.slice(0, 10)}…), before the bell at ${utc(Date.parse(r.bellAt))}`);
  else note(`its fingerprint was first timestamped on devnet at ${utc(at)}, after this round's bell at ${utc(Date.parse(r.bellAt))}; before that it was only in git`);
}

// ───────────── 2. replay ─────────────
interface Trade { sig: string; ts: number; isBuy: boolean; sol: string; tokens: string; vSol: string; vTok: string }
const reserves = (t: Trade) => `${t.vSol}/${t.vTok}`;
const reservesBefore = (t: Trade) => {
  const [sol, tok] = [BigInt(t.sol), BigInt(t.tokens)];
  return t.isBuy ? `${BigInt(t.vSol) - sol}/${BigInt(t.vTok) + tok}` : `${BigInt(t.vSol) + sol}/${BigInt(t.vTok) - tok}`;
};

/** The first trade on this curve after transaction `last`, looked up on mainnet. */
async function nextTrade(curve: string, mint: string, last: string): Promise<Trade | null | "too many"> {
  const later = [];
  for (let before: string | undefined, page = 0; ; before = later.at(-1)!.signature, page++) {
    if (page === 5) return "too many";
    const batch = await mainnet("getSignaturesForAddress", [curve, { limit: 1000, until: last, ...(before ? { before } : {}) }]);
    later.push(...batch);
    if (batch.length < 1000) break;
  }
  const good = later.filter((s: { err: unknown }) => s.err === null).reverse();
  for (const [i, s] of good.entries()) {
    if (i === 60) return "too many";
    const tx = await mainnet("getTransaction", [s.signature, { maxSupportedTransactionVersion: 1, encoding: "json" }]);
    const t = eventsFromLogs(tx?.meta?.logMessages).find((e: { kind: string; mint: string }) => e.kind === "trade" && e.mint === mint);
    if (t) return { ...t, sig: s.signature };
  }
  return null;
}

async function checkReplay(r: Round, rec: Outcome | undefined) {
  const [curveKey] = PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), new PublicKey(r.mint).toBuffer()], PUMP);
  const curve = curveKey.toBase58();
  // We list the transactions, so this has to show the list is honest: each one is
  // read from mainnet, and no trade is missing between the coin's creation and the
  // first trade after the window, because every trade starts from the reserves the
  // one before it left behind.
  const file = path.join(ROOT, "data/revealed", `${r.mint}.trades.json`);
  if (!fs.existsSync(file)) return bad(`no list of trades at data/revealed/${r.mint}.trades.json`);
  const list = JSON.parse(fs.readFileSync(file, "utf8")) as { createSig: string; nextSig: string | null; sigs: string[] };
  const only = [...new Set([list.createSig, ...list.sigs, ...(list.nextSig ? [list.nextSig] : [])])];
  console.log(`  ...   reading ${only.length} transactions from Solana mainnet`);
  const launch = await fetchLaunch(curve, () => {}, { cache: false, only });
  if (launch?.create?.mint !== r.mint) return bad(`no create event for ${r.mint} in ${list.createSig.slice(0, 10)}…`);
  const { trades, breaks } = chainOrder(launch.create, launch.trades) as { trades: Trade[]; breaks: number };
  launch.trades = trades;
  const { graduated, endS, t0 } = windowOf(launch);
  const inWindow = trades.filter((t) => t.ts - t0 <= endS);
  const next = trades.at(inWindow.length) ?? (graduated ? null : await nextTrade(curve, r.mint, inWindow.at(-1)!.sig));
  if (breaks) bad(`${breaks} trades don't follow from the one before: some are missing from our list`);
  else if (graduated) ok("no trade is missing: each one starts from the reserves the one before left, from the coin's creation until it left the curve");
  else if (next === "too many") note("each trade starts from the reserves the one before left, but this curve has too many later transactions to look up its next trade");
  else if (next === null) ok("no trade is missing: each one starts from the reserves the one before left, and the coin hasn't traded since");
  else if (next.ts - t0 > endS && reservesBefore(next) === reserves(inWindow.at(-1)!)) ok(`no trade is missing: each one starts from the reserves the one before left, from the coin's creation to the first trade after the window (${Math.round((next.ts - t0) / 60)} minutes in)`);
  else bad(`the curve's next trade, ${next.sig.slice(0, 10)}…, doesn't follow from our last one`);
  const tape = encodeTape(launch, { slowClock: SLOW_CLOCK_TABLES.includes(r.table) });
  if (tape.sha256 === r.tapeSha256) ok(`tape rebuilt from those ${tape.count} trades: its sha256 ${tape.sha256.slice(0, 12)} is the one published at the bell`);
  else bad(`tape rebuilt from mainnet hashes to ${tape.sha256.slice(0, 12)}, the bell published ${r.tapeSha256.slice(0, 12)}`);
  const m: Outcome | null = measure(launch);
  if (!rec || !m) return;
  const same = m.realBuyers === rec.realBuyers && m.inProfit === rec.inProfit && (m.dev?.firstSellAtS ?? null) === (rec.dev?.firstSellAtS ?? null) && JSON.stringify(m.buyerReturnsBps) === JSON.stringify(rec.buyerReturnsBps);
  if (same) ok(`measured again from mainnet: ${m.inProfit} of ${m.realBuyers} real buyers in profit, and every buyer's return is the same as in the record`);
  else bad(`measured again from mainnet: ${m.inProfit} of ${m.realBuyers}, the record says ${rec.inProfit} of ${rec.realBuyers}`);
}

// ───────────── 3. result, 4. prize ─────────────
interface History { commits: Commit[]; states: X.Table[]; gap: boolean; same: boolean; unreadable: number }

async function readHistory(id: number): Promise<History> {
  const reader = new CommitReader(devnet, X.tablePda(id).toBase58());
  let commits = await reader.read();
  const today = await reader.account();
  commits = commits.filter((c) => c.slot <= today.slot);
  const bytes = commits.length ? replay(commits, today.data) : [];
  return {
    commits, states: bytes.map((b) => X.decodeTable(b)), gap: commits.some((c, i) => c.id !== i + 1),
    same: !!bytes.length && bytes.at(-1)!.equals(today.data), unreadable: reader.unreadable.length,
  };
}

async function checkResult(r: Round, h: History, rec: Outcome | undefined) {
  const k = h.commits.findIndex((c) => c.tx === r.tx);
  if (k < 0) return bad(`no readable commit of table ${r.table} in transaction ${r.tx.slice(0, 10)}…`);
  const c = h.commits[k], t = h.states[k];
  const unmask = t.round === BigInt(r.round) && t.revealMint?.toBase58() === r.mint && t.revealHash === r.tapeSha256 && t.revealInProfit === r.inProfit && t.revealBuyers === r.buyers;
  if (unmask) ok(`committed on devnet at ${utc(c.blockTime * 1000)} (${c.tx.slice(0, 10)}…): its data, put back together from ${c.chunkTxs.length} transactions, holds this coin and tape hash`);
  else bad(`commit ${c.tx.slice(0, 10)}… holds round ${t.round}, ${t.revealSymbol}, tape ${t.revealHash.slice(0, 12)}`);

  const seats = t.seats.filter((s) => s.occupied && s.round === t.round);
  const wrong = r.players.filter((p) => !seats.some((s) => s.player.toBase58() === p.wallet && s.name === p.name && s.pnlBps === p.pnlBps && s.beat === p.beat && s.rank === p.rank));
  if (!wrong.length && seats.length === r.players.length) {
    const recount = rec ? r.players.filter((p) => rec.buyerReturnsBps.filter((b) => b < p.pnlBps).length !== p.beat) : [];
    if (recount.length) bad(`recounting gives ${recount[0].name} a different number of real buyers beaten`);
    else ok(`it holds ${seats.length === 1 ? "the player's result, and the number of real buyers they beat is right" : `all ${seats.length} players' results, and the number of real buyers each one beat is right`}`);
  } else bad(`${wrong.length || "some"} players' results differ from the commit`);

  if (!r.paid) return;
  const line = `paid ${r.prizeLamports} lamports to the winner of round ${r.round}`;
  if (c.logs.some((l) => l.includes(line)) && c.logs.some((l) => l.includes(`Program ${X.PROGRAM_ID.toBase58()} invoke`))) ok(`the same transaction runs the game's PayWinner: "${line}"`);
  else bad(`no "${line}" in the transaction's logs`);
  const wallet = r.players.find((p) => p.name === r.winner)?.wallet;
  const tx = await devnet("getTransaction", [r.tx, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
  const i = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])].indexOf(wallet);
  const gain = i >= 0 ? tx.meta.postBalances[i] - tx.meta.preBalances[i] : 0;
  if (gain === r.prizeLamports) ok(`the winner's wallet ${wallet!.slice(0, 6)}… went up by ${gain} lamports (${gain / 1e9} devnet SOL)`);
  else bad(`winner ${wallet?.slice(0, 6)}… balance changed by ${gain}, expected ${r.prizeLamports}`);
}

// ───────────── run ─────────────
const history = new Map<number, History>();
for (const id of new Set(rounds.map((r) => r.table))) {
  console.log(`Reading table ${id}'s commits from devnet`);
  history.set(id, await readHistory(id));
}
for (const [i, r] of rounds.entries()) {
  console.log(`\nTable ${r.table}, round ${r.round}: ${r.symbol} (${r.mint})`);
  const o = checkOutcome(r);
  if (o) await checkStamp(r, o.hash).catch((e) => bad(`timestamp check stopped: ${String(e).slice(0, 140)}`));
  if (i < rebuilds) await checkReplay(r, o?.rec).catch((e) => bad(`mainnet rebuild stopped: ${String(e).slice(0, 140)}`));
  await checkResult(r, history.get(r.table)!, o?.rec).catch((e) => bad(`devnet read stopped: ${String(e).slice(0, 140)}`));
}
console.log("");
for (const [id, h] of history) {
  if (h.unreadable || h.gap) note(`table ${id}: some commits couldn't be read, so its account can't be rebuilt in full`);
  else if (h.same) ok(`replaying table ${id}'s ${count(h.commits.length, "commit")} gives its account on devnet, byte for byte`);
  else bad(`replaying table ${id}'s commits doesn't give its account on devnet`);
  const missing = h.states.filter((t) => t.revealMint && !rounds.some((r) => r.table === id && BigInt(r.round) === t.round));
  if (!only && missing.length) note(`table ${id} has rounds on devnet that aren't in data/rounds.jsonl yet: ${missing.map((t) => t.round).join(", ")}`);
}
console.log(`\n${count(rounds.length, "round")} checked on devnet, ${count(Math.min(rebuilds, rounds.length), "tape")} rebuilt from mainnet: ${failures === 0 ? "everything matches" : count(failures, "problem")}`);
process.exit(failures ? 1 : 0);
