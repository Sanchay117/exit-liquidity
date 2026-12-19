// Read what each MagicBlock commit wrote to a table, from Solana alone.
//
// A commit lands in two steps. MagicBlock's committor program writes the new data
// into a buffer account in chunks, then the delegation program applies the buffer
// to the table's account. The buffer is closed afterwards, but its transactions
// stay on the ledger, so the data can be put back together from them.
//
// The layout below is worked out from our own commits, not from documentation.
// It is checked each time: replaying every commit of a table has to give the
// table's account on Solana, byte for byte.
//   chunk instruction: 2, account key (32), commit id (u64), two bumps,
//                      offset (u32), length (u32), bytes
//   the whole buffer:  account length (u32), segment count (u32),
//                      per segment: where its bytes start among the changed bytes
//                      (u32) and where they go in the account (u32),
//                      then the changed bytes
import bs58 from "bs58";
import * as X from "./exit.ts";
import type { Rpc } from "./rpc.ts";

const COMMITTOR = "ComtrB2KEaWgXsW1dhr1xYL4Ht4Bjj3gXnnL6KMdABq";
const DELEGATION = "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh";

interface RawIx { programIdIndex: number; accounts: number[]; data: string }

export interface Commit {
  id: number;
  /** the transaction that applied it to the table */
  tx: string;
  slot: number;
  blockTime: number;
  logs: string[];
  /** the transactions that carried the data */
  chunkTxs: string[];
  accountLen: number;
  segments: { at: number; bytes: Buffer }[];
}

