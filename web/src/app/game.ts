// The game in the browser: watch a table, take a seat, trade, hear the bell,
// see the coin unmasked and the prize paid on Solana.
import type { Connection, TransactionInstruction } from "@solana/web3.js";
import * as X from "../chain/exit.ts";
import { TableFeed, LIVE, REVEAL, type Mark, type RoundView } from "./feed.ts";
import { drawChart } from "./chart.ts";
import { anon, base, browserWallet, keepWarm, login, sendFast, sendTx, sleep, teeWith } from "./net.ts";
import { CommitReader, applyCommit, recordFrom, type RoundRecord as ChainRecord } from "../chain/commits.ts";
import { rpcClient } from "../chain/rpc.ts";
import { DEVNET_RPCS, TABLES, REPO_URL, explorerAddress, explorerTx, pumpCoin } from "./config.ts";
import { clock, pct, realTime, short, sol, speedAt, text, times, tokens, utc } from "./format.ts";

const IDLE = 0, LOBBY = 1, DRAWING = 2;
const seconds = (n: number) => `${n} ${n === 1 ? "second" : "seconds"}`;
const U64_MAX = 18446744073709551615n;

const f = (name: string) => document.querySelector<HTMLElement>(`[data-f="${name}"]`);
const el = <T extends Element = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

const wallet = browserWallet();
const feeds = new Map<number, TableFeed>();
let focus = TABLES[0];
let pinned = false;
let tee: Connection | null = null;
let seated: { id: number; seat: number; round: bigint } | null = null;
let mySeat: X.Seat | null = null;
let joining = false;
let queued = false;
let sending = false;
/** A trade asked for while another was being sent (a quick key press); it goes next. */
let queuedTrade: (() => void) | null = null;
let tradeNote = "";
const mine = new Set<bigint>();
const checked = new Set<bigint>();
/** A trade sent and not yet seen on the table. Player fills carry no seat number, so a fill
 *  is ours when its amount is the one we sent. */
interface Pending { round: bigint; buy: boolean; fits: (m: Mark) => boolean; what: string }
const expect: Pending[] = [];
/** This browser's fills, kept on screen after the tape moves past them. */
interface MyFill { round: bigint; t: number; buy: boolean; tokens: bigint | null; m: number | null; what: string }
const myFills: MyFill[] = [];
const payouts = new Map<string, string>();
const lookingUp = new Set<string>();
let mode: "intro" | "game" = "intro";
/** The last recorded round on each table, with the real launch's price path. */
const lastRecord = new Map<number, RoundRecord>();
/** The last round this browser played, kept after the table moves on. */
let lastPlayed: { id: number; table: X.Table; seat: number } | null = null;

function playerName(): string {
  const saved = localStorage.getItem("exit-liquidity.name");
  if (saved) return saved;
  const a = ["calm", "bold", "quick", "lucky", "sly", "brave", "keen", "wild", "cool", "sharp"];
  const b = ["fox", "otter", "crow", "lynx", "hare", "wolf", "owl", "seal", "moth", "yak"];
  const pick = (l: string[]) => l[Math.floor(Math.random() * l.length)];
  const n = `${pick(a)}${pick(b)}${10 + Math.floor(Math.random() * 90)}`;
  localStorage.setItem("exit-liquidity.name", n);
  return n;
}

// ───────────── time ─────────────
const nowMs = (v: RoundView) =>
  v.table.status === LIVE ? Math.min(v.table.endMs, v.table.elapsedMs + (Date.now() - v.at)) : v.table.elapsedMs;
const phaseLeft = (t: X.Table, ms: number) => Math.max(0, t.phaseTs * 1000 + ms - Date.now());
const speedLabel = (ms: number) => (speedAt(ms) === 1 ? "real time" : `${speedAt(ms)}x speed`);
const taken = (t: X.Table) => t.seats.filter((s) => s.occupied).length;
const mineAt = (t: X.Table) => t.seats.findIndex((s) => s.occupied && s.player.equals(wallet.publicKey));

// ───────────── the board (chart + caption), shared by both views ─────────────
function renderBoard(v: RoundView | undefined) {
  const svg = el<SVGSVGElement>("chart");
  if (!v) {
    // Still connecting: show the last played launch while the table loads.
    const past = pastBoard(null);
    text(f("foot"), past?.foot ?? "");
    drawChart(svg, { points: past?.points ?? [], marks: past?.marks ?? [], endMs: 0, nowMs: 0, live: false, empty: "" });
    return;
  }
  const t = v.table;
  const now = nowMs(v);
  const name = `Table ${v.id}`;
  const inGame = mode === "game";
  let status = "", right = "", foot = "", empty = "";
  let points = v.points, marks = v.marks;
  switch (t.status) {
    case IDLE: {
      status = inGame && t.revealSymbol ? `It was ${t.revealSymbol}` : t.retired ? `${name} is closed.` : `${name} is open. A round starts when someone sits down.`;
      empty = "Waiting for players";
      // Nobody watched the last round from this page: show how that launch really went.
      const past = v.points.length === 0 ? pastBoard(v.id) : null;
      if (past) {
        ({ points, marks, foot } = past);
      } else if (t.revealSymbol && !inGame) {
        foot = `Last round here was ${t.revealSymbol}. ${devLine(t)} ${t.revealInProfit} of its ${t.revealBuyers} real buyers ended in profit.`;
      }
      break;
    }
    case LOBBY:
      status = inGame ? "" : `${name}: round ${t.round} starts in ${clock(phaseLeft(t, t.lobbyMs))}`;
      right = inGame ? "" : `${taken(t)} of 6 seats taken`;
      empty = "The launch is drawn when the round starts";
      points = [];
      marks = [];
      break;
    case DRAWING:
      status = inGame ? "" : `${name}: drawing a launch at random`;
      right = inGame ? "" : `${taken(t)} of 6 seats taken`;
      empty = "Drawing a launch nobody here has seen";
      points = [];
      marks = [];
      break;
    case LIVE:
      status = inGame ? "Name hidden until the bell" : `${name}, round ${t.round}: ${clock(t.endMs - now)} left. Name hidden until the bell.`;
      right = `${clock(realTime(now))} after launch, ${speedLabel(now)}`;
      break;
    case REVEAL:
      status = inGame ? `It was ${t.revealSymbol || "a launch"}` : `${name}, round ${t.round}: it was ${t.revealSymbol || "a launch"}`;
      right = inGame ? "" : `Next round opens in ${clock(phaseLeft(t, t.revealMs))}`;
      foot = inGame ? "" : `${devLine(t)} ${t.revealInProfit} of its ${t.revealBuyers} real buyers ended in profit.`;
      break;
  }
  text(f("status"), status);
  text(f("realtime"), right);
  text(f("foot"), foot);
  drawChart(svg, { points, marks, endMs: t.endMs, nowMs: now, live: t.status === LIVE, mine, empty });
}

