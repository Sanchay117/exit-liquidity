// Record every finished round, and write the public list the site reads.
//
//   node scripts/rounds.ts watch 9 1     keep polling; record each round at its bell
//   node scripts/rounds.ts snapshot 9    record the table's last finished round now
//   node scripts/rounds.ts export        write public/data/rounds.json for the site
//
// Records go to data/rounds.jsonl (public: only launches that were played).
// Everything in a record is read from the table on the rollup, which anyone can
// read without logging in, and from Solana devnet, where the round is committed.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Connection } from "@solana/web3.js";
import * as X from "../src/chain/exit.ts";
import { base, logsOf, sleep, teeAnon } from "./net.ts";
// @ts-ignore plain ESM helper shared with the data pipeline
import { pathOf } from "../../data/scripts/tape.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LOG = path.join(ROOT, "data/rounds.jsonl");
const TEST_WALLETS = path.join(ROOT, "data/test-wallets.txt");
const OUT = path.join(ROOT, "web/public/data/rounds.json");
const IDLE = 0, REVEAL = 4;

export interface Player { name: string; wallet: string; pnlBps: number; beat: number | null; rank: number | null; trades: number | null }
export interface RoundRecord {
  table: number; round: number; bellAt: string; by: "test" | "players" | "unknown"; source: string;
  players: Player[]; winner: string | null; prizeLamports: number;
  symbol: string; name: string; mint: string; launchedAt: string | null;
  devSoldS: number | null; inProfit: number; buyers: number; peak: number; graduated: boolean;
  drawnBy: "vrf" | "fallback" | "unknown"; tapeSha256: string; tx: string | null; paid: boolean;
}

