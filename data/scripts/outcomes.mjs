// Measure what really happened in each recorded launch, before any game runs.
//
// The rule (the same one the game uses for players):
// - Window: the launch's first WINDOW_S seconds, or until it graduated, if sooner.
// - A buyer's cost is the SOL that went into the curve plus every fee they paid.
// - Sells pay the SOL that came out of the curve minus every fee.
// - Tokens still held at the end of the window are valued at what selling them
//   then would have paid, after fees.
// - The dev is the wallet that created the coin (and its fee wallet, if different).
//
// Reads data/cache/*.json, writes data/private/outcomes.json (private: it names
// the launches) and data/outcomes.sha256 (public: one hash per launch, so anyone
// can check later that an outcome was written down before it was played).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CACHE_DIR, DATA_DIR, readJson, writeJson } from "./lib.mjs";

const WINDOW_S = Number(process.env.WINDOW_S || 900);
const B = (x) => BigInt(x ?? 0);

function sellQuote(x, y, tokens) {
  if (tokens <= 0n) return 0n;
  const newY = y + tokens;
  const newX = (x * y + newY - 1n) / newY;
  return x - newX;
}

function paidFees(t) {
  return B(t.fee) + B(t.creatorFee);
}

export function measure(launch) {
  const c = launch.create;
  const t0 = c.ts;
  const devs = new Set([c.user, c.creator]);
  const gradTs = launch.completeAt?.ts ?? null;
  const end = gradTs !== null && gradTs - t0 <= WINDOW_S ? gradTs - t0 : WINDOW_S;
  const trades = launch.trades.filter((t) => t.ts - t0 <= end);
  if (!trades.length) return null;

  const feeBps = B(trades[0].feeBps) + B(trades[0].creatorFeeBps);
  const x0 = B(c.vSol);
  const y0 = B(c.vTok);
  const last = trades.at(-1);
  const xEnd = B(last.vSol);
  const yEnd = B(last.vTok);
  const price = (t) => Number(B(t.vSol)) / Number(B(t.vTok));
  const p0 = Number(x0) / Number(y0);

  let peak = p0;
  let peakAtS = 0;
  const wallets = new Map();
  let volume = 0n;
  let buys = 0;
  let sells = 0;
  for (const t of trades) {
    const p = price(t);
    if (p > peak) {
      peak = p;
      peakAtS = t.ts - t0;
    }
    volume += B(t.sol);
    const w = wallets.get(t.user) || { spent: 0n, got: 0n, bought: 0n, sold: 0n, buys: 0, sells: 0, firstBuyS: null, firstSellS: null };
    if (t.isBuy) {
      buys++;
      w.buys++;
      w.spent += B(t.sol) + paidFees(t);
      w.bought += B(t.tokens);
      if (w.firstBuyS === null) w.firstBuyS = t.ts - t0;
    } else {
      sells++;
      w.sells++;
      w.got += B(t.sol) - paidFees(t);
      w.sold += B(t.tokens);
      if (w.firstSellS === null) w.firstSellS = t.ts - t0;
    }
    wallets.set(t.user, w);
  }

  const result = (w) => {
    const held = w.bought - w.sold;
    const gross = sellQuote(xEnd, yEnd, held > 0n ? held : 0n);
    const endValue = gross - (gross * feeBps) / 10000n;
    return { held, endValue, net: w.got + endValue - w.spent };
  };

  const buyers = [];
  let fedByTransfer = 0;
  for (const [addr, w] of wallets) {
    if (devs.has(addr) || w.buys === 0) continue;
    if (w.sold > w.bought) {
      fedByTransfer++; // sold tokens it did not buy here; its cost is unknown
      continue;
    }
    const r = result(w);
    buyers.push({ returnBps: Number((r.net * 10000n) / w.spent), netLamports: r.net.toString(), firstBuyS: w.firstBuyS });
  }
  buyers.sort((a, b) => a.returnBps - b.returnBps);

  let dev = null;
  for (const addr of devs) {
    const w = wallets.get(addr);
    if (!w) continue;
    const r = result(w);
    dev = {
      wallet: addr,
      boughtSol: Number(w.spent) / 1e9,
      buys: w.buys,
      sells: w.sells,
      firstSellAtS: w.firstSellS,
      soldPct: w.bought > 0n ? Number((w.sold * 1000n) / w.bought) / 10 : null,
      netSol: Number(r.net) / 1e9,
    };
    break;
  }

  const inProfit = buyers.filter((b) => b.returnBps > 0).length;
  return {
    curve: launch.curve,
    mint: c.mint,
    name: c.name,
    symbol: c.symbol,
    createdAt: new Date(t0 * 1000).toISOString(),
    createSig: c.sig,
    rule: `first ${WINDOW_S} s or until graduation; cost = SOL in + fees; sells = SOL out - fees; held tokens valued at a sell at the end of the window, after fees; dev = creator wallets`,
    windowEndS: end,
    graduated: gradTs !== null && gradTs - t0 <= WINDOW_S,
    trades: trades.length,
    buys,
    sells,
    volumeSol: Number(volume) / 1e9,
    peakMultiple: +(peak / p0).toFixed(2),
    peakAtS,
    endMultiple: +(Number(xEnd) / Number(yEnd) / p0).toFixed(2),
    dev,
    realBuyers: buyers.length,
    inProfit,
    fedByTransfer,
    buyerReturnsBps: buyers.map((b) => b.returnBps),
  };
}