/** The real path of a table's last played launch (or the latest on any table), for a board with nothing live to show. */
function pastBoard(id: number | null) {
  const rec = (id === null ? undefined : lastRecord.get(id)) ?? [...lastRecord.values()].sort((a, b) => b.bellAt.localeCompare(a.bellAt))[0];
  if (!rec?.path?.length) return null;
  const points = rec.path.map(([t, m]) => ({ t, m }));
  const marks = rec.path.flatMap(([t, m, fl], i) => (fl & 1 ? [{ t, m, seq: BigInt(i), flags: X.F_DEV | (fl & 2 ? X.F_BUY : 0), who: 0, sol: 0n, tokens: 0n }] : []));
  const where = rec.table === id ? "here" : `on table ${rec.table}`;
  const foot = `Shown: how ${rec.symbol}, the last launch played ${where}, really went. ${rec.devSoldS === null ? "Its dev didn't sell in 15 minutes." : `Its dev first sold ${seconds(rec.devSoldS)} after launch.`} ${rec.inProfit} of its ${rec.buyers} real buyers ended in profit.`;
  return { points, marks, foot };
}

const devLine = (t: X.Table) =>
  t.revealDevSoldS === X.NEVER ? "Its dev didn't sell in the first 15 minutes." : `Its dev first sold ${seconds(t.revealDevSoldS)} after launch.`;

// ───────────── the game view ─────────────
function renderGame(v: RoundView) {
  const t = v.table;
  const s = seated && seated.id === v.id ? seated : null;
  const inRound = !!s && s.round === t.round && t.status !== IDLE;
  const now = nowMs(v);
  text(f("g-table"), `Table ${v.id}`);
  text(f("g-round"), t.round > 0n ? `round ${t.round}` : "");
  const phase = { [IDLE]: "Open", [LOBBY]: "Starts in", [DRAWING]: "Drawing a launch", [LIVE]: "Live", [REVEAL]: "The bell rang" }[t.status] ?? "";
  text(f("g-phase"), phase);
  text(f("g-clock"), t.status === LOBBY ? clock(phaseLeft(t, t.lobbyMs)) : t.status === LIVE ? `${clock(t.endMs - now)} left` : "");

  const showReveal = (t.status === REVEAL && inRound) || (t.status === IDLE && lastPlayed?.id === v.id) || (t.status === REVEAL && !s);
  const showLobby = !showReveal && (t.status === LOBBY || t.status === DRAWING || (t.status === IDLE && !inRound));
  el("reveal").hidden = !showReveal;
  el("lobby").hidden = !showLobby;
  el("trade").hidden = showReveal || showLobby;

  if (showLobby) {
    text(f("lobby-big"), t.status === DRAWING ? "Drawing a launch at random" : t.status === LOBBY ? `The round starts in ${clock(phaseLeft(t, t.lobbyMs))}` : "Waiting for the table");
    text(f("lobby-text"), t.status === DRAWING
      ? "MagicBlock's verifiable random function is picking one recorded launch that hasn't been played. Its name stays hidden until the bell."
      : `You're in seat ${(s?.seat ?? 0) + 1} with ${sol(t.startCash, 0)} SOL of play money. ${taken(t)} of 6 seats taken; the round starts early if all six fill.`);
  }

  // Position and trade buttons.
  const seat = mySeat && s && mySeat.round === t.round ? mySeat : null;
  const cash = seat?.cash ?? t.startCash;
  const held = seat?.tokens ?? 0n;
  let worth = cash;
  if (held > 0n) {
    const gross = X.quoteSell(t.x, t.y, held);
    worth += gross - (gross * BigInt(t.feeBps)) / 10000n;
  }
  const bps = t.startCash > 0n ? Number(((worth - t.startCash) * 10000n) / t.startCash) : 0;
  text(f("cash"), `${sol(cash)} SOL`);
  text(f("held"), held > 0n ? `${tokens(held)} tokens` : "Nothing");
  text(f("worth"), `${sol(worth)} SOL`);
  text(f("result"), pct(bps));
  f("result")?.parentElement?.setAttribute("data-sign", bps > 0 ? "up" : bps < 0 ? "down" : "flat");
  const canTrade = t.status === LIVE && inRound && !sending && now < t.endMs;
  document.querySelectorAll<HTMLButtonElement>("[data-buy]").forEach((b) => {
    b.disabled = !canTrade || BigInt(b.dataset.buy!) > cash;
  });
  document.querySelectorAll<HTMLButtonElement>("[data-sell]").forEach((b) => {
    b.disabled = !canTrade || held === 0n;
  });
  text(f("trade-status"), tradeNote || (t.status === LIVE && !inRound ? "You're watching this round. You'll get a seat in the next one." : ""));
  renderMine(inRound ? t.round : null);

  renderTape(v);
  renderSeats(t, s?.seat ?? -1, inRound);
  if (showReveal) {
    const snap = t.status === REVEAL ? t : lastPlayed?.table ?? t;
    renderReveal(v.id, snap, inRound || lastPlayed?.id === v.id ? (s?.seat ?? lastPlayed?.seat ?? -1) : -1, t.status);
  }
}

