// Numbers and times in plain words.

/** Replay clock, mirror of WARP in data/scripts/tape.mjs: real launch time
 *  plays at 1x for 30 s, 5x until 2 min, then 20x until 15 min (87 s in all). */
export const BANDS = [
  { from: 0, to: 30_000, speed: 1, label: "real time" },
  { from: 30_000, to: 48_000, speed: 5, label: "5x speed" },
  { from: 48_000, to: 87_000, speed: 20, label: "20x speed" },
];
export const ROUND_MS = 87_000;

/** Game ms to ms after the real launch. */
export function realTime(gameMs: number) {
  if (gameMs <= 30_000) return gameMs;
  if (gameMs <= 48_000) return 30_000 + (gameMs - 30_000) * 5;
  return 120_000 + (gameMs - 48_000) * 20;
}

export const speedAt = (gameMs: number) => (gameMs < 30_000 ? 1 : gameMs < 48_000 ? 5 : 20);

export function clock(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function sol(lamports: bigint | number, digits = 3) {
  const v = Number(lamports) / 1e9;
  return v.toFixed(v !== 0 && Math.abs(v) < 0.01 ? 4 : digits);
}

export function pct(bps: number) {
  const v = bps / 100;
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(1)}%`;
}

export function times(m: number) {
  return m >= 10 ? `${m.toFixed(1)}x` : `${m.toFixed(2)}x`;
}

export function tokens(raw: bigint) {
  const v = Number(raw) / 1e6;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return v.toFixed(0);
}

export const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;

export function utc(unix: number) {
  const d = new Date(unix * 1000);
  return `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
}

export function text(el: Element | null, s: string) {
  if (el && el.textContent !== s) el.textContent = s;
}
