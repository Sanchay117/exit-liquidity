// JSON-RPC over public servers, no keys. They refuse bursts but serve a steady
// stream, so requests are spaced out per server, and a server that refuses one
// gets a rest while the next server takes over. Used by the site, the scripts in
// web/scripts and the data pipeline in data/scripts.
export type Rpc = ((method: string, params: unknown[]) => Promise<any>) & { calls: number };

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const MAINNET = env.MAINNET_RPC ? [env.MAINNET_RPC] : ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"];
/** Solana's public devnet server, then MagicBlock's, which serves the same history. */
export const DEVNET = env.BASE_RPC ? [env.BASE_RPC] : ["https://api.devnet.solana.com", "https://rpc.magicblock.app/devnet"];

interface Server { url: string; gap: number; next: number }

export function rpcClient(urls: string[], { gapMs = 200, tries = 14 } = {}): Rpc {
  const servers: Server[] = urls.map((url) => ({ url, gap: gapMs, next: 0 }));

  /** Wait for the first server with a free slot (not `avoid`, if there is another). */
  async function turn(avoid?: Server) {
    const s = servers.filter((x) => x !== avoid || servers.length === 1).sort((a, b) => a.next - b.next)[0];
    const now = Date.now();
    const at = Math.max(now, s.next);
    s.next = at + s.gap;
    if (at > now) await sleep(at - now);
    return s;
  }

  const rpc = (async (method, params) => {
    let problem = "", avoid: Server | undefined, misses = 0;
    for (let i = 0; i < tries; i++) {
      const s = await turn(avoid);
      avoid = s;
      rpc.calls++;
      let status = 0;
      let answer: { result?: any; error?: { code?: number } } | null = null;
      try {
        const r = await fetch(s.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(20_000),
        });
        status = r.status;
        answer = await r.json().catch(() => null);
      } catch (e) {
        problem = String(e);
      }
      if (answer && "result" in answer) {
        s.gap = Math.max(gapMs, s.gap * 0.97);
        // One server may not have a transaction that the other does.
        if (answer.result === null && method === "getTransaction" && ++misses < servers.length) continue;
        return answer.result;
      }
      if (answer?.error) problem = JSON.stringify(answer.error).slice(0, 200);
      else if (status) problem = `HTTP ${status}`;
      if (answer?.error?.code === -32602) break; // a wrong request stays wrong
      s.gap = Math.min(s.gap * 1.5, 3000);
      s.next = Math.max(s.next, Date.now() + 2000);
    }
    throw new Error(`${method}: ${problem}`);
  }) as Rpc;
  rpc.calls = 0;
  return rpc;
}