function renderTape(v: RoundView) {
  const ol = f("tape");
  if (!ol) return;
  const rows = v.marks.slice(-40).reverse();
  const html = rows
    .map((m) => {
      const buy = (m.flags & X.F_BUY) !== 0;
      const dev = (m.flags & X.F_DEV) !== 0;
      const player = (m.flags & X.F_PLAYER) !== 0;
      const me = mine.has(m.seq);
      const who = dev ? "Dev" : me ? "You" : player ? "A player" : `Wallet ${m.who}`;
      const what = buy ? `bought ${sol(m.sol, 3)} SOL` : `sold for ${sol(m.sol, 3)} SOL`;
      const cls = dev ? "dev" : me ? "me" : player ? "player" : "";
      return `<li class="${cls}${buy ? " buy" : " sell"}"><span class="tt">${clock(realTime(m.t))}</span><span class="tw">${who}</span><span class="ta">${what}</span><span class="tm">${times(m.m)}</span></li>`;
    })
    .join("");
  if (ol.dataset.last !== String(v.marks.at(-1)?.seq ?? "") || ol.dataset.mine !== String(mine.size)) {
    ol.innerHTML = html || `<li class="empty">Trades appear here when the round starts.</li>`;
    ol.dataset.last = String(v.marks.at(-1)?.seq ?? "");
    ol.dataset.mine = String(mine.size);
  }
}

/** Your own trades this round, newest first, with the price each one filled at. */
function renderMine(round: bigint | null) {
  const ol = f("mine");
  if (!ol?.parentElement) return;
  const rows = round === null ? [] : myFills.filter((x) => x.round === round);
  ol.parentElement.hidden = rows.length === 0;
  const html = rows
    .slice()
    .reverse()
    .map((x) => `<li class="${x.buy ? "buy" : "sell"}"><span class="tt">${clock(realTime(x.t))}</span><span class="ta">${x.what}</span><span class="tm">${x.m === null ? "" : times(x.m)}</span></li>`)
    .join("");
  if (ol.dataset.html !== html) {
    ol.innerHTML = html;
    ol.dataset.html = html;
  }
}

function renderSeats(t: X.Table, me: number, inRound: boolean) {
  const ol = f("seats");
  if (!ol) return;
  const revealed = t.status === REVEAL;
  const seats = t.seats.map((s, i) => ({ s, i })).filter(({ s }) => s.occupied);
  if (revealed) seats.sort((a, b) => a.s.rank - b.s.rank);
  const html = seats
    .map(({ s, i }) => {
      const you = i === me && inRound;
      const result = revealed ? `<span class="sr">${pct(s.pnlBps)}</span><span class="sb">beat ${s.beat}</span>` : `<span class="sr hidden-pos">hidden</span>`;
      const won = revealed && i === t.winner ? `<span class="sw">Won ${sol(t.prize, 2)} devnet SOL</span>` : "";
      return `<li class="${you ? "you" : ""}"><span class="sn">${esc(s.name || "player")}${you ? " (you)" : ""}</span>${result}${won}</li>`;
    })
    .join("");
  const key = `${t.status}:${t.round}:${seats.map(({ s, i }) => `${i}${s.name}${s.pnlBps}`).join(",")}:${me}`;
  if (ol.dataset.key !== key) {
    ol.innerHTML = html || `<li class="empty">Nobody is seated yet.</li>`;
    ol.dataset.key = key;
  }
  text(f("seats-note"), revealed ? "Every position is public now." : "Other players' positions stay hidden until the bell.");
}

