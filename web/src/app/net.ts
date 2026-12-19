// Talking to Solana devnet and MagicBlock's Private Ephemeral Rollup from the
// browser. Public accounts (the tables) read with no login; a player's own seat
// is private, so a player logs in with the wallet this browser made for them.
import { Connection, Keypair, Transaction, type TransactionInstruction } from "@solana/web3.js";
import nacl from "tweetnacl";
import bs58 from "bs58";
import { TEE_RPC } from "../chain/exit.ts";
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

function reasonFrom(logs: string[], fallback: string) {
  for (const l of logs) {
    const m = l.match(/Error Message: (.+?)\.?$/);
    if (m) return m[1];
  }
  return fallback;
}

/** Send and wait until the rollup confirms it (polling, so no websocket). */
export async function sendTx(conn: Connection, ixs: TransactionInstruction[], signer: Keypair): Promise<string> {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signer.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  tx.sign(signer);
  let sig: string;
  try {
    sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, preflightCommitment: "confirmed" });
  } catch (e) {
    const logs: string[] = (e as { logs?: string[] }).logs ?? [];
    throw new TxError(reasonFrom(logs, String((e as Error).message ?? e).slice(0, 140)), logs);
  }
  for (let i = 0; i < 80; i++) {
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new TxError("The transaction failed on the rollup");
    if (st && st.confirmationStatus) return sig;
    await sleep(100);
  }
  throw new TxError("No confirmation from the rollup after 8 seconds");
}
