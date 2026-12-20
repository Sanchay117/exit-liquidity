// Client for the Exit Liquidity program: addresses, instruction builders and
// account decoders. Shared by the site and the scripts in web/scripts.
import { PublicKey, SystemProgram, TransactionInstruction, type AccountMeta } from "@solana/web3.js";
import { ACC, IX } from "./disc.ts";

export const PROGRAM_ID = new PublicKey("ExitbREgs5iv6f8m5RwCDCyWDdfLa33Wo6jd7aEEgoSe");
export const DELEGATION_PROGRAM_ID = new PublicKey("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
export const PERMISSION_PROGRAM_ID = new PublicKey("ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1");
export const MAGIC_PROGRAM_ID = new PublicKey("Magic11111111111111111111111111111111111111");
export const MAGIC_CONTEXT_ID = new PublicKey("MagicContext1111111111111111111111111111111");
export const EPHEMERAL_VAULT_ID = new PublicKey("MagicVau1t999999999999999999999999999999999");
export const VRF_PROGRAM_ID = new PublicKey("Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz");
export const EPHEMERAL_QUEUE = new PublicKey("5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc");
export const SLOT_HASHES = new PublicKey("SysvarS1otHashes111111111111111111111111111");
export const HYDRA_EPHEMERAL_ID = new PublicKey("eHyd5BU8QffvHi4GnXwxrK4WpS7pM2x9UGKHBWii7mf");
/** The Private Ephemeral Rollup (TEE) validator on devnet. */
export const TEE_VALIDATOR = new PublicKey("MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo");
export const TEE_RPC = "https://devnet-tee.magicblock.app";

export const SEATS = 6;
export const FILLS = 48;
export const STATUS = ["idle", "lobby", "drawing", "live", "reveal"] as const;
export const F_BUY = 1, F_DEV = 2, F_PLAYER = 4, F_GRAD = 8;
export const R_GRADUATED = 1, R_VRF = 2, R_FALLBACK = 4;
export const NO_SEAT = 255;
export const NEVER = 0xffff;
export const WHO_PLAYER = 0xffff;

/** The program's errors in the order of `ExitError` in lib.rs; Anchor numbers them from 6000.
 *  The rollup sends back no logs for a failed transaction, only this number. */
export const ERRORS = [
  "Bad config", "No such seat", "Seat taken", "Already seated at this table", "A round is running; join the next one",
  "Table not ready", "Vault already sealed", "Bad vault data", "Market closed", "Not seated in this round",
  "Bad amount", "Crank account does not match", "Table needs more lamports", "Seat accounts missing",
  "Not this program's table", "That wallet did not win this round", "This round was already paid",
  "Not sent by a Magic Action", "Wrong fee vault", "Every launch in this vault has been played",
] as const;

/** The program's message for a custom error number, if it is one of ours. */
export const errorText = (code: number): string | null => ERRORS[code - 6000] ?? null;

const enc = new TextEncoder();
const pda = (seeds: Uint8Array[], program = PROGRAM_ID) => PublicKey.findProgramAddressSync(seeds, program)[0];
export const tablePda = (id: number) => pda([enc.encode("table"), Uint8Array.of(id)]);
export const seatPda = (table: PublicKey, i: number) => pda([enc.encode("seat"), table.toBytes(), Uint8Array.of(i)]);
export const vaultPda = (table: PublicKey) => pda([enc.encode("vault"), table.toBytes()]);
export const prizePda = (table: PublicKey) => pda([enc.encode("prize"), table.toBytes()]);
export const permissionPda = (account: PublicKey) => pda([enc.encode("permission:"), account.toBytes()], PERMISSION_PROGRAM_ID);
export const crankPda = (sponsor: PublicKey, seed: Uint8Array) => pda([enc.encode("crank"), sponsor.toBytes(), seed], HYDRA_EPHEMERAL_ID);
export const magicFeeVault = (validator = TEE_VALIDATOR) => pda([enc.encode("magic-fee-vault"), validator.toBytes()], DELEGATION_PROGRAM_ID);
export const escrowPda = (authority: PublicKey, index = 255) =>
  pda([enc.encode("balance"), authority.toBytes(), Uint8Array.of(index)], DELEGATION_PROGRAM_ID);

// ───────────── bytes ─────────────
class W {
  b: number[] = [];
  bytes(a: ArrayLike<number>) { for (let i = 0; i < a.length; i++) this.b.push(a[i]); return this; }
  u8(v: number) { this.b.push(v & 0xff); return this; }
  u16(v: number) { return this.u8(v).u8(v >> 8); }
  u32(v: number) { const d = new DataView(new ArrayBuffer(4)); d.setUint32(0, v, true); return this.bytes(new Uint8Array(d.buffer)); }
  u64(v: bigint) { const d = new DataView(new ArrayBuffer(8)); d.setBigUint64(0, v, true); return this.bytes(new Uint8Array(d.buffer)); }
  vec(a: Uint8Array) { return this.u32(a.length).bytes(a); }
  done() { return Buffer.from(this.b); }
}

class R {
  o = 0;
  d: DataView;
  buf: Uint8Array;
  constructor(buf: Uint8Array, o = 0) { this.buf = buf; this.d = new DataView(buf.buffer, buf.byteOffset, buf.byteLength); this.o = o; }
  u8() { return this.buf[this.o++]; }
  u16() { const v = this.d.getUint16(this.o, true); this.o += 2; return v; }
  u32() { const v = this.d.getUint32(this.o, true); this.o += 4; return v; }
  i32() { const v = this.d.getInt32(this.o, true); this.o += 4; return v; }
  u64() { const v = this.d.getBigUint64(this.o, true); this.o += 8; return v; }
  i64() { const v = this.d.getBigInt64(this.o, true); this.o += 8; return v; }
  key() { const k = new PublicKey(this.buf.subarray(this.o, this.o + 32)); this.o += 32; return k; }
  raw(n: number) { const v = this.buf.slice(this.o, this.o + n); this.o += n; return v; }
  skip(n: number) { this.o += n; return this; }
}

const text = (b: Uint8Array) => new TextDecoder().decode(b).replace(/\0+$/g, "").trim();

function sameDisc(data: Uint8Array, d: readonly number[]) {
  for (let i = 0; i < 8; i++) if (data[i] !== d[i]) return false;
  return true;
}

// ───────────── accounts ─────────────
export interface TableConfig {
  lobbyMs: number; liveMs: number; revealMs: number; drawTimeoutMs: number;
  speed: number; feeBps: number; startCash: bigint; prize: bigint;
}

export interface SeatInfo {
  player: PublicKey; round: bigint; finalValue: bigint; tokensEnd: bigint; name: string;
  pnlBps: number; trades: number; occupied: boolean; rank: number; beat: number;
}

export interface Fill { sol: bigint; tokens: bigint; xAfter: bigint; yAfter: bigint; tMs: number; who: number; flags: number; seq: bigint }

export interface Table {
  authority: PublicKey; vault: PublicKey; crank: PublicKey; feeVault: PublicKey;
  round: bigint; vrfNonce: bigint; fillSeq: bigint; roundSeq0: bigint; x: bigint; y: bigint; x0: bigint; y0: bigint;
  startCash: bigint; prize: bigint; phaseSlot: bigint; phaseTs: number;
  lobbyMs: number; liveMs: number; revealMs: number; drawTimeoutMs: number; elapsedMs: number; endMs: number;
  ghostTrades: number; playerTrades: number;
  speed: number; feeBps: number; nLaunches: number; revealCatalog: number; played: number;
  revealBuyers: number; revealInProfit: number; revealDevSoldS: number; revealPeakX100: number;
  bump: number; id: number; status: number; sealed: boolean; retired: boolean; drawPending: boolean; winner: number; revealFlags: number;
  revealT0: number; revealMint: PublicKey | null; revealHash: string; revealName: string; revealSymbol: string;
  seats: SeatInfo[];
  fills: Fill[];
}

export const TABLE_SIZE = 8 + 2808;

export function decodeTable(data: Uint8Array): Table {
  if (!sameDisc(data, ACC.Table)) throw new Error("not a Table account");
  const r = new R(data, 8);
  const t = {
    authority: r.key(), vault: r.key(), crank: r.key(), feeVault: r.key(),
    round: r.u64(), vrfNonce: r.u64(), fillSeq: r.u64(), roundSeq0: r.u64(), x: r.u64(), y: r.u64(), x0: r.u64(), y0: r.u64(),
    startCash: r.u64(), prize: r.u64(), phaseSlot: r.u64(), phaseTs: Number(r.i64()),
    lobbyMs: r.u32(), liveMs: r.u32(), revealMs: r.u32(), drawTimeoutMs: r.u32(), elapsedMs: r.u32(), endMs: r.u32(),
    ghostTrades: r.u32(), playerTrades: r.u32(),
    speed: r.u16(), feeBps: r.u16(), nLaunches: r.u16(), revealCatalog: r.u16(), played: r.u16(),
    revealBuyers: r.u16(), revealInProfit: r.u16(), revealDevSoldS: r.u16(), revealPeakX100: r.u16(),
    bump: r.u8(), id: r.u8(), status: r.u8(), seal: r.u8(), drawPending: r.u8() === 1, winner: r.u8(), revealFlags: r.u8(),
  } as Partial<Table> & { seal: number } as Table & { seal: number };
  t.sealed = t.seal === 1; // tape loaded and open for play
  t.retired = t.seal === 2; // closed for good
  r.skip(1 + 6);
  t.revealT0 = Number(r.i64());
  const mint = r.raw(32);
  t.revealMint = mint.some((b) => b !== 0) ? new PublicKey(mint) : null;
  t.revealHash = Buffer.from(r.raw(32)).toString("hex");
  t.revealName = text(r.raw(32));
  t.revealSymbol = text(r.raw(16));
  t.seats = [];
  for (let i = 0; i < SEATS; i++) {
    t.seats.push({
      player: r.key(), round: r.u64(), finalValue: r.u64(), tokensEnd: r.u64(), name: text(r.raw(12)),
      pnlBps: r.i32(), trades: r.u16(), occupied: r.u8() === 1, rank: r.u8(), beat: r.u16(),
    });
    r.skip(2);
  }
  const raw: Fill[] = [];
  for (let i = 0; i < FILLS; i++) {
    raw.push({ sol: r.u64(), tokens: r.u64(), xAfter: r.u64(), yAfter: r.u64(), tMs: r.u32(), who: r.u16(), flags: r.u8(), seq: 0n });
    r.skip(1);
  }
  // fills is a ring: the newest is at (fillSeq - 1) % FILLS
  const n = t.fillSeq < BigInt(FILLS) ? Number(t.fillSeq) : FILLS;
  t.fills = [];
  for (let k = n; k >= 1; k--) {
    const seq = t.fillSeq - BigInt(k);
    const f = raw[Number(seq % BigInt(FILLS))];
    t.fills.push({ ...f, seq });
  }
  return t;
}

export interface Seat {
  table: PublicKey; player: PublicKey; round: bigint; cash: bigint; tokens: bigint; spent: bigint; got: bigint;
  trades: number; index: number; bump: number;
}

export function decodeSeat(data: Uint8Array): Seat {
  if (!sameDisc(data, ACC.Seat)) throw new Error("not a Seat account");
  const r = new R(data, 8);
  return {
    table: r.key(), player: r.key(), round: r.u64(), cash: r.u64(), tokens: r.u64(), spent: r.u64(), got: r.u64(),
    trades: r.u16(), index: r.u8(), bump: r.u8(),
  };
}

export interface Prize { table: PublicKey; lastRound: bigint; roundsPaid: bigint; paidTotal: bigint; bump: number }

export function decodePrize(data: Uint8Array): Prize {
  if (!sameDisc(data, ACC.Prize)) throw new Error("not a Prize account");
  const r = new R(data, 8);
  return { table: r.key(), lastRound: r.u64(), roundsPaid: r.u64(), paidTotal: r.u64(), bump: r.u8() };
}

/** The price of one whole token (1e6 base units) in SOL, from the curve's virtual reserves. */
export const priceSol = (x: bigint, y: bigint) => (Number(x) / 1e9) / (Number(y) / 1e6);

/** Mirror of the program's curve (rounding in the curve's favour). */
export function quoteBuy(x: bigint, y: bigint, solIn: bigint) {
  const k = x * y;
  const nx = x + solIn;
  const ny = (k + nx - 1n) / nx;
  return y - ny;
}
export function quoteSell(x: bigint, y: bigint, tokensIn: bigint) {
  const k = x * y;
  const ny = y + tokensIn;
  const nx = (k + ny - 1n) / ny;
  return x - nx;
}

// ───────────── instructions ─────────────
const m = (pubkey: PublicKey, isSigner = false, isWritable = false): AccountMeta => ({ pubkey, isSigner, isWritable });
const ix = (data: Buffer, keys: AccountMeta[]) => new TransactionInstruction({ programId: PROGRAM_ID, keys, data });
const d = (name: keyof typeof IX) => Buffer.from(IX[name]);

export function encodeConfig(c: TableConfig) {
  return new W().u32(c.lobbyMs).u32(c.liveMs).u32(c.revealMs).u32(c.drawTimeoutMs).u16(c.speed).u16(c.feeBps).u64(c.startCash).u64(c.prize).done();
}

// base layer
export const initTableIx = (authority: PublicKey, id: number, cfg: TableConfig, sponsorLamports: bigint) =>
  ix(Buffer.concat([d("init_table"), Buffer.of(id), encodeConfig(cfg), new W().u64(sponsorLamports).done()]), [
    m(authority, true, true), m(tablePda(id), false, true), m(SystemProgram.programId),
  ]);

export const initSeatIx = (authority: PublicKey, table: PublicKey, i: number) =>
  ix(Buffer.concat([d("init_seat"), Buffer.of(i)]), [m(authority, true, true), m(table), m(seatPda(table, i), false, true), m(SystemProgram.programId)]);

export const initPrizeIx = (authority: PublicKey, id: number, amount: bigint) => {
  const table = tablePda(id);
  return ix(Buffer.concat([d("init_prize"), Buffer.of(id), new W().u64(amount).done()]), [
    m(authority, true, true), m(table), m(prizePda(table), false, true), m(SystemProgram.programId),
  ]);
};

function delegateKeys(account: PublicKey) {
  return [
    m(pda([enc.encode("buffer"), account.toBytes()]), false, true),
    m(pda([enc.encode("delegation"), account.toBytes()], DELEGATION_PROGRAM_ID), false, true),
    m(pda([enc.encode("delegation-metadata"), account.toBytes()], DELEGATION_PROGRAM_ID), false, true),
    m(account, false, true),
    m(PROGRAM_ID),
    m(DELEGATION_PROGRAM_ID),
    m(SystemProgram.programId),
  ];
}

export const delegateTableIx = (payer: PublicKey, id: number, validator = TEE_VALIDATOR) =>
  ix(Buffer.concat([d("delegate_table"), Buffer.of(id)]), [m(payer, true, true), ...delegateKeys(tablePda(id)), m(validator)]);

export const delegateSeatIx = (payer: PublicKey, table: PublicKey, i: number, validator = TEE_VALIDATOR) =>
  ix(Buffer.concat([d("delegate_seat"), Buffer.of(i)]), [m(payer, true, true), m(table), ...delegateKeys(seatPda(table, i)), m(validator)]);

export const claimPrizeIx = (table: PublicKey, winner: PublicKey, round: bigint, seat: number) =>
  ix(Buffer.concat([d("claim_prize"), new W().u64(round).u8(seat).done()]), [m(table), m(prizePda(table), false, true), m(winner, false, true)]);

// rollup: house
const permKeys = () => [m(PERMISSION_PROGRAM_ID), m(EPHEMERAL_VAULT_ID, false, true), m(MAGIC_PROGRAM_ID)];

export const configureIx = (authority: PublicKey, table: PublicKey, cfg: TableConfig) =>
  ix(Buffer.concat([d("configure"), encodeConfig(cfg)]), [m(authority, true), m(table, false, true)]);

export const retireIx = (authority: PublicKey, table: PublicKey) => ix(d("retire"), [m(authority, true), m(table, false, true)]);

export const tablePermissionIx = (authority: PublicKey, table: PublicKey) =>
  ix(d("table_permission"), [m(authority, true), m(table, false, true), m(permissionPda(table), false, true), ...permKeys()]);

export const seatPermissionIx = (authority: PublicKey, table: PublicKey, i: number) => {
  const seat = seatPda(table, i);
  return ix(Buffer.concat([d("seat_permission"), Buffer.of(i)]), [
    m(authority, true), m(table), m(seat, false, true), m(permissionPda(seat), false, true), ...permKeys(),
  ]);
};

export const createVaultIx = (authority: PublicKey, table: PublicKey, size: number) => {
  const vault = vaultPda(table);
  return ix(Buffer.concat([d("create_vault"), new W().u32(size).done()]), [
    m(authority, true), m(table, false, true), m(vault, false, true), m(permissionPda(vault), false, true), ...permKeys(),
  ]);
};

/** Grow the vault towards `size` by at most 10,240 bytes; repeat until it is there. */
export const growVaultIx = (authority: PublicKey, table: PublicKey, size: number) => {
  const vault = vaultPda(table);
  return ix(Buffer.concat([d("grow_vault"), new W().u32(size).done()]), [
    m(authority, true), m(table, false, true), m(vault, false, true), m(permissionPda(vault), false, true), ...permKeys(),
  ]);
};
export const MAX_GROW = 10_240;

export const writeVaultIx = (authority: PublicKey, table: PublicKey, offset: number, data: Uint8Array) =>
  ix(Buffer.concat([d("write_vault"), new W().u32(offset).vec(data).done()]), [m(authority, true), m(table), m(vaultPda(table), false, true)]);

export const sealIx = (authority: PublicKey, table: PublicKey) => {
  const vault = vaultPda(table);
  return ix(d("seal"), [m(authority, true), m(table, false, true), m(vault, false, true), m(permissionPda(vault), false, true), ...permKeys()]);
};

export const scheduleCrankIx = (authority: PublicKey, table: PublicKey, intervalSlots: bigint, seed: Uint8Array, validator = TEE_VALIDATOR) =>
  ix(Buffer.concat([d("schedule_crank"), new W().u64(intervalSlots).bytes(seed).done()]), [
    m(authority, true), m(table, false, true), m(crankPda(table, seed), false, true), m(EPHEMERAL_VAULT_ID, false, true),
    m(MAGIC_PROGRAM_ID), m(HYDRA_EPHEMERAL_ID), m(magicFeeVault(validator)),
  ]);

// rollup: players
export const joinIx = (player: PublicKey, table: PublicKey, i: number, name: string) => {
  const seat = seatPda(table, i);
  const n = new Uint8Array(12);
  enc.encode(name.slice(0, 12)).slice(0, 12).forEach((c, k) => (n[k] = c));
  return ix(Buffer.concat([d("join"), Buffer.of(i), Buffer.from(n)]), [
    m(player, true), m(table, false, true), m(seat, false, true), m(permissionPda(seat), false, true), ...permKeys(),
  ]);
};

const tradeKeys = (player: PublicKey, table: PublicKey, i: number) => [
  m(player, true), m(table, false, true), m(vaultPda(table), false, true), m(seatPda(table, i), false, true),
];
export const buyIx = (player: PublicKey, table: PublicKey, i: number, lamports: bigint) =>
  ix(Buffer.concat([d("buy"), new W().u64(lamports).done()]), tradeKeys(player, table, i));
export const sellIx = (player: PublicKey, table: PublicKey, i: number, tokens: bigint) =>
  ix(Buffer.concat([d("sell"), new W().u64(tokens).done()]), tradeKeys(player, table, i));

/** The crank, as Hydra calls it (anyone may send it too). */
export function crankIx(table: PublicKey, validator = TEE_VALIDATOR) {
  const identity = pda([enc.encode("identity")]);
  const seats = Array.from({ length: SEATS }, (_, i) => seatPda(table, i));
  return ix(d("crank"), [
    m(table, false, true), m(vaultPda(table), false, true), m(EPHEMERAL_QUEUE, false, true), m(PERMISSION_PROGRAM_ID),
    m(EPHEMERAL_VAULT_ID, false, true), m(MAGIC_PROGRAM_ID), m(MAGIC_CONTEXT_ID, false, true), m(magicFeeVault(validator), false, true),
    m(identity), m(VRF_PROGRAM_ID), m(SLOT_HASHES), m(SystemProgram.programId),
    ...seats.map((s) => m(s, false, true)), ...seats.map((s) => m(permissionPda(s), false, true)),
  ]);
}
