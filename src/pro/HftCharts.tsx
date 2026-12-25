// A deployed bot as a chart window, as a trading terminal lays out eight charts at once:
// candles on a classic grid with the price scale on the right and the time underneath, a crosshair
// that reads out each candle, the last price on the scale, every entry, exit and the open position
// drawn on the candles; and underneath, the full width of the chart, the open position with its profit
// and R:R, then the bot's record. Every colour is a variable of the terminal's theme: changing the theme
// repaints the windows. Plain SVG, fed by the desk every second while the window is on screen.
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { HftChart } from "../desktop/bridge";
import { useChartWidth } from "./charts";
import { useLivePrice } from "./livePrices";

const f = (x: number | null | undefined, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : x.toFixed(d));
/** a t-statistic: past 99 it says nothing more (a near-constant result) */
const tf = (x: number | null | undefined) => (x !== null && x !== undefined && Number.isFinite(x) && Math.abs(x) > 99 ? (x > 0 ? "> 99" : "< −99") : f(x, 2));
const pc = (x: number | null | undefined, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${(x * 100).toFixed(d)}%`);
const two = (n: number) => String(n).padStart(2, "0");
const hm = (t: number) => {
  const d = new Date(t);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
};
const hms = (t: number) => `${hm(t)}:${two(new Date(t).getSeconds())}`;
const money = (v: number) => `${v < 0 ? "−" : v > 0 ? "+" : ""}$${Math.abs(v).toFixed(2)}`;
const signed = (v: number | null | undefined, d = 1) => (v !== null && v !== undefined && Number.isFinite(v) ? `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(d)}` : "—");
const tone = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) || v === 0 ? "" : v > 0 ? "up" : "down");
const priceFmt = (v: number) => (v >= 10000 ? v.toFixed(0) : v >= 1000 ? v.toFixed(1) : v >= 10 ? v.toFixed(2) : v.toPrecision(5));
/** the live price: a digit more than the scale, so that each move of it shows */
const liveFmt = (v: number) => (v >= 1000 ? v.toFixed(1) : v >= 10 ? v.toFixed(3) : v.toPrecision(5));
/** a level's label: just right of the entry, or against the price scale when the entry is near it */
const labelAt = (xa: number, PW: number) => (xa > PW - 130 ? { x: PW - 4, textAnchor: "end" as const } : { x: Math.max(4, xa + 4) });

/** the stop's state: the first stop, at the entry, or locking x R of profit */
function stopWord(p: NonNullable<HftChart["pos"]>) {
  const r0 = p.stop0 !== undefined && p.stop !== undefined ? Math.abs(p.entry - p.stop0) : 0;
  const kept = r0 > 0 && p.stop !== undefined ? ((p.stop - p.entry) * p.dir) / r0 : 0;
  if (kept > 0.005) return `LOCK +${kept.toFixed(2)}R`;
  if (r0 > 0 && Math.abs(kept) <= 0.005) return "BREAKEVEN";
  // brought closer because the bot has kept profit on another coin (electron/forge/book.mjs)
  if (kept > -0.985) return `STOP −${Math.abs(kept).toFixed(2)}R`;
  return "STOP";
}
const isStop = (p: NonNullable<HftChart["pos"]>) => stopWord(p).startsWith("STOP");
/** what the position manager (electron/forge/sim.mjs PM) is doing with the trade */
const stopTip = (p: NonNullable<HftChart["pos"]>) => `Best run ${signed(p.peak ?? 0, 2)}R. Profit is locked from +0.75R, tighter when the move fades or the target nears; the bot's other coins then get less room.`;
const TREND = { with: ["With it", ""], weak: ["Weakening", ""], gone: ["Gone", "down"] } as const;
const SIGN = { day: "price is past the day's average", push: "the last 4 hours moved against it", tired: "price slipped behind its 4-hour average" } as Record<string, string>;
const trendTip = (g: NonNullable<NonNullable<HftChart["pos"]>["gauge"]>) => `${g.signs.length ? g.signs.map((x) => SIGN[x] ?? x).join("; ") : "Nothing against the trade"}. When the trend is gone, profit is banked and an old loser is cut.`;
const barName = (ms: number) => (ms >= 3_600_000 && ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`);

/** the time to the candle's close, as a clock */
const countdown = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}` : `${two(Math.floor(s / 60))}:${two(s % 60)}`;
};

/** a round step for a scale: 1, 2 or 5 × a power of ten */
function niceStep(range: number, n: number) {
  const raw = range / Math.max(1, n);
  const p = 10 ** Math.floor(Math.log10(raw || 1));
  const m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}
const TIME_STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14_400, 21_600, 43_200].map((s) => s * 1000);

