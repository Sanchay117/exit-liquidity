// Read every finished round back from Solana, and write the public list the site reads.
//
//   node scripts/rounds.ts sync 1 9      bring data/rounds.jsonl up to date
//   node scripts/rounds.ts watch 1 9     keep doing that, and export after each new round
//   node scripts/rounds.ts export        write public/data/rounds.json for the site
//
// Records go to data/rounds.jsonl (public: only launches that were played). They are
// rebuilt from each round's commit on Solana devnet (see commit-data.ts), so a round
// that ends while nothing of ours is running is picked up later.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as X from "../src/chain/exit.ts";
import { CommitReader, devnet, replay, type Commit } from "./commit-data.ts";
// @ts-ignore plain ESM helper shared with the data pipeline
import { chainOrder, pathOf } from "../../data/scripts/tape.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LOG = path.join(ROOT, "data/rounds.jsonl");
const TEST_WALLETS = path.join(ROOT, "data/test-wallets.txt");
const OUT = path.join(ROOT, "web/public/data/rounds.json");
const REVEAL = 4;

export interface Player { name: string; wallet: string; pnlBps: number; beat: number; rank: number; trades: number }
export interface RoundRecord {
  table: number; round: number; bellAt: string;
  /** who played: only our own test wallets and bots, or at least one outside player */
  by: "test" | "players" | "unknown";
  /** how many of the players were ours */
  ours: number;
  players: Player[]; winner: string | null; prizeLamports: number;
  symbol: string; name: string; mint: string; launchedAt: string | null;
  devSoldS: number | null; inProfit: number; buyers: number; peak: number; graduated: boolean;
  drawnBy: "vrf" | "fallback" | "unknown"; tapeSha256: string;
  /** the transaction that committed the round, and the ones that carried its data */
  tx: string; dataTxs: string[]; paid: boolean;
}

