import * as X from "../src/chain/exit.ts";
import { base, loadKey, logsOf, teeAs } from "./net.ts";
const tee = await teeAs(loadKey());
const id = Number(process.argv[2] ?? 9);
const table = X.tablePda(id);
const t = X.decodeTable((await tee.getAccountInfo(table))!.data);
const b = X.decodeTable((await base.getAccountInfo(table))!.data);
const how = (f: number) => [f & X.R_VRF && "VRF", f & X.R_FALLBACK && "fallback", f & X.R_GRADUATED && "graduated"].filter(Boolean).join("+") || "none";
console.log("rollup: round", t.round, X.STATUS[t.status], "draw by", how(t.revealFlags), "vrf nonce", t.vrfNonce, "played", t.played);
console.log("solana: round", b.round, "winner", b.winner, "draw by", how(b.revealFlags), "hash", b.revealHash.slice(0, 16));
const sigs = await base.getSignaturesForAddress(table, { limit: 4 });
for (const s of sigs) {
  console.log(new Date((s.blockTime ?? 0) * 1000).toISOString(), s.signature, s.err ? "ERR" : "ok");
  console.log((await logsOf(base, s.signature)).filter((l) => /Instruction|log:|paid|Error|fail/i.test(l)).slice(0, 6).join("\n"));
}