/** true while the element is on screen (so windows scrolled away do not ask the desk for data) */
function useOnScreen<T extends Element>() {
  const ref = useRef<T>(null);
  const [on, setOn] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(([e]) => setOn(e.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return [ref, on] as const;
}

/** the candle timeframes a bot's chart offers (minutes) */
export const CHART_TFS = [1, 5, 15, 30, 60];

/** where a window's chart data comes from (the Bot Forge); `tf` asks for candles of that timeframe (minutes) */
export type ChartSource = (id: string, minutes: number, coin?: string, tf?: number) => Promise<HftChart>;

/** the desk's chart data for one bot while on screen: every second on a timeframe (the forming candle moves live), else every five */
export function useHftChart(id: string, minutes: number, on: boolean, source?: ChartSource, coin?: string, tf?: number) {
  const [ch, setCh] = useState<HftChart | null>(null);
  useEffect(() => {
    const get = source;
    if (!get || !on) return;
    let live = true;
    let asked = 0; // when the request under way went out (0: none)
    const pull = () => {
      // one at a time — but an answer that never comes must not stop the chart for good
      if ((asked && Date.now() - asked < 8000) || (typeof document !== "undefined" && document.hidden)) return;
      const mine = (asked = Date.now());
      void get(id, minutes, coin, tf)
        .then((v) => live && setCh(v))
        .catch(() => undefined)
        .finally(() => {
          if (asked === mine) asked = 0;
        });
    };
    pull();
    const t = setInterval(pull, tf ? 1000 : 5000);
    document.addEventListener("visibilitychange", pull);
    return () => {
      live = false;
      clearInterval(t);
      document.removeEventListener("visibilitychange", pull);
    };
  }, [id, minutes, on, source, coin, tf]);
  return ch;
}

type Bar = [number, number, number, number, number];

/** candles from the desk; from the price line when the desk sent none */
function barsOf(ch: HftChart): { bars: Bar[]; ms: number } {
  if (ch.bars?.length) return { bars: ch.bars, ms: ch.barMs ?? 60_000 };
  const ms = Math.max(1000, Math.round((ch.now - ch.from) / 60 / 1000) * 1000);
  const bars: Bar[] = [];
  for (const [t, v] of ch.prices) {
    const k = Math.floor(t / ms) * ms;
    const b = bars[bars.length - 1];
    if (b && b[0] === k) {
      b[2] = Math.max(b[2], v);
      b[3] = Math.min(b[3], v);
      b[4] = v;
    } else bars.push([k, b ? b[4] : v, Math.max(v, b ? b[4] : v), Math.min(v, b ? b[4] : v), v]);
  }
  return { bars, ms };
}

/**
 * The candle still being made, the price line and its tag: drawn apart from the rest, so that they can follow the
 * price several times a second while the closed candles are left alone.
 */
function FormingCandle({ ch, bar, cx, bw, y, PW, R, H, T, B }: { ch: HftChart; bar: Bar; cx: number; bw: number; y: (v: number) => number; PW: number; R: number; H: number; T: number; B: number }) {
  const live = useLivePrice(ch.unit === "R" ? ch.coin : undefined);
  const [t, o, h0, l0, c0] = bar;
  const c = live ?? c0;
  // the furthest it has been since the last full read: of this coin's candle, not of the one shown before it
  const far = useRef({ k: "", h: -Infinity, l: Infinity });
  const k = `${ch.id}|${ch.coin}|${ch.tf ?? ""}|${t}`;
  if (far.current.k !== k) far.current = { k, h: -Infinity, l: Infinity };
  far.current.h = Math.max(far.current.h, h0, c);
  far.current.l = Math.min(far.current.l, l0, c);
  const inside = (v: number) => Math.max(T, Math.min(H - B, y(v)));
  const up = c >= o;
  const top = inside(Math.max(o, c));
  const bh = Math.max(1.5, inside(Math.min(o, c)) - top);
  const hy = inside(far.current.h);
  const lyy = inside(far.current.l);
  const ly = Math.min(H - B - 20, Math.max(T + 9, y(c)));
  // the way of the last move: the tag takes its colour
  const was = useRef({ v: c, up });
  if (was.current.v !== c) was.current = { v: c, up: c > was.current.v };
  const dir = was.current.up ? "up" : "down";
  return (
    <>
      <g key={t} className={`hft-forming ${up ? "hft-c-up" : "hft-c-dn"}`} data-hft-forming>
        <rect className="wick" x={cx - 0.5} width={1} style={{ y: `${hy}px`, height: `${Math.max(0, top - hy)}px` } as CSSProperties} />
        <rect className="wick" x={cx - 0.5} width={1} style={{ y: `${top + bh}px`, height: `${Math.max(0, lyy - top - bh)}px` } as CSSProperties} />
        <rect x={cx - bw / 2} width={bw} style={{ y: `${top}px`, height: `${bh}px` } as CSSProperties} />
      </g>
      <g style={{ transform: `translateY(${inside(c)}px)` }}>
        <line x1={0} x2={PW} y1={0} y2={0} className={`hft-lastline ${up ? "up" : "down"}`} />
      </g>
      <g className={`hft-last ${dir}`} style={{ transform: `translateY(${ly}px)` }} data-hft-last>
        <rect x={PW + 1} y={-9} width={R - 2} height={ch.left !== undefined ? 30 : 18} rx={2} />
        <text x={PW + 5} y={4} className="px">
          {liveFmt(c)}
        </text>
        {ch.left !== undefined && (
          <text x={PW + 5} y={16} className="left">
            {countdown(ch.left)}
          </text>
        )}
      </g>
    </>
  );
}

/** the candles with the strategy's trades: ▲ a long entry, ▼ a short entry, ● the exit; a crosshair reads out each candle */
export function CandleChart({ ch, height }: { ch: HftChart; height?: number }) {
  const [ref, W0] = useChartWidth(420);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const W = Math.max(200, W0);
  const H = height ?? Math.round(Math.min(236, Math.max(168, W * 0.5)));
  const R = 58; // the price scale on the right
  const T = 22; // room for the legend
  const B = 16; // the time scale underneath
  const PW = W - R;
  const { bars, ms } = barsOf(ch);
  // the scale is the candles': a level far from them is marked at the edge, not allowed to squash them flat
  const bodies = bars.flatMap((b) => [b[1], b[4]]).filter(Number.isFinite);
  const bTop = Math.max(...bodies);
  const bBot = Math.min(...bodies);
  const wick = Math.max((bTop - bBot) * 0.25, bTop * 5e-5);
  const ys = bars.flatMap((b) => [Math.min(b[2], bTop + wick), Math.max(b[3], bBot - wick)]).filter(Number.isFinite);
  if (ys.length) {
    const top = Math.max(...ys);
    const bot = Math.min(...ys);
    const room = Math.max((top - bot) * 0.3, top * 5e-5);
    for (const v of [...(ch.pos ? [ch.pos.entry, ch.pos.stop ?? NaN, ch.pos.target ?? NaN] : []), ...ch.rest.map((x) => x.px)]) if (v <= top + room && v >= bot - room) ys.push(v);
  }
  const inR = ch.unit === "R";
  if (!bars.length || !ys.length)
    return (
      <div className="hft-chart-empty" ref={ref} style={{ height: H }}>
        {ch.feed && ch.feed.state !== "open" ? `${ch.coin}: the live feed is ${ch.feed.state === "connecting" ? "connecting" : "down"}${ch.feed.error ? ` (${ch.feed.error.slice(0, 90)})` : ""} — its 1-minute candles are being fetched` : `${ch.coin}: the first prices are on their way…`}
      </div>
    );
  let lo = Math.min(...ys);
  let hi = Math.max(...ys);
  if (hi - lo < hi * 1e-5) {
    lo -= hi * 5e-5;
    hi += hi * 5e-5;
  }
  const pad = (hi - lo) * 0.08;
  lo -= pad;
  hi += pad;
  const y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  /** a level that is off the scale: at its edge, with an arrow */
  const yIn = (v: number) => Math.max(T + 4, Math.min(H - B - 4, y(v)));
  const off = (v: number) => (v > hi ? " ↑" : v < lo ? " ↓" : "");
  /** …and how far away it is: a level off the scale has no line, so it never looks as if price were at it */
  const away = (v: number) => (off(v) ? `${off(v)} ${(Math.abs(v / last - 1) * 100).toFixed(1)}% away` : "");
  const labelY = (v: number, under: boolean) => (yIn(v) < T + 14 ? yIn(v) + 11 : yIn(v) > H - B - 14 ? yIn(v) - 4 : yIn(v) + (under ? 11 : -3));
  const yInv = (py: number) => lo + (1 - (py - T) / (H - T - B)) * (hi - lo);
  const t0 = ch.from;
  const span = Math.max(1, ch.now - t0);
  const x = (t: number) => ((t - t0) / span) * PW;
  const slot = (ms / span) * PW;
  const bw = Math.max(1, Math.min(9, slot * 0.62));
  // the classic grid: round prices across, round times down
  const pStep = niceStep(hi - lo, Math.max(3, Math.round((H - T - B) / 34)));
  const pLines: number[] = [];
  for (let v = Math.ceil(lo / pStep) * pStep; v <= hi; v += pStep) pLines.push(v);
  const tStep = TIME_STEPS.find((s) => (s / span) * PW >= 64) ?? 43_200_000;
  const tLines: number[] = [];
  for (let t = Math.ceil(t0 / tStep) * tStep; t <= ch.now; t += tStep) tLines.push(t);
  const tLabel = tStep < 60_000 ? hms : hm;
  const lastBar = bars[bars.length - 1];
  const last = lastBar[4];
  const ly = Math.min(H - B - 20, Math.max(T + 9, y(last)));
  const tri = (cx: number, cy: number, dir: number) => (dir > 0 ? `M${cx},${cy + 3}l-5,8h10z` : `M${cx},${cy - 3}l-5,-8h10z`);
  const openBps = ch.pos ? ((last - ch.pos.entry) / ch.pos.entry) * ch.pos.dir * 1e4 : 0;
  // the crosshair's candle, or the last one
  const hb = hover ? (bars.find((b) => hover.x >= x(b[0]) && hover.x < x(b[0] + ms)) ?? (hover.x >= x(lastBar[0]) ? lastBar : null)) : null;
  const shown = hb ?? lastBar;
  const first = bars[0][1];
  const chg = first ? ((shown[4] - first) / first) * 100 : 0;
  const move = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    const py = ((e.clientY - r.top) / r.height) * H;
    setHover(px >= 0 && px <= PW && py >= T && py <= H - B ? { x: px, y: py } : null);
  };
  return (
    <div className="hft-chart" ref={ref}>
      <div className="hft-legend">
        <b>{ch.coin}</b>
        <span className="muted">
          {barName(ms)}
          {ch.botTf && ch.tf === ch.botTf ? <em> · bot TF</em> : ""}
        </span>
        <span>
          O <i>{priceFmt(shown[1])}</i>
        </span>
        <span>
          H <i>{priceFmt(shown[2])}</i>
        </span>
        <span>
          L <i>{priceFmt(shown[3])}</i>
        </span>
        <span>
          C <i>{priceFmt(shown[4])}</i>
        </span>
        <span className={tone(chg)}>{signed(chg, 2)}%</span>
        {hb && <span className="muted">{hms(hb[0])}</span>}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={`${ch.coin} candles with the strategy's trades`} onMouseMove={move} onMouseLeave={() => setHover(null)}>
        <rect x={0} y={0} width={PW} height={H - B} className="hft-plot" />
        {pLines.map((v) => (
          <g key={`p${v}`}>
            <line x1={0} x2={PW} y1={y(v)} y2={y(v)} className="hft-grid" />
            {(y(v) < ly - 16 || y(v) > ly + 30) && (
              <text x={PW + 6} y={y(v) + 3} className="hft-tick">
                {priceFmt(v)}
              </text>
            )}
          </g>
        ))}
        {tLines.map((t) => (
          <g key={`t${t}`}>
            <line x1={x(t)} x2={x(t)} y1={0} y2={H - B} className="hft-grid" />
            {x(t) > 14 && x(t) < PW - 14 && (
              <text x={x(t)} y={H - 4} className="hft-tick" textAnchor="middle">
                {tLabel(t)}
              </text>
            )}
          </g>
        ))}
        <line x1={0} x2={PW} y1={H - B} y2={H - B} className="hft-axis" />
        <line x1={PW} x2={PW} y1={0} y2={H - B} className="hft-axis" />
        {bars.slice(0, -1).map(([t, o, h, l, c]) => {
          const cx = x(t + ms / 2);
          const up = c >= o;
          const top = y(Math.max(o, c));
          const bh = Math.max(1, Math.abs(y(o) - y(c)));
          return (
            <g key={t} className={up ? "hft-c-up" : "hft-c-dn"}>
              <line x1={cx} x2={cx} y1={yIn(h)} y2={top} />
              <line x1={cx} x2={cx} y1={top + bh} y2={yIn(l)} />
              <rect x={cx - bw / 2} y={top} width={bw} height={bh} />
            </g>
          );
        })}
        <FormingCandle ch={ch} bar={lastBar} cx={x(lastBar[0] + ms / 2)} bw={bw} y={y} PW={PW} R={R} H={H} T={T} B={B} />
        {ch.rest.map((r, i) => (
          <g key={`r${i}`}>
            <line x1={0} x2={PW} y1={yIn(r.px)} y2={yIn(r.px)} className={r.dir > 0 ? "hft-s-long" : "hft-s-short"} strokeDasharray="4 3" />
            <text x={4} y={labelY(r.px, false)} className={`hft-tick ${r.dir > 0 ? "hft-f-long" : "hft-f-short"}`}>
              {r.dir > 0 ? "BUY LIMIT" : "SELL LIMIT"}
              {off(r.px)}
            </text>
          </g>
        ))}
        {ch.pos && (
          <g data-hft-open>
            <rect x={Math.max(0, x(ch.pos.at))} y={Math.min(yIn(ch.pos.entry), y(last))} width={Math.max(1, PW - Math.max(0, x(ch.pos.at)))} height={Math.max(1, Math.abs(y(last) - yIn(ch.pos.entry)))} className={openBps >= 0 ? "hft-f-win" : "hft-f-loss"} opacity={0.12} />
            <line x1={Math.max(0, x(ch.pos.at))} x2={PW} y1={yIn(ch.pos.entry)} y2={yIn(ch.pos.entry)} className={ch.pos.dir > 0 ? "hft-s-long" : "hft-s-short"} strokeWidth={1.3} />
            {ch.pos.stop !== undefined && Number.isFinite(ch.pos.stop) && (
              <g data-hft-stop>
                {!off(ch.pos.stop) && <line x1={Math.max(0, x(ch.pos.at))} x2={PW} y1={y(ch.pos.stop)} y2={y(ch.pos.stop)} className={isStop(ch.pos) ? "hft-s-loss" : "hft-s-win"} strokeDasharray="5 3" />}
                <text {...labelAt(x(ch.pos.at), PW)} y={labelY(ch.pos.stop, ch.pos.dir > 0)} className={`hft-tick ${isStop(ch.pos) ? "hft-f-loss" : "hft-f-win"}`}>
                  {stopWord(ch.pos)} {priceFmt(ch.pos.stop)}
                  {away(ch.pos.stop)}
                </text>
              </g>
            )}
            {ch.pos.target !== undefined && Number.isFinite(ch.pos.target) && (
              <g data-hft-target>
                {!off(ch.pos.target) && <line x1={Math.max(0, x(ch.pos.at))} x2={PW} y1={y(ch.pos.target)} y2={y(ch.pos.target)} className="hft-s-win" strokeDasharray="5 3" />}
                <text {...labelAt(x(ch.pos.at), PW)} y={labelY(ch.pos.target, ch.pos.dir < 0)} className="hft-tick hft-f-win">
                  TARGET {priceFmt(ch.pos.target)}
                  {away(ch.pos.target)}
                </text>
              </g>
            )}
          </g>
        )}
        {ch.trades.map((t, i) => {
          const xa = x(t.t0);
          return (
            <g key={i} data-hft-trade>
              <line x1={Math.max(0, xa)} y1={y(t.entry)} x2={x(t.t1)} y2={y(t.exit)} className={t.net > 0 ? "hft-s-win" : "hft-s-loss"} strokeDasharray="3 2" />
              {xa >= 0 && <path d={tri(xa, y(t.entry), t.dir)} className={t.dir > 0 ? "hft-f-long" : "hft-f-short"} />}
              <circle cx={x(t.t1)} cy={y(t.exit)} r={3.2} className={`hft-exit ${t.net > 0 ? "hft-f-win" : "hft-f-loss"}`}>
                <title>{`${t.dir > 0 ? "Long" : "Short"} ${hms(t.t0)} → ${hms(t.t1)}: ${priceFmt(t.entry)} → ${priceFmt(t.exit)}, ${inR && t.r !== undefined ? `${money(t.r * (ch.riskUsd ?? 0))} · ${signed(t.r, 2)} R${t.rr ? ` of 1:${f(t.rr, 1)}` : ""}${t.peak ? ` · best ${f(t.peak, 1)} R` : ""}` : `${f(t.net, 2)} bps`} (${t.why})`}</title>
              </circle>
            </g>
          );
        })}
        {ch.pos && <path d={tri(Math.max(0, x(ch.pos.at)), yIn(ch.pos.entry), ch.pos.dir)} className={ch.pos.dir > 0 ? "hft-f-long" : "hft-f-short"} />}
        {hover && (
          <g className="hft-cross" pointerEvents="none">
            <line x1={hover.x} x2={hover.x} y1={0} y2={H - B} />
            <line x1={0} x2={PW} y1={hover.y} y2={hover.y} />
            <rect x={PW + 1} y={hover.y - 7.5} width={R - 2} height={15} rx={2} className="hft-cross-bg" />
            <text x={PW + 6} y={hover.y + 3.5} className="hft-cross-fg">
              {priceFmt(yInv(hover.y))}
            </text>
            <rect x={Math.min(PW - 52, Math.max(0, hover.x - 26))} y={H - B + 1} width={52} height={15} rx={2} className="hft-cross-bg" />
            <text x={Math.min(PW - 26, Math.max(26, hover.x))} y={H - 4} textAnchor="middle" className="hft-cross-fg">
              {hms(t0 + (hover.x / PW) * span)}
            </text>
          </g>
        )}
      </svg>
    </div>
  );
}

/** the equity pane: the strategy's running net since it was deployed, bps, like an indicator window */
function EquityPane({ ch }: { ch: HftChart }) {
  const gid = `eq${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [ref, W0] = useChartWidth(420);
  const W = Math.max(200, W0);
  const H = Math.round(Math.min(72, Math.max(40, W * 0.13)));
  const R = 60;
  const PW = W - R;
  const pts = ch.curve;
  if (pts.length < 2)
    return (
      <div className="hft-eq" ref={ref}>
        <div className="hft-eq-label">Equity · {ch.unit === "R" ? "R" : "bps"}</div>
        <div className="hft-chart-empty small" style={{ height: H }}>
          The equity line starts with its first trades.
        </div>
      </div>
    );
  const vals = [0, ...pts.map((p) => p[1])];
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const pad = (hi - lo) * 0.15 || 1;
  const y = (v: number) => 3 + (1 - (v - lo + pad) / (hi - lo + 2 * pad)) * (H - 6);
  const t0 = pts[0][0];
  const t1 = pts[pts.length - 1][0];
  const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * PW;
  const line = [`M0,${y(0).toFixed(1)}`, ...pts.map(([t, v]) => `L${x(t).toFixed(1)},${y(v).toFixed(1)}`)].join("");
  const end = pts[pts.length - 1][1];
  // the line in the theme's own colour while it is ahead, the theme's sell colour while behind
  const cls = end >= 0 ? "eq" : "loss";
  const ly = Math.min(H - 8, Math.max(8, y(end)));
  return (
    <div className="hft-eq" ref={ref}>
      <div className="hft-eq-label">Equity · {ch.unit === "R" ? "R (results over the risk) since on paper" : "bps since deployed"}</div>
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label="Equity curve">
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" className={`hft-stop-${cls}`} stopOpacity={0.32} />
            <stop offset="100%" className={`hft-stop-${cls}`} stopOpacity={0.02} />
          </linearGradient>
        </defs>
        <rect x={0} y={0} width={PW} height={H} className="hft-plot" />
        <line x1={0} x2={PW} y1={y(0)} y2={y(0)} className="hft-grid strong" />
        <line x1={PW} x2={PW} y1={0} y2={H} className="hft-axis" />
        <path d={`${line}L${x(t1).toFixed(1)},${y(0).toFixed(1)}Z`} fill={`url(#${gid})`} />
        <path d={line} className={`hft-eqline hft-s-${cls}`} />
        <rect x={PW + 1} y={ly - 7.5} width={R - 2} height={15} rx={2} className={`hft-eqtag hft-s-${cls}`} />
        <text x={PW + 6} y={ly + 3.5} className={`hft-tick hft-f-${cls}`} fontWeight={700}>
          {signed(end, ch.unit === "R" ? 1 : 0)}
        </text>
      </svg>
    </div>
  );
}

/** one row of the figures under a chart: every row has the same four columns, so the numbers line up down the window */
type Fig = [string, ReactNode, string?];
function Figures({ rows, className = "" }: { rows: Fig[]; className?: string }) {
  return (
    <div className={`hft-fig ${className}`}>
      {rows.map(([k, v, c]) => (
        <div key={k}>
          <span>{k}</span>
          <b className={c ?? ""}>{v}</b>
        </div>
      ))}
    </div>
  );
}

/** the open position under the chart: its profit and its R:R, and where price is between the stop and the target */
function PositionStrip({ ch, last: read }: { ch: HftChart; last: number | null }) {
  const last = useLivePrice(ch.unit === "R" ? ch.coin : undefined) ?? read;
  const p = ch.pos;
  if (!p || last === null) {
    const rest = ch.rest[0];
    // between trades: how the last one on this chart ended, in the same place (the window keeps its shape)
    const t = ch.trades[ch.trades.length - 1];
    const inR = ch.unit === "R";
    const won = tone(t ? (inR ? t.r : t.net) : null);
    return (
      <div className="hft-now flat" data-hft-position>
        <div className="hft-now-top">
          <span className={`hft-now-side ${rest ? "rest" : ""}`}>{rest ? (rest.dir > 0 ? "BUY LIMIT" : "SELL LIMIT") : "FLAT"}</span>
          <span className="hft-now-at">{rest ? `resting at ${priceFmt(rest.px)}` : "waiting for a setup"}</span>
        </div>
        <Figures
          rows={[
            ["Last trade", !t ? "—" : inR && t.r !== undefined ? money(t.r * (ch.riskUsd ?? 0)) : `${signed(t.net, 1)} bps`, won],
            ["Result", t && inR && t.r !== undefined ? `${signed(t.r, 2)}R` : "—", won],
            ["R:R", t?.rr ? `1:${f(t.rr, 1)}` : "—"],
            ["Closed", t ? hm(t.t1) : "—"],
          ]}
        />
      </div>
    );
  }
  const move = (last - p.entry) * p.dir;
  // R is measured against the stop the trade opened with (not the moved one)
  const r0 = Math.abs(p.entry - (p.stop0 ?? p.stop ?? p.entry));
  const openR = r0 > 0 ? move / r0 : null;
  const rr = r0 > 0 && p.target !== undefined && Number.isFinite(p.target) ? Math.abs(p.target - p.entry) / r0 : null;
  const inR = ch.unit === "R" && openR !== null;
  const cls = tone(move);
  // the rail: −1 R (or the first stop) on the left, the target on the right
  const at = (v: number) => `${Math.max(0, Math.min(100, ((v + 1) / ((rr ?? 2) + 1)) * 100))}%`;
  const kept = r0 > 0 && p.stop !== undefined ? ((p.stop - p.entry) * p.dir) / r0 : -1;
  return (
    <div className={`hft-now ${cls}`} data-hft-position>
      <div className="hft-now-top">
        <span className={`hft-now-side ${p.dir > 0 ? "long" : "short"}`}>{`${p.live ? "LIVE " : ""}${p.dir > 0 ? "LONG" : "SHORT"}`}</span>
        <span className="hft-now-at">at {priceFmt(p.entry)}</span>
        {openR !== null && (
          <span className="hft-rail" title="the first stop · the entry · price now · the target">
            <i className="hft-rail-zero" style={{ left: at(0) }} />
            <i className={`hft-rail-fill ${cls}`} style={openR >= 0 ? { left: at(0), right: `calc(100% - ${at(openR)})` } : { left: at(openR), right: `calc(100% - ${at(0)})` }} />
            {kept > -0.99 && <i className="hft-rail-stop" style={{ left: at(kept) }} />}
            <i className={`hft-rail-now ${cls}`} style={{ left: at(openR) }} />
          </span>
        )}
        <span className={`hft-now-stop ${isStop(p) ? "" : "safe"}`} title={stopTip(p)}>
          {stopWord(p)}
        </span>
      </div>
      <Figures
        rows={[
          ["Open profit", inR ? money(openR! * (p.riskUsd ?? ch.riskUsd ?? 0)) : `${signed((move / p.entry) * 1e4, 1)} bps`, cls],
          ["Now", inR ? `${signed(openR, 2)}R` : "—", inR ? cls : ""],
          ["R:R", rr !== null ? `1:${f(rr, 1)}` : "—"],
          p.gauge
            ? ["Trend", <i title={trendTip(p.gauge)} data-hft-gauge>{TREND[p.gauge.trend]?.[0] ?? "—"}</i>, TREND[p.gauge.trend]?.[1] ?? ""]
            : ["Stop", p.stop !== undefined && Number.isFinite(p.stop) ? priceFmt(p.stop) : "—"],
        ]}
      />
    </div>
  );
}

/** the bot's record under the chart, in the same four columns */
export function RecordPanel({ ch, note }: { ch: HftChart; note?: ReactNode }) {
  const L = ch.life;
  const inR = ch.unit === "R";
  const sumR = L.sumR ?? 0;
  const none = !L.trades;
  const rows: Fig[] = [
    ...((inR
      ? [
          ["Profit", none ? "—" : money(sumR * (ch.riskUsd ?? 0)), tone(sumR)],
          ["Net R", none ? "—" : signed(sumR, 1), tone(sumR)],
          ["Avg R:R", L.avgRR ? `1:${f(L.avgRR, 1)}` : "—"],
          ["Avg R", signed(L.avgR, 2), tone(L.avgR)],
        ]
      : [
          ["Net", none ? "—" : money((L.netBps / 1e4) * ch.orderUsd), tone(L.netBps)],
          ["Avg bps", signed(L.avgNet, 2), tone(L.avgNet)],
          ["t-stat", tf(L.t)],
          ["A day", f(L.perDay, 1)],
        ]) as Fig[]),
    ["Win rate", pc(L.winRate, 0), none ? "" : L.winRate >= 0.5 ? "up" : "down"],
    ["Profit factor", L.pf === Infinity ? "∞" : f(L.pf, 2), none ? "" : L.pf >= 1 ? "up" : "down"],
    ["Trades", L.trades.toLocaleString("en-US")],
    [
      "Won / lost",
      <>
        <i className="up">{L.wins.toLocaleString("en-US")}</i> / <i className="down">{L.losses.toLocaleString("en-US")}</i>
      </>,
    ],
  ];
  return (
    <div className="hft-rec" data-hft-record title={inR ? `$${ch.riskUsd ?? 0} risk a trade (1 R), after fees` : `$${ch.orderUsd} a trade, after fees`}>
      <Figures rows={rows} />
      {note}
    </div>
  );
}

/** the window's body: its toolbar, the candles the full width, and under them the position and the record; `overlay` covers the chart (the strategy's details) */
const winName = (m: number) => (m < 60 ? `${m}m` : m < 1440 ? `${m / 60}h` : `${m / 1440}d`);

export function StrategyCharts({ id, note, overlay, source, windows = [5, 15, 30, 60], start = 15, coins, equity = true, tfs, tf0 }: { id: string; note?: ReactNode; overlay?: ReactNode; source?: ChartSource; windows?: number[]; start?: number; coins?: string[]; /** the equity pane under the candles (off where a bot gets one chart only) */ equity?: boolean; /** candle timeframes (minutes) instead of windows; `tf0` the bot's own, shown first */ tfs?: number[]; tf0?: number | null }) {
  const [ref, on] = useOnScreen<HTMLDivElement>();
  const [minutes, setMinutes] = useState(start);
  const ownTf = tfs && tf0 && tfs.includes(tf0) ? tf0 : tfs?.[1] ?? tfs?.[0];
  const [tfPick, setTf] = useState<number | undefined>(undefined);
  const tfNow = tfs ? (tfPick ?? ownTf) : undefined;
  // a bot trading several coins: the coin to show (none chosen: the one with a position, else its latest)
  const [coin, setCoin] = useState<string | undefined>(undefined);
  const ch = useHftChart(id, tfNow ? tfNow * 60 : minutes, on, source, coin, tfNow);
  const last = ch?.bars?.length ? ch.bars[ch.bars.length - 1][4] : ch?.prices.length ? ch.prices[ch.prices.length - 1][1] : null;
  // the feed's pulse: alive while prints keep coming, else how long it has been quiet
  const quiet = ch?.tickAge ?? null;
  const down = !!ch?.feed && ch.feed.state !== "open";
  // the stream is down: prices once a second from the exchange's price list, its minutes from its candles
  const behind = down && quiet !== null && quiet < 20_000;
  const pulse = !ch ? "" : behind ? "live" : quiet === null ? (down ? "off" : "on") : quiet < 20_000 ? "live" : quiet < 90_000 && !down ? "on" : "off";
  const pulseWord = behind ? "LIVE 1S" : pulse === "live" ? "LIVE" : down ? (ch?.feed?.state === "connecting" ? "CONNECTING" : ch?.feed?.state === "off" ? "OFF" : "NO FEED") : quiet !== null && quiet >= 90_000 ? `QUIET ${Math.round(quiet / 60_000)}M` : "OPEN";
  const coinList = coins ?? ch?.coins ?? [];
  return (
    <div className="hft-win-body stacked" ref={ref} data-hft-charts>
      <div className="hft-win-main">
        <div className={`hft-win-tool ${windows.length > 5 ? "many" : ""}`}>
          {tfs
            ? tfs.map((m) => (
                <button key={m} className={`hft-tf ${m === tfNow ? "active" : ""} ${m === tf0 ? "own" : ""}`} onClick={() => setTf(m)} title={m === tf0 ? `${winName(m)} candles — the timeframe this bot trades` : `${winName(m)} candles`}>
                  {winName(m)}
                </button>
              ))
            : windows.map((m) => (
                <button key={m} className={`hft-tf ${m === minutes ? "active" : ""}`} onClick={() => setMinutes(m)} title={`the last ${winName(m)}`}>
                  {winName(m)}
                </button>
              ))}
          {coinList.length > 1 && (
            <select className="hft-coin-pick" value={coin ?? ""} onChange={(e) => setCoin(e.target.value || undefined)} title="the coin shown (the bot trades them all)" data-forge-coin>
              <option value="">{ch?.coin ? `${ch.coin} · auto` : "auto"}</option>
              {coinList.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          )}
          {ch?.source === "minute" && ch.unit !== "R" && (
            <span className="hft-src-note" title={ch.feed?.error ?? ""}>
              1-min · feed {ch.feed?.state === "open" ? "quiet" : (ch.feed?.state ?? "off")}
            </span>
          )}
          <span className="grow" />
          {ch && (
            <span className={`hft-pulse ${pulse}`} title={down ? `${behind ? "Prices once a second and finished minutes from Hyperliquid's own candles, until its live stream connects" : "No answer from Hyperliquid: the price shown is the last one known"}${ch.feed?.error ? ` (${ch.feed.error.slice(0, 160)})` : ""}` : "Hyperliquid's live trades"} data-hft-pulse>
              <i />
              <em>{pulseWord}</em>
            </span>
          )}
        </div>
        {ch ? <CandleChart ch={ch} /> : <div className="hft-chart-empty" style={{ height: 200 }}>Loading…</div>}
        {ch && equity && <EquityPane ch={ch} />}
        {overlay && <div className="hft-overlay">{overlay}</div>}
      </div>
      {ch ? (
        <div className="hft-foot">
          <PositionStrip ch={ch} last={last} />
          <RecordPanel ch={ch} note={note} />
        </div>
      ) : (
        <div className="hft-foot">{note}</div>
      )}
    </div>
  );
}