export function readRounds(): RoundRecord[] {
  if (!fs.existsSync(LOG)) return [];
  return fs.readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function ours(): Set<string> {
  if (!fs.existsSync(TEST_WALLETS)) return new Set();
  return new Set(fs.readFileSync(TEST_WALLETS, "utf8").split("\n").map((l) => l.split("#")[0].trim()).filter(Boolean));
}

/** The Solana transaction that committed this round (and paid its prize, if any). */
async function findTx(id: number, round: number, paid: boolean, bellUnix: number): Promise<string | null> {
  const table = X.tablePda(id);
  const sigs = await base.getSignaturesForAddress(paid ? X.prizePda(table) : table, { limit: 25 });
  const after = sigs.filter((s) => !s.err && (s.blockTime ?? 0) >= bellUnix - 3).reverse();
  for (const s of after) {
    if (!paid) return s.signature;
    const logs = await logsOf(base, s.signature);
    if (logs.some((l) => l.includes(`winner of round ${round}`))) return s.signature;
  }
  return null;
}

function recordFrom(id: number, t: X.Table, test: Set<string>): RoundRecord | null {
  if (!t.revealMint || t.round === 0n || (t.status !== REVEAL && t.status !== IDLE)) return null;
  const players: Player[] = t.seats
    .filter((s) => s.occupied && s.round === t.round)
    .map((s) => ({ name: s.name, wallet: s.player.toBase58(), pnlBps: s.pnlBps, beat: s.beat, rank: s.rank, trades: s.trades }));
  const bell = t.status === REVEAL ? t.phaseTs : t.phaseTs - Math.round(t.revealMs / 1000);
  const winner = t.winner !== X.NO_SEAT ? t.seats[t.winner] : null;
  return {
    table: id,
    round: Number(t.round),
    bellAt: new Date(bell * 1000).toISOString(),
    by: players.length === 0 ? "unknown" : players.every((p) => p.name.startsWith("bot-") || test.has(p.wallet)) ? "test" : "players",
    source: "table snapshot",
    players,
    winner: winner ? winner.name : null,
    prizeLamports: winner ? Number(t.prize) : 0,
    symbol: t.revealSymbol,
    name: t.revealName,
    mint: t.revealMint.toBase58(),
    launchedAt: t.revealT0 ? new Date(t.revealT0 * 1000).toISOString() : null,
    devSoldS: t.revealDevSoldS === X.NEVER ? null : t.revealDevSoldS,
    inProfit: t.revealInProfit,
    buyers: t.revealBuyers,
    peak: t.revealPeakX100 / 100,
    graduated: (t.revealFlags & X.R_GRADUATED) !== 0,
    drawnBy: t.revealFlags & X.R_VRF ? "vrf" : t.revealFlags & X.R_FALLBACK ? "fallback" : "unknown",
    tapeSha256: t.revealHash,
    tx: null,
    paid: winner !== null,
  };
}

async function capture(tee: Connection, id: number, known: Set<string>, test: Set<string>, waitForTx: boolean) {
  const a = await tee.getAccountInfo(X.tablePda(id), "confirmed");
  if (!a) return;
  const r = recordFrom(id, X.decodeTable(a.data), test);
  if (!r || known.has(`${id}:${r.round}`)) return;
  known.add(`${id}:${r.round}`);
  const bellUnix = Date.parse(r.bellAt) / 1000;
  for (let i = 0; i < (waitForTx ? 40 : 1) && !r.tx; i++) {
    r.tx = await findTx(id, r.round, r.paid, bellUnix).catch(() => null);
    if (!r.tx) await sleep(3000);
  }
  fs.appendFileSync(LOG, JSON.stringify(r) + "\n");
  console.log(`${new Date().toISOString()} table ${id} round ${r.round}: ${r.symbol}, ${r.players.length} players (${r.by}), ${r.paid ? "paid" : "no prize"}, tx ${r.tx ?? "not found yet"}`);
}

/** Keep the longest stretch that still shows the shape: every dev trade, plus an even spread. */
function thin<T extends { dev: boolean }>(p: T[], max = 260): T[] {
  if (p.length <= max) return p;
  const step = p.length / max;
  return p.filter((q, i) => q.dev || i === p.length - 1 || Math.floor(i / step) !== Math.floor((i - 1) / step));
}

function exportSite() {
  const rounds = readRounds();
  const outcomes = JSON.parse(fs.readFileSync(path.join(ROOT, "data/private/outcomes.json"), "utf8")).launches as { mint: string; curve: string }[];
  const curveOf = new Map(outcomes.map((l) => [l.mint, l.curve]));
  const paths = new Map<string, unknown>();
  for (const r of rounds) {
    if (paths.has(r.mint)) continue;
    const curve = curveOf.get(r.mint);
    const file = curve && path.join(ROOT, "data/cache", `${curve}.json`);
    if (!file || !fs.existsSync(file)) continue;
    const p = thin(pathOf(JSON.parse(fs.readFileSync(file, "utf8"))) as { t: number; m: number; dev: boolean; buy: boolean }[]);
    paths.set(r.mint, p.map((q) => [q.t, Math.round(q.m * 1000) / 1000, (q.dev ? 1 : 0) | (q.buy ? 2 : 0)]));
  }
  const list = rounds.map((r) => ({ ...r, path: paths.get(r.mint) ?? null }));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(list) + "\n");
  console.log(`rounds.json: ${list.length} rounds, ${paths.size} price paths`);
}

const [cmd, ...rest] = process.argv.slice(2);
const ids = rest.map(Number).filter((n) => Number.isInteger(n));
if (cmd === "export") {
  exportSite();
} else if (cmd === "snapshot" || cmd === "watch") {
  const tee = teeAnon();
  const known = new Set(readRounds().map((r) => `${r.table}:${r.round}`));
  const test = ours();
  if (cmd === "snapshot") {
    for (const id of ids) await capture(tee, id, known, test, true);
  } else {
    console.log(`watching tables ${ids.join(", ")}`);
    for (;;) {
      for (const id of ids) await capture(tee, id, known, test, true).catch((e) => console.log(`table ${id}: ${String(e).slice(0, 120)}`));
      await sleep(4000);
    }
  }
} else {
  console.log("usage: node scripts/rounds.ts watch <ids...> | snapshot <ids...> | export");
}
