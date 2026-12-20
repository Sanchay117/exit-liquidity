// The house's tool: set up a table on Solana devnet and MagicBlock's Private
// Ephemeral Rollup, load and seal its tape, and start its crank.
//
//   node scripts/house.ts status <id>
//   node scripts/house.ts base <id> [sponsorSol] [prizeSol]    create + delegate (Solana)
//   node scripts/house.ts er <id> <vault-label>                 permissions, tape, seal, crank (rollup)
//   node scripts/house.ts crank <id>                            send one crank by hand
//   node scripts/house.ts schedule <id> [intervalSlots]
//   node scripts/house.ts config <id> key=value ...
//   node scripts/house.ts retire <id> <vault-label>             close it for good; launches it never played are free again
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { ComputeBudgetProgram, LAMPORTS_PER_SOL, type Connection } from "@solana/web3.js";
import * as X from "../src/chain/exit.ts";
import { base, loadKey, logsOf, send, short, sleep, teeAs, waitFor } from "./net.ts";

const PRIVATE = new URL("../../data/private/", import.meta.url);
const admin = loadKey();
const [cmd, idArg, ...rest] = process.argv.slice(2);
const id = Number(idArg ?? 1);
const table = X.tablePda(id);

export const DEFAULT_CFG: X.TableConfig = {
  lobbyMs: 20_000, // the round starts 20 s after the first player sits down, or when the table is full
  liveMs: 95_000, // a round replays 15 minutes in 87 s (see WARP in data/scripts/tape.mjs)
  revealMs: 25_000,
  drawTimeoutMs: 8_000,
  speed: 1, // the tape is already in game time
  feeBps: 125, // pump.fun's 0.95% protocol fee + 0.30% creator fee, both ways
  startCash: 1_000_000_000n, // 1 SOL of play money per seat
  prize: 20_000_000n, // 0.02 devnet SOL to the winner of each round
};

const cu = (units = 1_400_000) => ComputeBudgetProgram.setComputeUnitLimit({ units });

async function show() {
  console.log("table", id, table.toBase58());
  const b = await base.getAccountInfo(table);
  console.log("on Solana: owner", b?.owner.toBase58() ?? "(none)", "lamports", b?.lamports);
  const p = await base.getAccountInfo(X.prizePda(table));
  if (p) {
    const z = X.decodePrize(p.data);
    console.log("prize", X.prizePda(table).toBase58(), "SOL", p.lamports / 1e9, "paid rounds", z.roundsPaid, "last round", z.lastRound);
  }
  const tee = await teeAs(admin);
  const e = await tee.getAccountInfo(table);
  if (!e) return console.log("not on the rollup yet");
  const t = X.decodeTable(e.data);
  console.log({
    status: X.STATUS[t.status], round: t.round, sealed: t.sealed, retired: t.retired, launches: t.nLaunches, played: t.played,
    elapsedMs: t.elapsedMs, endMs: t.endMs, ghost: t.ghostTrades, players: t.playerTrades, winner: t.winner,
    price: X.priceSol(t.x, t.y), crank: t.crank.toBase58(), lamports: e.lamports,
    reveal: t.revealMint ? { mint: t.revealMint.toBase58(), symbol: t.revealSymbol, name: t.revealName, buyers: t.revealBuyers, inProfit: t.revealInProfit, devSoldS: t.revealDevSoldS, hash: t.revealHash } : null,
  });
  for (const [i, s] of t.seats.entries()) if (s.occupied) console.log(" seat", i, s.name, short(s.player), "pnl bps", s.pnlBps, "rank", s.rank, "beat", s.beat);
  if (b && b.owner.equals(X.DELEGATION_PROGRAM_ID)) {
    const s = X.decodeTable(b.data);
    console.log("last commit on Solana: round", s.round, "status", X.STATUS[s.status], "winner", s.winner);
  }
}