const TX = { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" };
const keysOf = (tx: any): string[] => [...tx.transaction.message.accountKeys, ...(tx.meta?.loadedAddresses?.writable ?? []), ...(tx.meta?.loadedAddresses?.readonly ?? [])];

/** The delegation program's instruction that applies a commit to `table`, if this transaction has one. */
function commitIx(tx: any, table: string): { ix: RawIx; keys: string[] } | null {
  const keys = keysOf(tx);
  const ix = (tx.transaction.message.instructions as RawIx[]).find((i) => keys[i.programIdIndex] === DELEGATION && i.accounts.some((a) => keys[a] === table));
  return ix ? { ix, keys } : null;
}

async function readCommit(rpc: Rpc, signature: string, tx: any, table: string): Promise<Commit | null> {
  const found = commitIx(tx, table)!;
  const named = found.ix.accounts.map((a) => found.keys[a]);
  // The buffer is the fifth account in every commit we have seen; the rest are a fallback.
  const candidates = [...new Set([named[4], ...named])].filter((k) => k && k !== table && !/^1+$/.test(k));
  for (const buffer of candidates) {
    const sigs = (await rpc("getSignaturesForAddress", [buffer, { limit: 100, commitment: "confirmed" }])).filter((s: any) => !s.err);
    const txs = await Promise.all(sigs.map((s: any) => rpc("getTransaction", [s.signature, TX])));
    const chunks: { offset: number; bytes: Buffer; tx: string; id: number }[] = [];
    txs.forEach((t, k) => {
      if (!t) return;
      const keys = keysOf(t);
      for (const i of t.transaction.message.instructions as RawIx[]) {
        if (keys[i.programIdIndex] !== COMMITTOR) continue;
        const d = Buffer.from(bs58.decode(i.data));
        if (d[0] !== 2 || bs58.encode(d.subarray(1, 33)) !== table) continue;
        chunks.push({ id: Number(d.readBigUInt64LE(33)), offset: d.readUInt32LE(43), bytes: d.subarray(51, 51 + d.readUInt32LE(47)), tx: sigs[k].signature });
      }
    });
    if (!chunks.length) continue;
    chunks.sort((a, b) => a.offset - b.offset);
    let end = 0;
    for (const c of chunks) {
      if (c.offset !== end) return null; // a chunk is missing
      end += c.bytes.length;
    }
    return {
      id: chunks[0].id, tx: signature, slot: tx.slot, blockTime: tx.blockTime, logs: tx.meta?.logMessages ?? [],
      chunkTxs: chunks.map((c) => c.tx), ...unpack(Buffer.concat(chunks.map((c) => c.bytes))),
    };
  }
  return null;
}

function unpack(buf: Buffer) {
  const accountLen = buf.readUInt32LE(0);
  const n = buf.readUInt32LE(4);
  const body = buf.subarray(8 + n * 8);
  const segments = [];
  for (let i = 0; i < n; i++) {
    const from = buf.readUInt32LE(8 + i * 8);
    const to = i + 1 < n ? buf.readUInt32LE(8 + (i + 1) * 8) : body.length;
    segments.push({ at: buf.readUInt32LE(12 + i * 8), bytes: body.subarray(from, to) });
  }
  return { accountLen, segments };
}

/** Remembers what it has read, so calling it again only fetches what is new. */
export class CommitReader {
  private commits = new Map<string, Commit>();
  private other = new Set<string>();
  /** commits whose data the RPC couldn't give us */
  unreadable: string[] = [];
  readonly table: string;
  private rpc: Rpc;
  constructor(rpc: Rpc, table: string) {
    this.rpc = rpc;
    this.table = table;
  }

  /** Every commit of the table so far, oldest first, or only those after transaction `after`. */
  async read(after?: string | null): Promise<Commit[]> {
    const sigs: { signature: string; err: unknown }[] = [];
    for (let before: string | undefined; ; before = sigs.at(-1)!.signature) {
      const page = await this.rpc("getSignaturesForAddress", [this.table, { limit: 1000, commitment: "confirmed", ...(before ? { before } : {}), ...(after ? { until: after } : {}) }]);
      sigs.push(...page);
      if (page.length < 1000) break;
    }
    this.unreadable = [];
    const found: Commit[] = [];
    for (const { signature, err } of sigs.reverse()) {
      if (err || this.other.has(signature)) continue;
      const known = this.commits.get(signature);
      if (known) { found.push(known); continue; }
      const tx = await this.rpc("getTransaction", [signature, TX]);
      if (!tx) { this.unreadable.push(signature); continue; }
      if (!commitIx(tx, this.table)) { this.other.add(signature); continue; }
      const c = await readCommit(this.rpc, signature, tx, this.table);
      if (!c) { this.unreadable.push(signature); continue; }
      this.commits.set(signature, c);
      found.push(c);
    }
    return found.sort((a, b) => a.id - b.id);
  }

  /** The table's account today, and the slot it was read at. */
  async account(): Promise<{ data: Buffer; slot: number }> {
    const info = await this.rpc("getAccountInfo", [this.table, { encoding: "base64", commitment: "confirmed" }]);
    if (!info?.value) throw new Error(`no account ${this.table} on Solana`);
    return { data: Buffer.from(info.value.data[0], "base64"), slot: info.context.slot };
  }
}

/**
 * The table's account after each commit. Bytes that no commit touched haven't
 * changed since the table was delegated, so they come from today's account; the
 * rest start at zero, which is how a new table starts.
 */
export function replay(commits: Commit[], today: Buffer): Buffer[] {
  let state: Buffer = Buffer.from(today);
  for (const c of commits) for (const s of c.segments) state.fill(0, s.at, s.at + s.bytes.length);
  return commits.map((c) => (state = applyCommit(state, c)));
}

/** The account after one more commit. */
export function applyCommit(state: Buffer, c: Commit): Buffer {
  const next = Buffer.alloc(c.accountLen);
  state.copy(next, 0, 0, Math.min(state.length, c.accountLen));
  for (const s of c.segments) s.bytes.copy(next, s.at);
  return next;
}

// ───────────── the round a commit records ─────────────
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

/** The finished round in a commit: `t` is the table's account right after it. */
export function recordFrom(id: number, c: Commit, t: X.Table, ourWallets: Set<string>): RoundRecord | null {
  if (!t.revealMint || t.status !== REVEAL) return null;
  const players: Player[] = t.seats
    .filter((s) => s.occupied && s.round === t.round)
    .map((s) => ({ name: s.name, wallet: s.player.toBase58(), pnlBps: s.pnlBps, beat: s.beat, rank: s.rank, trades: s.trades }))
    .sort((a, b) => a.rank - b.rank);
  const ours = players.filter((p) => p.name.startsWith("bot-") || ourWallets.has(p.wallet)).length;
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
