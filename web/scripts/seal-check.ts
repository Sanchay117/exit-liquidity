// Can anyone read ahead? Tries every way an outsider has of getting the sealed
// tape out of MagicBlock's Private Ephemeral Rollup: with no login, and logged in
// as a wallet made on the spot. Needs no keys.
//
//   node scripts/seal-check.ts <table id> [signature ...] [--house]
//
// Extra signatures are fetched too.
// --house also logs in as the wallet that set the table up and uploaded the tape
// (ours only: it needs that wallet's key). For a minute or two after the upload,
// until the rollup drops its history, that wallet can list its own upload
// transactions, so run this right after sealing: everybody then tries to open each
// of them by signature, and through the block it landed in.
import { Keypair, Transaction, type Connection, type PublicKey } from "@solana/web3.js";
import * as X from "../src/chain/exit.ts";
import { loadKey, sleep, teeAnon, teeAs } from "./net.ts";

const house = process.argv.includes("--house");
const args = process.argv.slice(2).filter((a) => a !== "--house");
const id = Number(args[0] ?? 9);
const extra = args.slice(1);
const table = X.tablePda(id);
const vault = X.vaultPda(table);
const WRITE = Buffer.from([...X.writeVaultIx(table, table, 0, new Uint8Array()).data.subarray(0, 8)]);

let leaks = 0;
const say = (route: string, leaked: boolean, detail: string) => {
  if (leaked) leaks++;
  console.log(`${leaked ? "LEAK " : "sealed"}  ${route.padEnd(58)} ${detail}`);
};
const rpc = async (c: Connection, method: string, params: unknown[]): Promise<{ result?: any; error?: string }> => {
  try {
    const r = await (c as any)._rpcRequest(method, params);
    return r.error ? { error: String(r.error.message).slice(0, 80) } : { result: r.result };
  } catch (e) {
    const m = String((e as Error).message ?? e);
    if (/403|Access denied/i.test(m)) return { error: "refused: access denied" };
    throw e;
  }
};

/** Run `job` over `items`, a few at a time. */
const each = async <T>(items: T[], job: (x: T) => Promise<void>) => {
  const left = [...items];
  await Promise.all(Array.from({ length: 6 }, async () => { for (let x = left.shift(); x !== undefined; x = left.shift()) await job(x); }));
};

const me = Keypair.generate();
const who: [string, Connection][] = [["no login", teeAnon()], ["fresh wallet", await teeAs(me)]];
if (house) who.push(["house wallet", await teeAs(loadKey())]);
console.log("table", id, table.toBase58());
console.log("sealed tape", vault.toBase58());

// The upload transactions, as our own wallet lists them.
const uploads: { signature: string; slot: number }[] = [];
if (house) {
  const s = await rpc(who[2][1], "getSignaturesForAddress", [vault.toBase58(), { limit: 1000 }]);
  uploads.push(...(s.result ?? []));
  console.log(uploads.length, "upload transactions listed for our own wallet; trying to open each one");
}