/** sha256 of one launch's outcome record. The record carries a random salt that
 *  stays private until the launch is played, so the public list of hashes says
 *  nothing about which launches are in the game. */
export function outcomeHash(r) {
  return crypto.createHash("sha256").update(JSON.stringify(r)).digest("hex");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const saltsPath = path.join(DATA_DIR, "private", "salts.json");
  const salts = readJson(saltsPath, {});
  const rows = [];
  for (const f of fs.readdirSync(CACHE_DIR).filter((f) => f.endsWith(".json"))) {
    const launch = readJson(path.join(CACHE_DIR, f), null);
    if (!launch?.trades?.length || !launch.create) continue;
    // Mayhem Mode launches have an automated trader whose reserve changes do not
    // match the logged amounts, so they cannot be replayed on the standard curve.
    if (launch.create.mayhem) continue;
    const m = measure(launch);
    if (!m) continue;
    salts[m.curve] ??= crypto.randomBytes(16).toString("hex");
    rows.push({ ...m, salt: salts[m.curve] });
  }
  rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  writeJson(saltsPath, salts);
  const measuredAt = new Date().toISOString();
  writeJson(path.join(DATA_DIR, "private", "outcomes.json"), { measuredAt, windowS: WINDOW_S, launches: rows });
  const hashes = rows.map(outcomeHash).sort();
  // No creation dates here: nothing public may help find a launch before it is played.
  const head = [
    `# Exit Liquidity: one fingerprint per measured pump.fun launch.`,
    `# ${rows.length} launches, measured ${measuredAt}.`,
    `# Each line is sha256 of one launch's outcome record (JSON, with a private salt). After a launch is played,`,
    `# its record is published in data/revealed/ and anyone can hash it and find the line here.`,
    `# Snapshots of this list are timestamped on Solana devnet: see data/stamps.jsonl.`,
  ];
  fs.writeFileSync(path.join(DATA_DIR, "outcomes.sha256"), [...head, ...hashes].join("\n") + "\n");
  for (const r of rows) {
    const dev = r.dev ? `dev first sold at ${r.dev.firstSellAtS ?? "-"} s, ${r.dev.soldPct ?? "-"}% of bag, net ${r.dev.netSol.toFixed(2)} SOL` : "dev never traded";
    console.log(`${r.createdAt.slice(11, 19)} ${r.symbol.padEnd(10).slice(0, 10)} trades ${String(r.trades).padStart(4)} peak ${String(r.peakMultiple).padStart(6)}x at ${String(r.peakAtS).padStart(3)} s, end ${String(r.endMultiple).padStart(5)}x${r.graduated ? " GRADUATED" : ""} | ${r.inProfit} of ${r.realBuyers} buyers in profit | ${dev}`);
  }
  console.log(rows.length, "launches measured");
}
