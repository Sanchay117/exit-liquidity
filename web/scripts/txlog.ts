import { base, logsOf } from "./net.ts";
for (const sig of process.argv.slice(2)) {
  console.log(sig);
  console.log((await logsOf(base, sig)).filter((l) => /Instruction:|log:|invoke \[1\]/.test(l)).map((l) => "  " + l).join("\n"));
}