for (const [name, c] of who) {
  const one = await rpc(c, "getAccountInfo", [vault.toBase58(), { encoding: "base64" }]);
  say(`${name}: getAccountInfo`, !!one.result?.value, one.error ?? (one.result?.value ? "bytes returned" : "nothing returned"));

  const many = await rpc(c, "getMultipleAccounts", [[table.toBase58(), vault.toBase58()], { encoding: "base64" }]);
  say(`${name}: getMultipleAccounts`, !!many.result?.value?.[1], many.error ?? (many.result?.value?.[1] ? "bytes returned" : "nothing returned"));

  const all = await rpc(c, "getProgramAccounts", [X.PROGRAM_ID.toBase58(), { encoding: "base64", dataSlice: { offset: 0, length: 8 } }]);
  const listed = (all.result ?? []).map((a: any) => a.pubkey);
  say(`${name}: getProgramAccounts`, listed.includes(vault.toBase58()), all.error ?? `${listed.length} accounts listed, tape ${listed.includes(vault.toBase58()) ? "included" : "not among them"}`);

  // Ask the rollup to simulate a transaction that touches the tape and hand back its bytes.
  const tx = new Transaction().add(X.crankIx(table));
  tx.feePayer = me.publicKey;
  tx.recentBlockhash = (await c.getLatestBlockhash().catch(() => ({ blockhash: "11111111111111111111111111111111" }))).blockhash;
  tx.sign(me);
  const sim = await rpc(c, "simulateTransaction", [tx.serialize().toString("base64"), { encoding: "base64", accounts: { encoding: "base64", addresses: [vault.toBase58()] } }]);
  const simData = sim.result?.value?.accounts?.[0]?.data?.[0];
  say(`${name}: simulateTransaction returning the account`, !!simData, sim.error ?? (simData ? `${Buffer.from(simData, "base64").length} bytes returned` : "nothing returned"));

  // Upload transactions: do they show up, and does their data?
  const seen = new Set<string>([...extra, ...uploads.map((u) => u.signature)]);
  for (const [label, addr] of [["tape", vault], ["table", table], ["program", X.PROGRAM_ID]] as [string, PublicKey][]) {
    const s = await rpc(c, "getSignaturesForAddress", [addr.toBase58(), { limit: 1000 }]);
    const list = (s.result ?? []) as { signature: string }[];
    list.slice(0, 40).forEach((x) => seen.add(x.signature));
    list.slice(-40).forEach((x) => seen.add(x.signature));
    // A list of signatures gives nothing away; what counts is whether any of them opens (below).
    const ours = label === "tape" && name === "house wallet";
    say(`${name}: history of the ${label}`, label === "tape" && !ours && list.length > 0, s.error ?? `${list.length} signatures${ours && list.length ? " (our own uploads)" : ""}`);
  }
  let readable = 0, withTape = 0, hidden = 0;
  await each([...seen], async (sig) => {
    const t = await rpc(c, "getTransaction", [sig, { encoding: "base64", maxSupportedTransactionVersion: 1 }]);
    const raw = t.result?.transaction?.[0];
    if (!raw) return void hidden++;
    readable++;
    if (Buffer.from(raw, "base64").includes(WRITE)) withTape++;
  });
  say(`${name}: getTransaction on ${seen.size} known signatures`, withTape > 0, `${hidden} hidden, ${readable} readable, ${withTape} carrying tape bytes`);

  // Whole blocks: the ones those uploads landed in, or the latest if the uploads are gone.
  {
    const slots = uploads.length ? [...new Set(uploads.map((u) => u.slot))] : [Number((await rpc(c, "getSlot", [])).result ?? 0)];
    let got = 0, txs = 0, inBlocks = 0, why = "";
    await each(slots, async (slot) => {
      const b = await rpc(c, "getBlock", [slot, { encoding: "base64", transactionDetails: "full", maxSupportedTransactionVersion: 1, rewards: false }]);
      if (b.error) why ||= b.error;
      if (!b.result) return;
      got++;
      for (const t of b.result.transactions ?? []) {
        txs++;
        if (Buffer.from(t.transaction?.[0] ?? "", "base64").includes(WRITE)) inBlocks++;
      }
    });
    say(`${name}: getBlock on ${uploads.length ? `the ${slots.length} blocks with uploads` : "the latest block"}`, inBlocks > 0, got ? `${got} returned, holding ${txs} transactions, ${inBlocks} carrying tape bytes` : why || "nothing returned");
  }
}

// Live feeds: would a subscription hand over the account as it changes?
const token = (who[1][1] as any)._rpcWsEndpoint as string;
const ws = new WebSocket(token);
let pushes = 0, refused = "";
ws.addEventListener("open", () => {
  ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "accountSubscribe", params: [vault.toBase58(), { encoding: "base64", commitment: "processed" }] }));
  ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "programSubscribe", params: [X.PROGRAM_ID.toBase58(), { encoding: "base64", commitment: "processed" }] }));
});
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(String(ev.data));
  if (m.error) refused += ` [${m.id}] ${m.error.message}`;
  const v = m.params?.result?.value;
  if (m.method === "accountNotification" && v?.data) pushes++;
  if (m.method === "programNotification" && v?.pubkey === vault.toBase58()) pushes++;
});
await sleep(8000);
ws.close();
say("fresh wallet: live feed for 8 seconds", pushes > 0, pushes ? `${pushes} updates with tape bytes` : `no tape updates${refused ? "," + refused : ""}`);

console.log(leaks ? `\n${leaks} route(s) leak the tape` : "\nNo route we tried returned a byte of the tape.");
process.exit(leaks ? 1 : 0);
