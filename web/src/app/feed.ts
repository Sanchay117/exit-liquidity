// Polls one table on the rollup and keeps the current round's price path.
// The table only holds its last 48 fills, so the path is stitched from every
// fill seen plus a sample of the price at each poll.
import type { Connection, PublicKey } from "@solana/web3.js";
import * as X from "../chain/exit.ts";

export const LIVE = 3;
export const REVEAL = 4;

export interface Point { t: number; m: number }
export interface Mark { t: number; m: number; seq: bigint; flags: number; who: number; sol: bigint; tokens: bigint }

export interface RoundView {
  id: number;
  table: X.Table;
  round: bigint;
  /** Price path as a multiple of the round's starting price. */
  points: Point[];
  /** Every fill seen this round, oldest first. */
  marks: Mark[];
  /** Game ms at which this browser started watching (0 if from the start). */
  joinedAt: number;
  /** When this browser last read the table (Date.now()). */
  at: number;
}

export const multiple = (x: bigint, y: bigint, x0: bigint, y0: bigint) =>
  x0 > 0n && y0 > 0n && y > 0n ? (Number(x) / Number(y)) / (Number(x0) / Number(y0)) : 1;

export class TableFeed {
  view: RoundView | null = null;
  private timer = 0;
  private busy = false;
  private seen = new Set<bigint>();
  readonly key: PublicKey;
  onChange: (v: RoundView) => void = () => {};
  onError: (e: unknown) => void = () => {};

  constructor(readonly id: number, private conn: Connection, private everyMs = 300) {
    this.key = X.tablePda(id);
  }

  setConnection(conn: Connection) {
    this.conn = conn;
  }

  start() {
    this.stop();
    const loop = async () => {
      await this.poll();
      this.timer = window.setTimeout(loop, this.view?.table.status === LIVE ? this.everyMs : this.everyMs * 2);
    };
    void loop();
  }

  stop() {
    window.clearTimeout(this.timer);
  }

  async poll() {
    if (this.busy) return;
    this.busy = true;
    try {
      const acc = await this.conn.getAccountInfo(this.key, "processed");
      if (acc) this.ingest(X.decodeTable(acc.data));
    } catch (e) {
      this.onError(e);
    } finally {
      this.busy = false;
    }
  }

  private ingest(t: X.Table) {
    const prev = this.view;
    const fresh = !prev || prev.round !== t.round || (prev.table.status !== LIVE && t.status === LIVE && prev.table.roundSeq0 !== t.roundSeq0);
    let v: RoundView;
    if (fresh) {
      this.seen.clear();
      v = { id: this.id, table: t, round: t.round, points: [], marks: [], joinedAt: t.status === LIVE ? t.elapsedMs : 0, at: Date.now() };
    } else {
      v = prev!;
      v.table = t;
      v.at = Date.now();
    }
    const playing = t.status === LIVE || t.status === REVEAL;
    if (playing) {
      // Watching from mid-round: start the path at the price seen now. Arriving
      // after the bell, only the fills still on the table can draw it.
      if (v.points.length === 0 && t.status === LIVE) v.points.push({ t: v.joinedAt, m: multiple(t.x, t.y, t.x0, t.y0) });
      for (const f of t.fills) {
        if (f.seq < t.roundSeq0 || this.seen.has(f.seq)) continue;
        this.seen.add(f.seq);
        const m = multiple(f.xAfter, f.yAfter, t.x0, t.y0);
        v.marks.push({ t: f.tMs, m, seq: f.seq, flags: f.flags, who: f.who, sol: f.sol, tokens: f.tokens });
        v.points.push({ t: f.tMs, m });
      }
      v.points.push({ t: t.elapsedMs, m: multiple(t.x, t.y, t.x0, t.y0) });
      v.points.sort((a, b) => a.t - b.t);
      v.marks.sort((a, b) => (a.seq < b.seq ? -1 : 1));
      if (fresh && t.status === REVEAL) v.joinedAt = v.points[0]?.t ?? t.elapsedMs;
      if (v.points.length > 4000) v.points = thin(v.points);
    }
    this.view = v;
    this.onChange(v);
  }
}

/** Keep the shape of a long path while halving its points. */
function thin(p: Point[]): Point[] {
  const out: Point[] = [p[0]];
  for (let i = 1; i < p.length - 1; i += 2) {
    const a = p[i], b = p[i + 1];
    out.push(Math.abs(a.m - 1) > Math.abs(b.m - 1) ? a : b);
  }
  out.push(p[p.length - 1]);
  return out;
}
