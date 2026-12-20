// Talking to Solana devnet and MagicBlock's Private Ephemeral Rollup from the
// browser. Public accounts (the tables) read with no login; a player's own seat
// is private, so a player logs in with the wallet this browser made for them.
import { Connection, Keypair, Transaction, type TransactionInstruction } from "@solana/web3.js";
import nacl from "tweetnacl";
import bs58 from "bs58";
import { TEE_RPC, errorText } from "../chain/exit.ts";
import { BASE_RPC } from "./config.ts";

export const base = new Connection(BASE_RPC, "confirmed");
/** The rollup with no login: enough for public accounts. */
export const anon = new Connection(TEE_RPC, "confirmed");

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const WALLET_KEY = "exit-liquidity.wallet.v1";
const TOKEN_KEY = "exit-liquidity.token.v1";

/** This browser's wallet: made on first visit, kept in local storage. It holds no
 *  real money; on devnet it only receives prizes. */
export function browserWallet(): Keypair {
  const saved = localStorage.getItem(WALLET_KEY);
  if (saved) {
    try {
      return Keypair.fromSecretKey(bs58.decode(saved));
    } catch {
      /* fall through and make a new one */
    }
  }
  const kp = Keypair.generate();
  localStorage.setItem(WALLET_KEY, bs58.encode(kp.secretKey));
  return kp;
}

/** Log in to the rollup: sign its challenge with the browser wallet. */
export async function login(kp: Keypair): Promise<string> {
  const me = kp.publicKey.toBase58();
  try {
    const cached = JSON.parse(localStorage.getItem(TOKEN_KEY) ?? "null");
    if (cached?.pubkey === me && cached.expiresAt > Date.now() + 5 * 60_000) return cached.token;
  } catch {
    /* ignore */
  }
  const ch = await fetch(`${TEE_RPC}/auth/challenge?pubkey=${me}`).then((r) => r.json());
  if (typeof ch.challenge !== "string") throw new Error(ch.error || "The rollup sent no login challenge");
  const signature = nacl.sign.detached(new TextEncoder().encode(ch.challenge), kp.secretKey);
  const res = await fetch(`${TEE_RPC}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pubkey: me, challenge: ch.challenge, signature: bs58.encode(signature) }),
  });
  const j = await res.json();
  if (res.status !== 200 || typeof j.token !== "string") throw new Error(j.error || "Login to the rollup failed");
  localStorage.setItem(TOKEN_KEY, JSON.stringify({ pubkey: me, token: j.token, expiresAt: j.expiresAt ?? Date.now() + 86_400_000 }));
  return j.token;
}

export const teeWith = (token: string) => new Connection(`${TEE_RPC}?token=${token}`, "confirmed");

/** A failed transaction, with the program's own reason when it gave one. */
export class TxError extends Error {
  constructor(message: string, readonly logs: string[] = []) {
    super(message);
  }
}

/** The program's message for a failed send or a failed transaction. The rollup sends back
 *  no logs for a failure, only the error number, so the number is looked up. */
function txError(e: unknown): TxError {
  const logs: string[] = (e as { logs?: string[] }).logs ?? [];
  for (const l of logs) {
    const m = l.match(/Error Message: (.+?)\.?$/);
    if (m) return new TxError(m[1], logs);
  }
  const msg = String((e as Error)?.message ?? e);
  const hex = msg.match(/custom program error: 0x([0-9a-f]+)/i);
  return new TxError((hex && errorText(parseInt(hex[1], 16))) || msg.slice(0, 140), logs);
}

function statusError(err: unknown): TxError {
  const custom = (err as { InstructionError?: [number, { Custom?: number } | string] }).InstructionError?.[1];
  const code = typeof custom === "object" ? custom.Custom : undefined;
  return new TxError((code !== undefined && errorText(code)) || "The rollup refused the transaction");
}

/** Blockhashes fetched ahead of the click, so a trade doesn't wait for one. Each transaction
 *  gets its own: the rollup treats two identical transactions as one. A blockhash stays valid
 *  on the rollup for about a minute (measured by us on 20 Dec 2026), so one under 15 s old
 *  is safe. */
class Blockhashes {
  private hash = "";
  private at = 0;
  private last = "";
  private next: Promise<void> | null = null;
  constructor(private conn: Connection) {}

  refill(): Promise<void> {
    this.next ??= this.conn
      .getLatestBlockhash("confirmed")
      .then(({ blockhash }) => {
        this.hash = blockhash;
        this.at = Date.now();
      })
      .finally(() => {
        this.next = null;
      });
    return this.next;
  }

  async take(): Promise<string> {
    for (let i = 0; i < 3; i++) {
      if (this.hash && this.hash !== this.last && Date.now() - this.at < 15_000) {
        this.last = this.hash;
        this.refill().catch(() => {}); // ready for the next trade
        return this.last;
      }
      await this.refill().catch(() => {});
    }
    throw new TxError("Couldn't reach the rollup");
  }
}

const hashes = new WeakMap<Connection, Blockhashes>();
const hashesFor = (conn: Connection) => {
  let h = hashes.get(conn);
  if (!h) hashes.set(conn, (h = new Blockhashes(conn)));
  return h;
};

let warmTimer = 0;
/** Keep a blockhash ready on this connection while the page is open. */
export function keepWarm(conn: Connection) {
  const h = hashesFor(conn);
  h.refill().catch(() => {});
  window.clearInterval(warmTimer);
  warmTimer = window.setInterval(() => h.refill().catch(() => {}), 10_000);
}

function signed(ixs: TransactionInstruction[], signer: Keypair, blockhash: string) {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signer.publicKey;
  tx.recentBlockhash = blockhash;
  tx.sign(signer);
  return tx.serialize();
}

/** Resolves once the rollup has run the transaction; rejects with the program's reason. */
async function settle(conn: Connection, sig: string): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < 10_000) {
    const st = await conn.getSignatureStatuses([sig]).then((r) => r.value[0], () => null);
    if (st?.err) throw statusError(st.err);
    if (st?.confirmationStatus) return;
    await sleep(150);
  }
  throw new TxError("No answer from the rollup after 10 seconds");
}

/** Send and wait until the rollup confirms it (polling, so no websocket). The rollup checks
 *  it first, so a refusal (a seat already taken) comes back at once. */
export async function sendTx(conn: Connection, ixs: TransactionInstruction[], signer: Keypair): Promise<string> {
  const raw = signed(ixs, signer, await hashesFor(conn).take());
  let sig: string;
  try {
    sig = await conn.sendRawTransaction(raw, { skipPreflight: false, preflightCommitment: "confirmed" });
  } catch (e) {
    throw txError(e);
  }
  await settle(conn, sig);
  return sig;
}

/** Send a trade and return as soon as the rollup has it: one round trip, with the blockhash
 *  already here and no check first. `settled` says how it went. */
export async function sendFast(conn: Connection, ixs: TransactionInstruction[], signer: Keypair): Promise<{ sig: string; settled: Promise<void> }> {
  const raw = signed(ixs, signer, await hashesFor(conn).take());
  let sig: string;
  try {
    sig = await conn.sendRawTransaction(raw, { skipPreflight: true });
  } catch (e) {
    throw txError(e);
  }
  return { sig, settled: settle(conn, sig) };
}