function renderReveal(id: number, t: X.Table, seat: number, status: number) {
  text(f("r-kicker"), "It was");
  text(f("r-symbol"), t.revealSymbol || "a launch");
  text(f("r-name"), t.revealName && t.revealName.toLowerCase() !== t.revealSymbol.toLowerCase() ? t.revealName : "");
  const drawn = t.revealFlags & X.R_FALLBACK ? " VRF didn't answer in time, so the rollup's latest slot hash picked it." : "";
  text(f("r-when"), t.revealT0 ? `Launched on pump.fun ${utc(t.revealT0)}.${drawn}` : drawn.trim());
  text(f("r-dev"), devLine(t));
  text(f("r-peak"), `It peaked at ${(t.revealPeakX100 / 100).toFixed(2)}x its starting price.`);
  text(f("r-buyers"), `${t.revealInProfit} of its ${t.revealBuyers} real buyers ended in profit.`);
  const s = seat >= 0 ? t.seats[seat] : null;
  const players = t.seats.filter((x) => x.occupied).length;
  text(
    f("r-you"),
    s && s.occupied
      ? `You finished ${pct(s.pnlBps)}. That beats ${s.beat} of its ${t.revealBuyers} real buyers.${players > 1 ? (s.rank === 0 ? " Best at the table." : ` Place ${s.rank + 1} of ${players} here.`) : ""}`
      : "",
  );
  const key = `${id}:${t.round}`;
  const paid = payouts.get(key);
  const prize = f("r-prize");
  if (prize) {
    let html: string;
    if (t.winner === X.NO_SEAT) {
      html = "Nobody at the table finished up, so no prize this round.";
      if (paid?.startsWith("commit:")) html += ` <a href="${explorerTx(paid.slice(7))}" target="_blank" rel="noopener">Results on Solana</a>`;
    } else {
      const w = t.seats[t.winner];
      const who = t.winner === seat ? "You win" : `${esc(w?.name || "The winner")} wins`;
      html = `${who} ${sol(t.prize, 2)} devnet SOL. `;
      html += paid && !paid.startsWith("commit:")
        ? `<a href="${explorerTx(paid)}" target="_blank" rel="noopener">Paid on Solana</a>`
        : `<span class="pending">Paying on Solana…</span>`;
    }
    if (prize.dataset.html !== html) {
      prize.innerHTML = html;
      prize.dataset.html = html;
    }
  }
  const links = f("r-links");
  if (links && t.revealMint) {
    const mint = t.revealMint.toBase58();
    const html = `<a href="${pumpCoin(mint)}" target="_blank" rel="noopener">The coin on pump.fun</a> · Tape fingerprint <code title="${t.revealHash}">${t.revealHash.slice(0, 12)}</code>`;
    if (links.dataset.html !== html) {
      links.innerHTML = html;
      links.dataset.html = html;
    }
  }
  const again = el<HTMLButtonElement>("again");
  again.disabled = status === REVEAL || joining;
  text(again.querySelector("span"), status === REVEAL ? `Next launch in ${clock(phaseLeft(t, t.revealMs))}` : "Play the next launch");
  void lookUpResult(id, t);
}

/** Find the Solana transaction that carried this round's results (and prize). */
async function lookUpResult(id: number, t: X.Table) {
  const key = `${id}:${t.round}`;
  if (payouts.has(key) || lookingUp.has(key)) return;
  lookingUp.add(key);
  try {
    const table = X.tablePda(id);
    for (let i = 0; i < 45; i++) {
      if (t.winner !== X.NO_SEAT) {
        const p = await base.getAccountInfo(X.prizePda(table));
        if (p && X.decodePrize(p.data).lastRound >= t.round) {
          const sigs = await base.getSignaturesForAddress(X.prizePda(table), { limit: 1 });
          if (sigs[0]) payouts.set(key, sigs[0].signature);
          return;
        }
      } else {
        const b = await base.getAccountInfo(table);
        if (b && X.decodeTable(b.data).round >= t.round) {
          const sigs = await base.getSignaturesForAddress(table, { limit: 1 });
          if (sigs[0]) payouts.set(key, `commit:${sigs[0].signature}`);
          return;
        }
      }
      await sleep(2000);
    }
  } catch {
    /* the next render tries again */
  } finally {
    lookingUp.delete(key);
    schedule();
  }
}

// ───────────── tables list ─────────────
function renderTables() {
  const ol = f("table-list");
  if (!ol) return;
  for (const id of TABLES) {
    let li = ol.querySelector<HTMLLIElement>(`li[data-id="${id}"]`);
    if (!li) {
      li = document.createElement("li");
      li.dataset.id = String(id);
      li.innerHTML = `<span class="tl-name">Table ${id}</span><span class="tl-state"></span><span class="tl-left"></span><span class="tl-do"><button type="button" class="link" data-watch="${id}">Watch</button><button type="button" class="link" data-sit="${id}">Sit here</button></span>`;
      ol.append(li);
    }
    const t = feeds.get(id)?.view?.table;
    const v = feeds.get(id)?.view;
    let state = "Connecting";
    if (t && v) {
      state = t.retired ? "Closed"
        : t.status === IDLE ? "Open, nobody seated"
        : t.status === LOBBY ? `Starting in ${clock(phaseLeft(t, t.lobbyMs))}, ${taken(t)} seated`
        : t.status === DRAWING ? "Drawing a launch"
        : t.status === LIVE ? `Live, ${clock(t.endMs - nowMs(v))} left, ${taken(t)} playing`
        : `Unmasked: ${t.revealSymbol}`;
    }
    text(li.querySelector(".tl-state"), state);
    text(li.querySelector(".tl-left"), t ? `${t.nLaunches - t.played} of ${t.nLaunches} launches left` : "");
    li.classList.toggle("focused", id === focus);
    const sitBtn = li.querySelector<HTMLButtonElement>("[data-sit]")!;
    sitBtn.disabled = !t || !(t.status === IDLE || t.status === LOBBY) || taken(t) >= 6 || t.played >= t.nLaunches || !!seated;
  }
}

// ───────────── seating and trading ─────────────
function openTables(prefer?: number) {
  const ok = TABLES.filter((id) => {
    const t = feeds.get(id)?.view?.table;
    return t && t.sealed && (t.status === IDLE || t.status === LOBBY) && taken(t) < 6 && t.played < t.nLaunches;
  });
  const rank = (id: number) => (id === prefer ? 0 : feeds.get(id)!.view!.table.status === LOBBY ? 1 : 2);
  return ok.sort((a, b) => rank(a) - rank(b));
}

function sitNote(s: string) {
  text(f("sit-note"), s);
}

