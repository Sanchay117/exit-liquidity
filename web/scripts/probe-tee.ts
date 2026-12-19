// Spike 0: what devnet-tee offers. Measures the rollup's slot rate and checks
// that the programs and accounts the game relies on exist there.
import * as X from "../src/chain/exit.ts";
import { base, loadKey, sleep, teeAs } from "./net.ts";

const admin = loadKey();
const tee = await teeAs(admin);
console.log("validator identity", (await (tee as any)._rpcRequest("getIdentity", [])).result?.identity);

const s0 = await tee.getSlot();
const t0 = Date.now();
await sleep(10_000);
const s1 = await tee.getSlot();
const ms = (Date.now() - t0) / (s1 - s0);
console.log(`slots: ${s1 - s0} in ${((Date.now() - t0) / 1000).toFixed(1)} s, ${ms.toFixed(1)} ms per slot`);
const bt = await tee.getBlockTime(s1).catch((e) => "err " + e);
console.log("block time of latest slot", bt, "now", Math.floor(Date.now() / 1000));

const check = async (label: string, k: import("@solana/web3.js").PublicKey) => {
  const a = await tee.getAccountInfo(k).catch((e) => ({ err: String(e).slice(0, 120) }) as any);
  console.log(label.padEnd(22), k.toBase58(), a ? (a.err ?? `owner ${a.owner.toBase58()} exec ${a.executable} ${a.data.length} bytes`) : "(missing)");
};
await check("hydra (ephemeral)", X.HYDRA_EPHEMERAL_ID);
await check("vrf program", X.VRF_PROGRAM_ID);
await check("ephemeral vrf queue", X.EPHEMERAL_QUEUE);
await check("permission program", X.PERMISSION_PROGRAM_ID);
await check("magic fee vault", X.magicFeeVault());
await check("our program", X.PROGRAM_ID);
const fv = await base.getAccountInfo(X.magicFeeVault());
console.log("fee vault on Solana:", fv ? `owner ${fv.owner.toBase58()} lamports ${fv.lamports}` : "(missing)");
