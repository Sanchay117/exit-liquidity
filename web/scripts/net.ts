// Connections and send helpers for the scripts: Solana devnet (base layer) and
// MagicBlock's Private Ephemeral Rollup on devnet (a TEE; reads need a token).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import nacl from "tweetnacl";
import { getAuthToken } from "@magicblock-labs/ephemeral-rollups-sdk";
import { TEE_RPC } from "../src/chain/exit.ts";

export const BASE_RPC = process.env.BASE_RPC ?? "https://api.devnet.solana.com";
export const base = new Connection(BASE_RPC, "confirmed");

export const loadKey = (p = `${homedir()}/.config/solana/id.json`) =>
  Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));

/** A connection to the TEE rollup that reads as `who`. */
export async function teeAs(who: Keypair) {
  const { token } = await getAuthToken(TEE_RPC, who.publicKey, async (msg: Uint8Array) => nacl.sign.detached(msg, who.secretKey));
  const url = `${TEE_RPC}?token=${token}`;
  return new Connection(url, { commitment: "confirmed", wsEndpoint: url.replace("https", "wss") });
}

/** Plain connection to the TEE rollup, with no token. */
export const teeAnon = () => new Connection(TEE_RPC, "confirmed");

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Send on a connection and wait for confirmation; on failure print the logs. */
export async function send(conn: Connection, ixs: TransactionInstruction[], signers: Keypair[], opts: { skipPreflight?: boolean; quiet?: boolean } = {}) {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signers[0].publicKey;
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: opts.skipPreflight ?? false });
  const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) {
    const info = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }).catch(() => null);
    const logs = info?.meta?.logMessages?.slice(-12).join("\n  ") ?? "(no logs)";
    throw new Error(`tx ${sig} failed: ${JSON.stringify(res.value.err)}\n  ${logs}`);
  }
  if (!opts.quiet) console.log("  ok", sig);
  return sig;
}

/** Logs of a confirmed transaction, for checking what a program printed. */
export async function logsOf(conn: Connection, sig: string): Promise<string[]> {
  // Raw request: commits land as version-1 transactions, which web3.js cannot decode.
  const res = await (conn as any)._rpcRequest("getTransaction", [sig, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 1 }]);
  return res.result?.meta?.logMessages ?? [];
}

export async function waitFor<T>(what: string, f: () => Promise<T | null | undefined | false>, timeoutMs = 60_000, everyMs = 1000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await f().catch(() => null);
    if (v) return v as T;
    if (Date.now() - t0 > timeoutMs) throw new Error("timed out waiting for " + what);
    await sleep(everyMs);
  }
}

export const short = (k: PublicKey | string) => {
  const s = k.toString();
  return s.slice(0, 4) + ".." + s.slice(-4);
};
