// The round's price chart, drawn as SVG at the size it is shown.
// Ink line for the price, the focal colour only for the dev's trades.
import * as X from "../chain/exit.ts";
import type { Mark, Point } from "./feed.ts";
import { BANDS, ROUND_MS, times } from "./format.ts";

export interface ChartInput {
  points: Point[];
  marks: Mark[];
  endMs: number;
  nowMs: number;
  live: boolean;
  /** Sequence numbers of this browser's own trades. */
  mine?: Set<bigint>;
  empty?: string;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export function drawChart(svg: SVGSVGElement, c: ChartInput) {
  const box = svg.getBoundingClientRect();
  const W = Math.max(280, Math.round(box.width));
  const H = Math.max(180, Math.round(box.height));
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const narrow = W < 520;
  const padL = 8, padR = narrow ? 50 : 62, padT = 18, padB = 30;
  const end = c.endMs > 0 ? c.endMs : ROUND_MS;
  const x = (t: number) => padL + (Math.min(Math.max(t, 0), end) / end) * (W - padL - padR);

  let lo = 0.85, hi = 1.3;
  for (const p of c.points) {
    if (p.m < lo) lo = p.m;
    if (p.m > hi) hi = p.m;
  }
  lo = Math.max(0, lo - (hi - lo) * 0.06);
  hi = hi + (hi - lo) * 0.1;
  const y = (m: number) => padT + ((hi - m) / (hi - lo)) * (H - padT - padB);
  const bottom = H - padB;

  const out: string[] = [];
  out.push(`<defs><linearGradient id="fade-${svg.id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="currentColor" stop-opacity=".13"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs>`);

  // Replay speed bands along the time axis.
  BANDS.forEach((b, i) => {
    if (b.from >= end) return;
    const x0 = x(b.from), x1 = x(Math.min(b.to, end));
    out.push(`<rect class="band band-${i}" x="${x0.toFixed(1)}" y="${padT - 6}" width="${(x1 - x0).toFixed(1)}" height="${(bottom - padT + 6).toFixed(1)}"/>`);
    if (x1 - x0 > 34) out.push(`<text class="band-label" x="${(x0 + 6).toFixed(1)}" y="${H - 10}">${b.label}</text>`);
  });

  // The starting price.
  const y1 = y(1);
  out.push(`<line class="start" x1="${padL}" x2="${W - padR}" y1="${y1.toFixed(1)}" y2="${y1.toFixed(1)}"/>`);
  out.push(`<text class="axis" x="${W - padR + 8}" y="${(y1 + 4).toFixed(1)}">1x</text>`);

  if (c.points.length === 0) {
    if (c.empty) out.push(`<text class="empty" x="${(W / 2).toFixed(0)}" y="${((padT + bottom) / 2).toFixed(0)}" text-anchor="middle">${esc(c.empty)}</text>`);
    svg.innerHTML = out.join("");
    return;
  }

  // Price path and its fill.
  const pts = c.points.map((p) => `${x(p.t).toFixed(1)},${y(p.m).toFixed(1)}`);
  const first = c.points[0], last = c.points[c.points.length - 1];
  out.push(`<path class="area" fill="url(#fade-${svg.id})" d="M${x(first.t).toFixed(1)},${bottom} L${pts.join(" L")} L${x(last.t).toFixed(1)},${bottom} Z"/>`);
  out.push(`<polyline class="price" points="${pts.join(" ")}"/>`);

  // Trades worth marking: the dev's, and the players'.
  let devLabelled = false;
  const labels: string[] = [];
  for (const k of c.marks) {
    const mx = x(k.t), my = y(k.m);
    const buy = (k.flags & X.F_BUY) !== 0;
    if (k.flags & X.F_DEV) {
      out.push(buy
        ? `<circle class="dev dev-buy" cx="${mx.toFixed(1)}" cy="${my.toFixed(1)}" r="4"/>`
        : `<circle class="dev dev-sell" cx="${mx.toFixed(1)}" cy="${my.toFixed(1)}" r="5"/>`);
      if (!buy && !devLabelled) {
        devLabelled = true;
        const up = my - padT > 40;
        const ly = up ? my - 26 : my + 30;
        labels.push(`<line class="dev-leader" x1="${mx.toFixed(1)}" y1="${(my + (up ? -6 : 6)).toFixed(1)}" x2="${mx.toFixed(1)}" y2="${(ly + (up ? 4 : -12)).toFixed(1)}"/>`);
        labels.push(`<text class="dev-label" x="${Math.min(mx, W - padR - 60).toFixed(1)}" y="${ly.toFixed(1)}">Dev sold</text>`);
      }
    } else if (k.flags & X.F_PLAYER) {
      const isMine = c.mine?.has(k.seq);
      if (isMine) {
        const s = 6.5;
        const d = buy
          ? `M${mx},${my - s} L${mx + s},${my + s * 0.7} L${mx - s},${my + s * 0.7} Z`
          : `M${mx},${my + s} L${mx + s},${my - s * 0.7} L${mx - s},${my - s * 0.7} Z`;
        out.push(`<path class="me" d="${d}"/>`);
        labels.push(`<text class="me-label" x="${(mx + 9).toFixed(1)}" y="${(my + (buy ? 14 : -8)).toFixed(1)}">you</text>`);
      } else {
        out.push(`<circle class="player" cx="${mx.toFixed(1)}" cy="${my.toFixed(1)}" r="3.4"/>`);
      }
    }
  }
  out.push(...labels);

  // Playhead and the current price, labelled at the line's end.
  const lx = x(last.t), ly = y(last.m);
  if (c.live) out.push(`<line class="playhead" x1="${x(c.nowMs).toFixed(1)}" x2="${x(c.nowMs).toFixed(1)}" y1="${padT - 6}" y2="${bottom}"/>`);
  out.push(`<circle class="now" cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="4.5"/>`);
  out.push(`<text class="now-label" x="${Math.min(lx + 9, W - padR + 8).toFixed(1)}" y="${(ly + 5).toFixed(1)}">${times(last.m)}</text>`);
  svg.innerHTML = out.join("");
  svg.setAttribute("aria-label", `Price ${times(last.m)} its starting price`);
}
