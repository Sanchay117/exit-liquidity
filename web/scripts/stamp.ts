// Timestamp the current list of outcome fingerprints on Solana devnet, so anyone
// can check that a launch's outcome was written down before the round that played it.
//
//   node scripts/stamp.ts
//
// Writes data/stamps/<time>.sha256 (the fingerprint lines exactly as hashed, one
// per line) and appends { file, sha256, lines, tx, stampedAt } to data/stamps.jsonl.
// The memo on devnet carries the sha256 of that file. Run it after every
// outcomes.mjs run that adds launches, before those launches go into a table.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { base, loadKey, send, sleep } from "./net.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MEMO = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

const lines = fs.readFileSync(path.join(ROOT, "data/outcomes.sha256"), "utf8").split("\n").map((l) => l.trim()).filter((l) => /^[0-9a-f]{64}$/.test(l));
const body = lines.join("\n") + "\n";
const sha = createHash("sha256").update(body).digest("hex");

const log = path.join(ROOT, "data/stamps.jsonl");
const prev = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
if (prev.some((s: { sha256: string }) => s.sha256 === sha)) {
  console.log("this list is already stamped:", sha);
  process.exit(0);
}

const admin = loadKey();
const memo = `Exit Liquidity outcome fingerprints: sha256 ${sha} over ${lines.length} lines`;
const sig = await send(base, [new TransactionInstruction({ programId: MEMO, keys: [{ pubkey: admin.publicKey, isSigner: true, isWritable: false }], data: Buffer.from(memo, "utf8") })], [admin]);
let blockTime: number | null = null;
for (let i = 0; i < 20 && !blockTime; i++) {
  blockTime = (await base.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }))?.blockTime ?? null;
  if (!blockTime) await sleep(1500);
}
if (!blockTime) throw new Error(`no block time for ${sig}`);
const stampedAt = new Date(blockTime * 1000).toISOString();
const file = `data/stamps/${stampedAt.slice(0, 19).replace(/:/g, "-")}Z.sha256`;
fs.mkdirSync(path.join(ROOT, "data/stamps"), { recursive: true });
fs.writeFileSync(path.join(ROOT, file), body);
fs.appendFileSync(log, JSON.stringify({ file, sha256: sha, lines: lines.length, tx: sig, stampedAt }) + "\n");
console.log(memo);
console.log("tx", sig, "at", stampedAt, "->", file);