async function sit(prefer?: number) {
  if (joining) return;
  joining = true;
  el<HTMLButtonElement>("sit").disabled = true;
  sitNote("Finding you a seat…");
  try {
    if (!tee) {
      tee = teeWith(await login(wallet));
      keepWarm(tee);
    }
    for (const id of openTables(prefer)) {
      const t = feeds.get(id)!.view!.table;
      for (let i = 0; i < X.SEATS; i++) {
        if (t.seats[i].occupied) continue;
        try {
          await sendTx(tee, [X.joinIx(wallet.publicKey, X.tablePda(id), i, playerName())], wallet);
        } catch (e) {
          const m = String((e as Error).message);
          if (/Seat taken/i.test(m)) continue;
          if (/round is running|not ready|has been played/i.test(m)) break;
          if (/Already seated/i.test(m)) {
            await feeds.get(id)!.poll();
            const k = mineAt(feeds.get(id)!.view!.table);
            if (k >= 0) return seatAt(id, k);
          }
          throw e;
        }
        await feeds.get(id)!.poll();
        return seatAt(id, i);
      }
    }
    queued = true;
    sitNote("Every table is mid-round. You'll get a seat as soon as one opens.");
  } catch (e) {
    sitNote(`Couldn't take a seat: ${String((e as Error).message).slice(0, 120)}. Try again.`);
  } finally {
    joining = false;
    el<HTMLButtonElement>("sit").disabled = false;
    schedule();
  }
}

function seatAt(id: number, seat: number) {
  const t = feeds.get(id)?.view?.table;
  seated = { id, seat, round: t?.round ?? 0n };
  queued = false;
  lastPlayed = null;
  mySeat = null;
  tradeNote = "";
  expect.length = 0;
  myFills.length = 0;
  queuedTrade = null;
  focus = id;
  pinned = true;
  sitNote("No wallet needed. A round takes 87 seconds.");
  setMode("game");
  void refreshSeat();
}

let seatAsked = 0, seatShown = 0;
async function refreshSeat() {
  const s = seated;
  if (!s || !tee) return;
  const n = ++seatAsked;
  try {
    const a = await tee.getAccountInfo(X.seatPda(X.tablePda(s.id), s.seat), "processed");
    // Answers can arrive out of order; keep the newest.
    if (a && seated === s && n > seatShown) {
      seatShown = n;
      mySeat = X.decodeSeat(a.data);
    }
  } catch {
    /* try again on the next tick */
  }
  schedule();
}

const feeOf = (t: X.Table, lamports: bigint) => (lamports * BigInt(t.feeBps)) / 10000n;

/** Tokens held, counted from this round's own fills; null if one of them was missed. */
function heldByFills(round: bigint): bigint | null {
  let n = 0n;
  for (const x of myFills) {
    if (x.round !== round) continue;
    if (x.tokens === null) return null;
    n += x.buy ? x.tokens : -x.tokens;
  }
  return n;
}

function failed(kind: "buy" | "sell", e: unknown) {
  const m = String((e as Error)?.message ?? e);
  const why = /Bad amount/.test(m) ? (kind === "buy" ? "not enough play money left" : "nothing left to sell")
    : /Market closed/.test(m) ? "the bell has rung"
    : /Not seated/.test(m) ? "you aren't seated in this round"
    : /fetch|network|reach/i.test(m) ? "couldn't reach the rollup"
    : m.slice(0, 100);
  return `That ${kind} didn't go through: ${why.charAt(0).toLowerCase()}${why.slice(1)}.`;
}

const drop = (p: Pending) => {
  const i = expect.indexOf(p);
  if (i >= 0) expect.splice(i, 1);
  return i >= 0;
};

/** Send a trade and free the buttons as soon as the rollup has it (one round trip). The fill,
 *  with its price, shows when the table reads back; a refusal shows when the rollup says so. */
async function trade(kind: "buy" | "sell", arg: bigint | "half" | "all") {
  if (!seated || !tee) return;
  if (sending) {
    queuedTrade = () => void trade(kind, arg);
    return;
  }
  const v = feeds.get(seated.id)?.view;
  if (!v || v.table.status !== LIVE) return;
  const { id, seat } = seated;
  const round = v.table.round;
  const table = X.tablePda(id);
  let p: Pending, ix: TransactionInstruction, doing: string;
  if (kind === "buy") {
    const lamports = arg as bigint;
    const net = lamports - feeOf(v.table, lamports);
    p = { round, buy: true, fits: (m) => m.sol === net, what: `Bought with ${sol(lamports, 2)} SOL` };
    ix = X.buyIx(wallet.publicKey, table, seat, lamports);
    doing = `Buying with ${sol(lamports, 2)} SOL…`;
  } else {
    // The seat is read about every 300 ms in a round, so no read is needed first.
    const have = mySeat && mySeat.round === round ? mySeat.tokens : heldByFills(round) ?? 0n;
    const amount = arg === "all" ? have : have / 2n;
    if (amount <= 0n) {
      tradeNote = "Nothing to sell yet.";
      schedule();
      return;
    }
    // "Sell all" sells whatever the seat holds when it lands, which a buy still on its way can change.
    const fits = arg === "all" ? (m: Mark) => m.tokens === have || m.tokens === heldByFills(round) : (m: Mark) => m.tokens === amount;
    p = { round, buy: false, fits, what: arg === "all" ? "Sold everything" : "Sold half" };
    ix = X.sellIx(wallet.publicKey, table, seat, arg === "all" ? U64_MAX : amount);
    doing = arg === "all" ? "Selling everything…" : "Selling half…";
  }
  expect.push(p);
  sending = true;
  tradeNote = doing;
  schedule();
  let sent: Awaited<ReturnType<typeof sendFast>>;
  try {
    sent = await sendFast(tee, [ix], wallet);
  } catch (e) {
    drop(p);
    tradeNote = failed(kind, e);
    return;
  } finally {
    sending = false;
    schedule();
    const go = queuedTrade;
    queuedTrade = null;
    go?.();
  }
  void feeds.get(id)?.poll(); // the fill is usually on the table already
  sent.settled.then(
    () => {
      void refreshSeat();
      // The table keeps its last 48 fills; in a rush ours can scroll off before this page reads it.
      window.setTimeout(() => {
        if (!drop(p)) return;
        myFills.push({ round, t: feeds.get(id)?.view?.table.elapsedMs ?? 0, buy: p.buy, tokens: null, m: null, what: p.what });
        tradeNote = `${p.what}.`;
        schedule();
      }, 1500);
    },
    (e) => {
      if (!drop(p)) return;
      tradeNote = failed(kind, e);
      void refreshSeat();
      schedule();
    },
  );
}