function readRounds(): RoundRecord[] {
  if (!fs.existsSync(LOG)) return [];
  return fs.readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function testWallets(): Set<string> {
  if (!fs.existsSync(TEST_WALLETS)) return new Set();
  return new Set(fs.readFileSync(TEST_WALLETS, "utf8").split("\n").map((l) => l.split("#")[0].trim()).filter(Boolean));
}

function recordFrom(id: number, c: Commit, t: X.Table, test: Set<string>): RoundRecord | null {
  if (!t.revealMint || t.status !== REVEAL) return null;
  const players: Player[] = t.seats
    .filter((s) => s.occupied && s.round === t.round)
    .map((s) => ({ name: s.name, wallet: s.player.toBase58(), pnlBps: s.pnlBps, beat: s.beat, rank: s.rank, trades: s.trades }))
    .sort((a, b) => a.rank - b.rank);
  const ours = players.filter((p) => p.name.startsWith("bot-") || test.has(p.wallet)).length;
  // The prize counts only if this same transaction paid it.
  const paid = c.logs.map((l) => l.match(/paid (\d+) lamports to the winner of round (\d+)/)).find((m) => m && Number(m[2]) === Number(t.round));
  return {
    table: id,
    round: Number(t.round),
    bellAt: new Date(t.phaseTs * 1000).toISOString(),
    by: players.length === 0 ? "unknown" : ours === players.length ? "test" : "players",
    ours,
    players,
    winner: paid && t.winner !== X.NO_SEAT ? t.seats[t.winner].name : null,
    prizeLamports: paid ? Number(paid[1]) : 0,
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
    tx: c.tx,
    dataTxs: c.chunkTxs,
    paid: !!paid,
  };
}

/** Bring one table's records up to date. Returns the rounds that are new. */
async function sync(id: number, reader: CommitReader): Promise<RoundRecord[]> {
  const commits = await reader.read();
  if (reader.unreadable.length) console.log(`table ${id}: ${reader.unreadable.length} commits can't be read yet`);
  if (!commits.length) return [];
  if (commits.some((c, i) => c.id !== i + 1)) throw new Error(`commits ${commits.map((c) => c.id).join(",")} aren't 1 to ${commits.length}: one is missing`);
  const today = await reader.account();
  const states = replay(commits, today.data);
  const test = testWallets();
  const all = new Map(readRounds().map((r) => [`${r.table}:${r.round}`, r]));
  const fresh: RoundRecord[] = [];
  commits.forEach((c, i) => {
    const r = recordFrom(id, c, X.decodeTable(states[i]), test);
    if (!r) return;
    const key = `${id}:${r.round}`;
    if (!all.has(key)) fresh.push(r);
    all.set(key, r);
  });
  const lines = [...all.values()].sort((a, b) => a.bellAt.localeCompare(b.bellAt)).map((r) => JSON.stringify(r)).join("\n") + "\n";
  if (!fs.existsSync(LOG) || fs.readFileSync(LOG, "utf8") !== lines) fs.writeFileSync(LOG, lines);
  return fresh;
}

/** Keep the longest stretch that still shows the shape: every dev trade, plus an even spread. */
function thin<T extends { dev: boolean }>(p: T[], max = 260): T[] {
  if (p.length <= max) return p;
  const step = p.length / max;
  return p.filter((q, i) => q.dev || i === p.length - 1 || Math.floor(i / step) !== Math.floor((i - 1) / step));
}

function exportSite() {
  const rounds = readRounds();
  const outcomes = JSON.parse(fs.readFileSync(path.join(ROOT, "data/private/outcomes.json"), "utf8")).launches as { mint: string; curve: string; createSig?: string }[];
  const byMint = new Map(outcomes.map((l) => [l.mint, l]));
  const paths = new Map<string, unknown>();
  for (const r of rounds) {
    if (paths.has(r.mint)) continue;
    const curve = byMint.get(r.mint)?.curve;
    const file = curve && path.join(ROOT, "data/cache", `${curve}.json`);
    if (!file || !fs.existsSync(file)) continue;
    const p = thin(pathOf(JSON.parse(fs.readFileSync(file, "utf8"))) as { t: number; m: number; dev: boolean; buy: boolean }[]);
    paths.set(r.mint, p.map((q) => [q.t, Math.round(q.m * 1000) / 1000, (q.dev ? 1 : 0) | (q.buy ? 2 : 0)]));
  }
  // A played launch is no longer secret: publish its outcome record, salt included,
  // so anyone can hash it and find it in data/outcomes.sha256, and the transactions
  // of its trades, so anyone can rebuild its tape from mainnet.
  fs.mkdirSync(path.join(ROOT, "data/revealed"), { recursive: true });
  const slots = fs.readdirSync(path.join(ROOT, "data/private"))
    .filter((f) => /^vault-.+\.json$/.test(f))
    .flatMap((f) => JSON.parse(fs.readFileSync(path.join(ROOT, "data/private", f), "utf8")).slots as { mint: string; sigs: string[]; trades: number; tapeSha256: string }[]);
  for (const r of rounds) {
    const rec = byMint.get(r.mint);
    if (rec) fs.writeFileSync(path.join(ROOT, "data/revealed", `${r.mint}.json`), JSON.stringify(rec, null, 1) + "\n");
    const slot = slots.find((s) => s.mint === r.mint);
    if (rec && slot) {
      // The first trade after the 15 minutes, if we recorded one, shows that the last ones aren't missing.
      const launch = JSON.parse(fs.readFileSync(path.join(ROOT, "data/cache", `${rec.curve}.json`), "utf8"));
      const order = (chainOrder(launch.create, launch.trades).trades as { sig: string }[]).map((t) => t.sig);
      const nextSig = order[order.lastIndexOf(slot.sigs.at(-1)!) + 1] ?? null;
      const trades = { mint: r.mint, createSig: rec.createSig, nextSig, trades: slot.trades, tapeSha256: slot.tapeSha256, sigs: slot.sigs };
      fs.writeFileSync(path.join(ROOT, "data/revealed", `${r.mint}.trades.json`), JSON.stringify(trades, null, 1) + "\n");
    }
  }
  const list = rounds.map((r) => ({ ...r, path: paths.get(r.mint) ?? null }));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(list) + "\n");
  console.log(`rounds.json: ${list.length} rounds, ${paths.size} price paths`);
}

const say = (r: RoundRecord) =>
  console.log(`${new Date().toISOString()} table ${r.table} round ${r.round}: ${r.symbol}, ${r.players.length} players (${r.by}), ${r.paid ? `${r.winner} was paid` : "no prize"}, tx ${r.tx}`);

const [cmd, ...rest] = process.argv.slice(2);
const ids = rest.map(Number).filter((n) => Number.isInteger(n));
if (cmd === "export") {
  exportSite();
} else if ((cmd === "sync" || cmd === "watch") && ids.length) {
  const readers = new Map(ids.map((id) => [id, new CommitReader(devnet, X.tablePda(id).toBase58())]));
  if (cmd === "watch") console.log(`watching tables ${ids.join(", ")}`);
  do {
    let news = 0;
    for (const [id, reader] of readers) {
      try {
        const fresh = await sync(id, reader);
        fresh.forEach(say);
        news += fresh.length;
      } catch (e) {
        console.log(`table ${id}: ${String(e).slice(0, 160)}`);
        if (cmd === "sync") process.exitCode = 1;
      }
    }
    if (cmd === "watch") {
      if (news) exportSite();
      await new Promise((f) => setTimeout(f, 20_000));
    }
  } while (cmd === "watch");
} else {
  console.log("usage: node scripts/rounds.ts sync <ids...> | watch <ids...> | export");
}
