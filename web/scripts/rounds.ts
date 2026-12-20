// Read every finished round back from Solana, and write the public list the site reads.
//
//   node scripts/rounds.ts sync 1 9      bring data/rounds.jsonl up to date, and export
//   node scripts/rounds.ts watch 1 9     keep doing that, and export again after each new round
//   node scripts/rounds.ts export        write public/data/rounds.json for the site
//
// sync also writes public/data/tables.json: each table's account after the last recorded
// round, so the site can read newer rounds from Solana itself, starting from there.
//
// Records go to data/rounds.jsonl (public: only launches that were played). They are
// rebuilt from each round's commit on Solana devnet (see src/chain/commits.ts), so a round
// that ends while nothing of ours is running is picked up later.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as X from "../src/chain/exit.ts";
import { CommitReader, recordFrom, replay, type RoundRecord } from "../src/chain/commits.ts";
import { DEVNET, rpcClient } from "../src/chain/rpc.ts";
// @ts-ignore plain ESM helper shared with the data pipeline
import { chainOrder, pathOf } from "../../data/scripts/tape.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LOG = path.join(ROOT, "data/rounds.jsonl");
const TEST_WALLETS = path.join(ROOT, "data/test-wallets.txt");
const OUT = path.join(ROOT, "web/public/data/rounds.json");
const TABLES_OUT = path.join(ROOT, "web/public/data/tables.json");
const devnet = rpcClient(DEVNET);

function readRounds(): RoundRecord[] {
  if (!fs.existsSync(LOG)) return [];
  return fs.readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function testWallets(): Set<string> {
  if (!fs.existsSync(TEST_WALLETS)) return new Set();
  return new Set(fs.readFileSync(TEST_WALLETS, "utf8").split("\n").map((l) => l.split("#")[0].trim()).filter(Boolean));
}

function saveTable(id: number, commits: number, lastTx: string | null, state: Buffer) {
  const old = fs.existsSync(TABLES_OUT) ? JSON.parse(fs.readFileSync(TABLES_OUT, "utf8")) : { tables: [] };
  const tables = [...old.tables.filter((t: { id: number }) => t.id !== id), { id, commits, lastTx, state: state.toString("base64") }].sort((a, b) => a.id - b.id);
  const text = JSON.stringify({ ours: [...testWallets()], tables }) + "\n";
  if (!fs.existsSync(TABLES_OUT) || fs.readFileSync(TABLES_OUT, "utf8") !== text) fs.writeFileSync(TABLES_OUT, text);
}

/** Bring one table's records up to date. Returns the rounds that are new. */
async function sync(id: number, reader: CommitReader): Promise<RoundRecord[]> {
  const commits = await reader.read();
  if (reader.unreadable.length) console.log(`table ${id}: ${reader.unreadable.length} commits can't be read yet`);
  if (!commits.length) {
    saveTable(id, 0, null, (await reader.account()).data);
    return [];
  }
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
  saveTable(id, commits.at(-1)!.id, commits.at(-1)!.tx, states.at(-1)!);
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
    // A launch that moved from a closed table is in two vault files; take the tape this round played.
    const slot = slots.find((s) => s.mint === r.mint && s.tapeSha256 === r.tapeSha256);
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
  // tables.json tells the site where rounds.json ends, so the two have to move together:
  // export once at the start even with nothing new, in case the last run stopped in between.
  let exported = false;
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
    if (news || !exported) exportSite();
    exported = true;
    if (cmd === "watch") await new Promise((f) => setTimeout(f, 20_000));
  } while (cmd === "watch");
} else {
  console.log("usage: node scripts/rounds.ts sync <ids...> | watch <ids...> | export");
}