async function setupBase(sponsorSol: number, prizeSol: number) {
  console.log("admin", admin.publicKey.toBase58(), "balance", (await base.getBalance(admin.publicKey)) / 1e9);
  if (!(await base.getAccountInfo(table))) {
    console.log("init table", id);
    await send(base, [X.initTableIx(admin.publicKey, id, DEFAULT_CFG, BigInt(Math.round(sponsorSol * LAMPORTS_PER_SOL)))], [admin]);
  }
  const missing = [];
  for (let i = 0; i < X.SEATS; i++) if (!(await base.getAccountInfo(X.seatPda(table, i)))) missing.push(i);
  if (missing.length) {
    console.log("init seats", missing.join(","));
    await send(base, missing.map((i) => X.initSeatIx(admin.publicKey, table, i)), [admin]);
  }
  if (!(await base.getAccountInfo(X.prizePda(table)))) {
    console.log("init prize with", prizeSol, "SOL");
    await send(base, [X.initPrizeIx(admin.publicKey, id, BigInt(Math.round(prizeSol * LAMPORTS_PER_SOL)))], [admin]);
  }
  const groups = [[-1, 0], [1, 2], [3, 4], [5]];
  for (const g of groups) {
    const ixs = [];
    for (const i of g) {
      const acct = i < 0 ? table : X.seatPda(table, i);
      const info = await base.getAccountInfo(acct);
      if (info?.owner.equals(X.DELEGATION_PROGRAM_ID)) continue;
      ixs.push(i < 0 ? X.delegateTableIx(admin.publicKey, id) : X.delegateSeatIx(admin.publicKey, table, i));
    }
    if (ixs.length) {
      console.log("delegate", g.map((i) => (i < 0 ? "table" : "seat " + i)).join(", "));
      await send(base, ixs, [admin]);
    }
  }
}

async function writeTape(tee: Connection, label: string) {
  const vault = readFileSync(new URL(`vault-${label}.bin`, PRIVATE));
  const vaultKey = X.vaultPda(table);
  console.log("tape", label, vault.length, "bytes, sha256", createHash("sha256").update(vault).digest("hex").slice(0, 16));
  const have = await tee.getAccountInfo(vaultKey);
  if (!have) {
    console.log("create vault", short(vaultKey));
    await send(tee, [cu(), X.createVaultIx(admin.publicKey, table, vault.length)], [admin]);
  }
  const size = (await tee.getAccountInfo(vaultKey))!.data.length;
  if (size > vault.length) throw new Error(`vault already has ${size} bytes, tape has ${vault.length}`);
  let grows = Math.ceil((vault.length - size) / X.MAX_GROW);
  if (grows > 0) console.log("growing the vault from", size, "to", vault.length, "bytes in", grows, "steps");
  while (grows > 0) {
    const n = Math.min(grows, 25);
    await send(tee, [cu(), ...Array.from({ length: n }, () => X.growVaultIx(admin.publicKey, table, vault.length))], [admin], { quiet: true });
    grows -= n;
  }
  const CHUNK = 900;
  const jobs: number[] = [];
  const now = (await tee.getAccountInfo(vaultKey))!.data;
  for (let o = 0; o < vault.length; o += CHUNK) {
    const end = Math.min(o + CHUNK, vault.length);
    if (!Buffer.from(now.subarray(o, end)).equals(vault.subarray(o, end))) jobs.push(o);
  }
  console.log("writing", jobs.length, "chunks");
  let done = 0;
  const worker = async () => {
    for (;;) {
      const o = jobs.shift();
      if (o === undefined) return;
      for (let attempt = 0; ; attempt++) {
        try {
          await send(tee, [X.writeVaultIx(admin.publicKey, table, o, vault.subarray(o, Math.min(o + CHUNK, vault.length)))], [admin], { skipPreflight: true, quiet: true });
          break;
        } catch (e) {
          if (attempt > 4) throw e;
          await sleep(500 * (attempt + 1));
        }
      }
      if (++done % 50 === 0) console.log("  ", done, "chunks written");
    }
  };
  await Promise.all(Array.from({ length: 12 }, worker));
  const back = (await tee.getAccountInfo(vaultKey))!.data;
  const same = Buffer.from(back).equals(vault);
  console.log("read back as the house before sealing:", same ? "matches" : "DIFFERS");
  if (!same) throw new Error("vault does not match the tape");
}

