import { DEVNET } from "../chain/rpc.ts";
// Which tables the site offers, main table first, and where it talks to.
// Tables 1, 2 and 9 are closed; their rounds still show under Proof.
//   ?tables=9 in the address overrides the list (for testing).
const fromUrl = new URLSearchParams(location.search).get("tables");
const fromEnv = import.meta.env.VITE_TABLES as string | undefined;

export const TABLES: number[] = (fromUrl ?? fromEnv ?? "3,4")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isInteger(n) && n >= 0 && n < 256);

export const BASE_RPC = (import.meta.env.VITE_BASE_RPC as string | undefined) ?? "https://api.devnet.solana.com";
/** For reading past rounds: the same server first, then the other public ones. */
export const DEVNET_RPCS = [...new Set([BASE_RPC, ...DEVNET])];
export const REPO_URL = (import.meta.env.VITE_REPO_URL as string | undefined) ?? "https://github.com/Sanchay117/exit-liquidity";

export const explorerTx = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
export const explorerAddress = (a: string) => `https://explorer.solana.com/address/${a}?cluster=devnet`;
export const mainnetToken = (mint: string) => `https://solscan.io/token/${mint}`;
export const pumpCoin = (mint: string) => `https://pump.fun/coin/${mint}`;