/** Mark the player fills that are this browser's own trades, and say what each one got. */
function matchMine(v: RoundView) {
  for (const m of v.marks) {
    if (checked.has(m.seq) || !(m.flags & X.F_PLAYER)) continue;
    checked.add(m.seq);
    const buy = (m.flags & X.F_BUY) !== 0;
    const i = expect.findIndex((p) => p.round === v.table.round && p.buy === buy && p.fits(m));
    if (i < 0) continue;
    const p = expect.splice(i, 1)[0];
    mine.add(m.seq);
    const got = m.sol - feeOf(v.table, m.sol); // a sell's fill holds the SOL before the fee
    const what = buy ? p.what : `Sold for ${sol(got)} SOL`;
    myFills.push({ round: p.round, t: m.t, buy, tokens: m.tokens, m: m.m, what });
    tradeNote = buy ? `Bought ${tokens(m.tokens)} tokens at ${times(m.m)}.` : `Sold ${tokens(m.tokens)} tokens for ${sol(got)} SOL at ${times(m.m)}.`;
  }
}

// ───────────── modes ─────────────
type Transition = { ready: Promise<void>; finished: Promise<void>; updateCallbackDone: Promise<void> };
function setMode(next: "intro" | "game") {
  if (mode === next) return;
  mode = next;
  const apply = () => {
    document.body.dataset.mode = next;
    el(next === "game" ? "game-slot" : "intro-slot").append(el("board"));
    el("game").hidden = next !== "game";
    if (next === "game") window.scrollTo({ top: 0 });
    render();
  };
  const doc = document as Document & { startViewTransition?: (cb: () => void) => Transition };
  if (doc.startViewTransition && !reduced()) {
    const vt = doc.startViewTransition(apply);
    for (const p of [vt.ready, vt.finished, vt.updateCallbackDone]) p.catch(() => {});
  } else apply();
}

// ───────────── render loop ─────────────
let queuedFrame = 0;
function schedule() {
  if (!queuedFrame) queuedFrame = requestAnimationFrame(() => {
    queuedFrame = 0;
    render();
  });
}

function pickFocus() {
  if (seated) return seated.id;
  if (pinned) return focus;
  const score = (id: number) => {
    const t = feeds.get(id)?.view?.table;
    if (!t) return -1;
    return { [LIVE]: 5, [LOBBY]: 4, [DRAWING]: 4, [REVEAL]: 3, [IDLE]: 1 }[t.status] ?? 0;
  };
  return [...TABLES].sort((a, b) => score(b) - score(a))[0];
}

function render() {
  focus = pickFocus();
  const v = feeds.get(focus)?.view ?? undefined;
  renderBoard(v);
  if (seated && v) {
    if (v.table.status === REVEAL && seated.round === v.table.round) {
      lastPlayed = { id: v.id, table: v.table, seat: seated.seat };
    }
    if (v.table.status === IDLE && lastPlayed) {
      seated = null; // the round is over; the reveal stays up until they play again
      mySeat = null;
    }
  }
  if (mode === "game" && v) renderGame(v);
  renderTables();
  const sit = el<HTMLButtonElement>("sit");
  text(sit.querySelector("span"), seated ? "Back to your seat" : "Take a seat");
  if (queued && openTables().length && !joining) void sit_();
}
const sit_ = () => sit();

// ───────────── data files the site reads ─────────────
type RoundRecord = ChainRecord & {
  /** [game ms, price multiple, flags: 1 dev, 2 buy]; only for rounds in rounds.json */
  path?: [number, number, number][] | null;
};
interface Stats {
  measuredAt: string; launches: number; buyers: number; inProfit: number; devSoldS: (number | null)[];
  stamp: { tx: string; stampedAt: string; lines: number; sha256: string } | null;
}

const day = (s: string) => new Date(s).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** A small line of the real launch's price, dev sells marked. */
function spark(path: RoundRecord["path"]) {
  if (!path?.length) return "";
  const W = 168, H = 44, end = 87_000;
  let lo = Infinity, hi = -Infinity;
  for (const [, m] of path) { lo = Math.min(lo, m); hi = Math.max(hi, m); }
  lo = Math.min(lo, 1); hi = Math.max(hi, 1.05);
  const x = (t: number) => 2 + (Math.min(t, end) / end) * (W - 4);
  const y = (m: number) => 3 + ((hi - m) / (hi - lo)) * (H - 6);
  const line = path.map(([t, m]) => `${x(t).toFixed(1)},${y(m).toFixed(1)}`).join(" ");
  const dev = path.filter(([, , f]) => (f & 3) === 1).map(([t, m]) => `<circle cx="${x(t).toFixed(1)}" cy="${y(m).toFixed(1)}" r="2.6"/>`).join("");
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true"><line class="s-start" x1="0" x2="${W}" y1="${y(1).toFixed(1)}" y2="${y(1).toFixed(1)}"/><polyline points="${line}"/><g class="s-dev">${dev}</g></svg>`;
}