async function setupEr(label: string) {
  const tee = await teeAs(admin);
  const t0 = await waitFor("table on the rollup", () => tee.getAccountInfo(table), 90_000, 2000);
  console.log("table on the rollup, owner", t0.owner.toBase58(), "lamports", t0.lamports / 1e9);
  if (!(await tee.getAccountInfo(X.permissionPda(table)))) {
    console.log("table permission (public)");
    await send(tee, [X.tablePermissionIx(admin.publicKey, table)], [admin]);
  }
  for (let i = 0; i < X.SEATS; i++) {
    const seat = X.seatPda(table, i);
    await waitFor(`seat ${i} on the rollup`, () => tee.getAccountInfo(seat), 60_000, 2000);
    if (!(await tee.getAccountInfo(X.permissionPda(seat)))) {
      console.log("seat", i, "permission");
      await send(tee, [X.seatPermissionIx(admin.publicKey, table, i)], [admin]);
    }
  }
  const t = X.decodeTable((await tee.getAccountInfo(table))!.data);
  if (!t.sealed) {
    await writeTape(tee, label);
    console.log("seal");
    const sig = await send(tee, [cu(), X.sealIx(admin.publicKey, table)], [admin]);
    console.log((await logsOf(tee, sig)).filter((l) => l.includes("sealed")).join("\n"));
  }
  const after = X.decodeTable((await tee.getAccountInfo(table))!.data);
  console.log("sealed:", after.sealed, "launches:", after.nLaunches);
  const v = await tee.getAccountInfo(X.vaultPda(table)).catch((e) => ({ error: String(e) }));
  console.log("house reads the vault after sealing:", v && "data" in v ? `got ${v.data.length} bytes` : JSON.stringify(v));
  if (after.crank.equals(X.PROGRAM_ID) || after.crank.toBase58() === "11111111111111111111111111111111") await schedule(tee, 10n);
}

async function retire(label: string) {
  const file = new URL(`vault-${label}.json`, PRIVATE);
  const vault = JSON.parse(readFileSync(file, "utf8")) as { slots: { mint: string }[]; retired?: string };
  const played = readFileSync(new URL("../../data/rounds.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean)
    .map((l) => JSON.parse(l) as { table: number; mint: string }).filter((r) => r.table === id);
  const tee = await teeAs(admin);
  const read = async () => X.decodeTable((await tee.getAccountInfo(table))!.data);
  // Every launch this table showed has to be on record first, or it could be dealt out again.
  const check = (t: X.Table) => {
    if (t.nLaunches !== vault.slots.length || played.some((r) => !vault.slots.some((s) => s.mint === r.mint))) throw new Error(`vault ${label} isn't table ${id}'s`);
    if (t.played !== played.length) throw new Error(`table ${id} has played ${t.played} launches and data/rounds.jsonl has ${played.length}: run rounds.ts sync ${id} first`);
  };
  const before = await read();
  check(before);
  if (!before.retired) {
    const sig = await send(tee, [X.retireIx(admin.publicKey, table)], [admin]);
    console.log((await logsOf(tee, sig)).filter((l) => l.includes("retired")).join("\n"));
  }
  const after = await read();
  check(after);
  if (!after.retired) throw new Error(`table ${id} is still open`);
  vault.retired ??= new Date().toISOString();
  writeFileSync(file, JSON.stringify(vault, null, 1) + "\n");
  console.log(`table ${id} is closed: ${after.played} of ${after.nLaunches} launches played, ${after.nLaunches - after.played} free for another table`);
}

async function schedule(tee: Connection, intervalSlots: bigint) {
  const seed = randomBytes(32);
  console.log("schedule crank every", intervalSlots, "slots, crank", short(X.crankPda(table, seed)));
  await send(tee, [cu(), X.scheduleCrankIx(admin.publicKey, table, intervalSlots, seed)], [admin]);
}

if (cmd === "status") await show();
else if (cmd === "base") await setupBase(Number(rest[0] ?? 0.3), Number(rest[1] ?? 0.2));
else if (cmd === "er") await setupEr(rest[0] ?? "t" + id);
else if (cmd === "retire") await retire(rest[0]);
else if (cmd === "crank") {
  const tee = await teeAs(admin);
  const sig = await send(tee, [cu(), X.crankIx(table)], [admin]);
  console.log((await logsOf(tee, sig)).slice(-10).join("\n"));
} else if (cmd === "schedule") await schedule(await teeAs(admin), BigInt(rest[0] ?? 10));
else if (cmd === "config") {
  const tee = await teeAs(admin);
  const t = X.decodeTable((await tee.getAccountInfo(table))!.data);
  const cfg: X.TableConfig = {
    lobbyMs: t.lobbyMs, liveMs: t.liveMs, revealMs: t.revealMs, drawTimeoutMs: t.drawTimeoutMs,
    speed: t.speed, feeBps: t.feeBps, startCash: t.startCash, prize: t.prize,
  };
  for (const a of rest) {
    const [k, v] = a.split("=");
    if (!(k in cfg)) throw new Error("unknown key " + k);
    (cfg as any)[k] = typeof (cfg as any)[k] === "bigint" ? BigInt(v) : Number(v);
  }
  console.log(cfg);
  await send(tee, [X.configureIx(admin.publicKey, table, cfg)], [admin]);
} else {
  console.log("usage: status | base <id> [sponsorSol] [prizeSol] | er <id> <label> | crank <id> | schedule <id> [slots] | config <id> k=v | retire <id> <label>");
}