function roundItem(r: RoundRecord) {
  const when = new Date(r.bellAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  const who = r.by === "test" ? "our own test" : r.by === "players" ? `${r.players.length} ${r.players.length === 1 ? "player" : "players"}${r.ours ? `, ${r.ours} of them ours` : ""}` : "";
  const best = r.players.slice().sort((a, b) => b.pnlBps - a.pnlBps)[0];
  const bestLine = best ? ` Best at the table: ${pct(best.pnlBps)}, ahead of ${best.beat} of them.` : "";
  const prize = r.paid && r.winner ? ` ${esc(r.winner)} won ${sol(r.prizeLamports, 2)} devnet SOL.` : "";
  const name = r.name && r.name.toLowerCase() !== r.symbol.toLowerCase() ? ` <span class="r-name">${esc(r.name)}</span>` : "";
  const tx = `<a href="${explorerTx(r.tx)}" target="_blank" rel="noopener">${r.paid ? "Results and prize on Solana" : "Results on Solana"}</a> · `;
  return `<li>${spark(r.path)}<div class="r-body">
    <p class="r-head"><strong>${esc(r.symbol)}</strong>${name}</p>
    <p class="r-meta">Table ${r.table}, round ${r.round}, ${when} UTC${who ? `, ${who}` : ""}${r.drawnBy === "fallback" ? ", drawn by slot hash (VRF timed out)" : ""}</p>
    <p>${r.devSoldS === null ? "The dev didn't sell in 15 minutes." : `The dev first sold ${r.devSoldS} s after launch.`} ${r.inProfit} of ${r.buyers} real buyers ended in profit.${bestLine}${prize}</p>
    <p class="r-links">${tx}<a href="${pumpCoin(r.mint)}" target="_blank" rel="noopener">The coin</a> · tape <code title="${r.tapeSha256}">${r.tapeSha256.slice(0, 12)}</code></p>
  </div></li>`;
}

const SHOWN = 8;
let rounds: RoundRecord[] = [];
let allRounds = false;
function showRounds() {
  const list = rounds.slice().sort((a, b) => b.bellAt.localeCompare(a.bellAt));
  for (const r of list.slice().reverse()) if (r.path?.length) lastRecord.set(r.table, r);
  const ol = f("rounds");
  if (ol) ol.innerHTML = list.length ? list.slice(0, allRounds ? undefined : SHOWN).map(roundItem).join("") : `<li class="empty">No rounds yet.</li>`;
  const more = f("more-rounds");
  if (more) {
    more.hidden = allRounds || list.length <= SHOWN;
    more.textContent = `Show all ${list.length} rounds`;
  }
  schedule();
}

// Rounds finished since the site's data files were written: read from Solana,
// starting at each table's account as it was after the last round in them.
interface KnownTable { id: number; commits: number; lastTx: string | null; state: Buffer; reader: CommitReader }
let known: KnownTable[] = [];
let ourWallets = new Set<string>();
let reading = false;
async function readNewRounds() {
  if (reading) return;
  reading = true;
  try {
    for (const t of known) {
      for (const c of await t.reader.read(t.lastTx)) {
        if (c.id !== t.commits + 1) break; // one is missing: it may be readable next time
        t.state = applyCommit(t.state, c);
        t.commits = c.id;
        t.lastTx = c.tx;
        const r = recordFrom(t.id, c, X.decodeTable(t.state), ourWallets);
        if (!r || rounds.some((q) => q.table === r.table && q.round === r.round)) continue;
        rounds.push(r);
        showRounds();
      }
    }
  } catch {
    /* public servers are busy: the next bell or visit tries again */
  } finally {
    reading = false;
  }
}

async function loadData() {
  try {
    const stats: Stats = await fetch("/data/stats.json").then((r) => r.json());
    const oneIn = Math.round(stats.buyers / stats.inProfit);
    text(f("buyers-h"), `About 1 in ${oneIn} real buyers ended in profit`);
    text(f("buyers-figure"), `${stats.inProfit.toLocaleString("en-US")} of ${stats.buyers.toLocaleString("en-US")}`);
    const sold = stats.devSoldS.filter((x): x is number => x !== null);
    const buckets = [
      { label: "under 5 s", n: sold.filter((s) => s < 5).length },
      { label: "5 to 15 s", n: sold.filter((s) => s >= 5 && s < 15).length },
      { label: "15 to 60 s", n: sold.filter((s) => s >= 15 && s < 60).length },
      { label: "1 minute or later", n: sold.filter((s) => s >= 60).length },
      { label: "not in 15 minutes", n: stats.devSoldS.length - sold.length },
    ];
    const max = Math.max(...buckets.map((b) => b.n), 1);
    const bars = f("dev-bars");
    if (bars) bars.innerHTML = buckets.map((b, i) => `<li${i === 0 ? ' class="lead"' : ""}><span class="db-label">${b.label}</span><span class="db-bar" style="--v:${b.n / max}"></span><span class="db-n">${b.n}</span></li>`).join("");
    text(f("dev-caption"), `When each dev first sold, out of ${stats.launches} launches`);
    text(f("dev-note"), `${buckets[0].n} of ${stats.launches} devs started selling within 5 seconds of launch.`);
    text(f("buyers-source"), `Measured by us on ${day(stats.measuredAt)} across the ${stats.launches} launches we recorded that had at least 50 trades. Each launch's window is its first 15 minutes. A real buyer is up if what they got back, plus what they still held valued at a sell at the end, beat what they paid, fees included. Wallets that sold more than they bought are left out.`);
    const stamp = f("stamp");
    if (stamp && stats.stamp) {
      const at = new Date(stats.stamp.stampedAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
      stamp.innerHTML = ` · <a href="${explorerTx(stats.stamp.tx)}" target="_blank" rel="noopener">timestamped on devnet ${at} UTC</a>`;
    }
  } catch {
    /* keep the text in the page */
  }
  try {
    const hashes = await fetch("/data/outcomes.sha256").then((r) => r.text());
    const n = hashes.split("\n").filter((l) => /^[0-9a-f]{64}$/.test(l.trim())).length;
    text(f("hash-count"), `The ${n} fingerprints`);
  } catch {
    /* ignore */
  }
  try {
    rounds = await fetch("/data/rounds.json").then((r) => r.json());
    showRounds();
    const saved = await fetch("/data/tables.json").then((r) => r.json()) as { ours: string[]; tables: { id: number; commits: number; lastTx: string | null; state: string }[] };
    const devnet = rpcClient(DEVNET_RPCS);
    ourWallets = new Set(saved.ours);
    // Closed tables get no new rounds, so only the ones on offer are asked for more.
    known = saved.tables.filter((t) => TABLES.includes(t.id)).map((t) => ({ ...t, state: Buffer.from(t.state, "base64"), reader: new CommitReader(devnet, X.tablePda(t.id).toBase58()) }));
    await readNewRounds();
  } catch {
    /* ignore */
  }
}

// ───────────── start ─────────────
export function start() {
  for (const id of TABLES) {
    const feed = new TableFeed(id, anon);
    let rang = 0n;
    feed.onChange = (v) => {
      if (v.table.status === REVEAL && rang !== v.table.round) {
        // The commit reaches Solana a few seconds after the bell.
        rang = v.table.round;
        for (const s of [8, 20, 45]) setTimeout(() => void readNewRounds(), s * 1000);
      }
      if (seated && v.id === seated.id) {
        matchMine(v);
        if (seated.round === 0n || (v.table.status === LOBBY && v.table.round > seated.round && mineAt(v.table) >= 0)) seated.round = v.table.round;
      } else if (!seated && v.table.status !== IDLE && v.table.status !== REVEAL) {
        const k = mineAt(v.table);
        if (k >= 0) {
          // Back after a refresh: this browser is already seated here.
          seated = { id: v.id, seat: k, round: v.table.round };
          void login(wallet).then((tok) => {
            tee = teeWith(tok);
            keepWarm(tee);
            setMode("game");
            void refreshSeat();
          });
        }
      }
      schedule();
    };
    feed.onError = () => text(f("status"), "Reconnecting to the table…");
    feeds.set(id, feed);
    feed.start();
  }
  // Your seat, read as often as the table while a round is live, so a sell knows what you hold.
  const seatLoop = async () => {
    if (seated) await refreshSeat();
    const live = !!seated && feeds.get(seated.id)?.view?.table.status === LIVE;
    window.setTimeout(seatLoop, live ? 300 : 800);
  };
  void seatLoop();
  setInterval(schedule, 250);
  new ResizeObserver(() => schedule()).observe(el("board"));

  el("sit").addEventListener("click", () => {
    if (seated) setMode("game");
    else void sit(focus); // the table on screen first
  });
  el("again").addEventListener("click", () => {
    lastPlayed = null;
    void sit(focus);
  });
  f("more-rounds")?.addEventListener("click", () => {
    allRounds = true;
    showRounds();
  });
  document.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button");
    if (!b) return;
    if (b.dataset.buy) void trade("buy", BigInt(b.dataset.buy));
    else if (b.dataset.sell) void trade("sell", b.dataset.sell as "half" | "all");
    else if (b.dataset.watch) {
      focus = Number(b.dataset.watch);
      pinned = true;
      if (!seated) setMode("intro");
      el("top").scrollIntoView({ behavior: reduced() ? "auto" : "smooth" });
      schedule();
    } else if (b.dataset.sit) void sit(Number(b.dataset.sit));
  });
  document.addEventListener("keydown", (e) => {
    if (mode !== "game" || e.metaKey || e.ctrlKey || e.altKey) return;
    if ((e.target as HTMLElement).closest("input, textarea, select")) return;
    const k = e.key.toLowerCase();
    const map: Record<string, () => void> = {
      "1": () => trade("buy", 100_000_000n),
      "2": () => trade("buy", 250_000_000n),
      "3": () => trade("buy", 500_000_000n),
      h: () => trade("sell", "half"),
      s: () => trade("sell", "all"),
    };
    if (map[k]) {
      e.preventDefault();
      map[k]();
    }
  });

  const w = wallet.publicKey.toBase58();
  const line = f("wallet-line");
  if (line) line.innerHTML = `Your browser wallet on devnet is <a href="${explorerAddress(w)}" target="_blank" rel="noopener">${short(w)}</a>. Prizes land there.`;
  const code = f("code-line");
  if (code) code.innerHTML = REPO_URL ? `Code: <a href="${REPO_URL}" target="_blank" rel="noopener">${REPO_URL.replace(/^https?:\/\//, "")}</a>` : "";
  void loadData();
  render();
}
