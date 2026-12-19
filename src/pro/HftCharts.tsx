// A deployed bot as a chart window, as a trading terminal lays out eight charts at once:
// candles on a classic grid with the price scale on the right and the time underneath, a crosshair
// that reads out each candle, the last price on the scale, every entry, exit and the open position
// drawn on the candles; an equity pane underneath like an indicator window; and a data panel beside
// the chart — profit factor, win rate, trades, wins and losses, net, the average trade, t.
// Every colour is a variable of the terminal's theme: changing the theme repaints the windows.
// Plain SVG, fed by the desk every three seconds while the window is on screen.
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { HftChart } from "../desktop/bridge";
import { useChartWidth } from "./charts";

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
/** a level's label: just right of the entry, or against the price scale when the entry is near it */
const labelAt = (xa: number, PW: number) => (xa > PW - 130 ? { x: PW - 4, textAnchor: "end" as const } : { x: Math.max(4, xa + 4) });

/** the stop's state: the first stop, at breakeven, or the profit lock keeping x R */
function stopWord(p: NonNullable<HftChart["pos"]>) {
  const r0 = p.stop0 !== undefined && p.stop !== undefined ? Math.abs(p.entry - p.stop0) : 0;
  const kept = r0 > 0 && p.stop !== undefined ? ((p.stop - p.entry) * p.dir) / r0 : 0;
  if (p.locked && kept > 0.01) return `LOCK +${kept.toFixed(1)}R`;
  if (p.be || (r0 > 0 && Math.abs(kept) < 0.01)) return "BREAKEVEN";
  return "STOP";
}
const barName = (ms: number) => (ms >= 3_600_000 && ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`);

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
    let busy = false;
    const pull = () => {
      if (busy || (typeof document !== "undefined" && document.hidden)) return;
      busy = true;
      void get(id, minutes, coin, tf)
        .then((v) => live && setCh(v))
        .catch(() => undefined)
        .finally(() => (busy = false));
    };
    pull();
    const t = setInterval(pull, tf ? 1000 : 5000);
    return () => {
      live = false;
      clearInterval(t);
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

/** the candles with the strategy's trades: ▲ a long entry, ▼ a short entry, ● the exit; a crosshair reads out each candle */
export function CandleChart({ ch, height }: { ch: HftChart; height?: number }) {
  const [ref, W0] = useChartWidth(420);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const W = Math.max(200, W0);
  const H = height ?? Math.round(Math.min(340, Math.max(150, W * 0.62)));
  const R = 60; // the price scale on the right
  const T = 22; // room for the legend
  const B = 18; // the time scale underneath
  const PW = W - R;
  const { bars, ms } = barsOf(ch);
  const ys = [...bars.flatMap((b) => [b[2], b[3]]), ...ch.trades.flatMap((t) => [t.entry, t.exit]), ...(ch.pos ? [ch.pos.entry, ch.pos.stop ?? NaN, ch.pos.target ?? NaN] : []), ...ch.rest.map((r) => r.px)].filter(Number.isFinite);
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
  const yInv = (py: number) => lo + (1 - (py - T) / (H - T - B)) * (hi - lo);
  const t0 = ch.from;
  const span = Math.max(1, ch.now - t0);
  const x = (t: number) => ((t - t0) / span) * PW;
  const slot = (ms / span) * PW;
  const bw = Math.max(1, Math.min(14, slot * 0.62));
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
  const ly = Math.min(H - B - 8, Math.max(T + 7, y(last)));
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
        <span className="muted">{barName(ms)}{ch.botTf && ch.tf === ch.botTf ? " · bot TF" : ""}</span>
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
            {Math.abs(y(v) - ly) > 12 && (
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
              <text x={x(t)} y={H - 5} className="hft-tick" textAnchor="middle">
                {tLabel(t)}
              </text>
            )}
          </g>
        ))}
        <line x1={0} x2={PW} y1={H - B} y2={H - B} className="hft-axis" />
        <line x1={PW} x2={PW} y1={0} y2={H - B} className="hft-axis" />
        {bars.map(([t, o, h, l, c]) => {
          const cx = x(t + ms / 2);
          const up = c >= o;
          const top = y(Math.max(o, c));
          const bh = Math.max(1, Math.abs(y(o) - y(c)));
          return (
            <g key={t} className={up ? "hft-c-up" : "hft-c-dn"}>
              <line x1={cx} x2={cx} y1={y(h)} y2={top} />
              <line x1={cx} x2={cx} y1={top + bh} y2={y(l)} />
              <rect x={cx - bw / 2} y={top} width={bw} height={bh} />
            </g>
          );
        })}
        {ch.rest.map((r, i) => (
          <g key={`r${i}`}>
            <line x1={0} x2={PW} y1={y(r.px)} y2={y(r.px)} className={r.dir > 0 ? "hft-s-long" : "hft-s-short"} strokeDasharray="4 3" />
            <text x={4} y={y(r.px) - 3} className={`hft-tick ${r.dir > 0 ? "hft-f-long" : "hft-f-short"}`}>
              {r.dir > 0 ? "BUY LIMIT" : "SELL LIMIT"}
            </text>
          </g>
        ))}
        {ch.pos && (
          <g data-hft-open>
            <rect x={Math.max(0, x(ch.pos.at))} y={Math.min(y(ch.pos.entry), y(last))} width={Math.max(1, PW - Math.max(0, x(ch.pos.at)))} height={Math.max(1, Math.abs(y(last) - y(ch.pos.entry)))} className={openBps >= 0 ? "hft-f-win" : "hft-f-loss"} opacity={0.12} />
            <line x1={Math.max(0, x(ch.pos.at))} x2={PW} y1={y(ch.pos.entry)} y2={y(ch.pos.entry)} className={ch.pos.dir > 0 ? "hft-s-long" : "hft-s-short"} strokeWidth={1.3} />
            {ch.pos.stop !== undefined && Number.isFinite(ch.pos.stop) && (
              <g data-hft-stop>
                <line x1={Math.max(0, x(ch.pos.at))} x2={PW} y1={y(ch.pos.stop)} y2={y(ch.pos.stop)} className={ch.pos.locked || ch.pos.be ? "hft-s-win" : "hft-s-loss"} strokeDasharray="5 3" />
                <text {...labelAt(x(ch.pos.at), PW)} y={y(ch.pos.stop) + (ch.pos.dir > 0 ? 11 : -3)} className={`hft-tick ${ch.pos.locked || ch.pos.be ? "hft-f-win" : "hft-f-loss"}`}>
                  {stopWord(ch.pos)} {priceFmt(ch.pos.stop)}
                </text>
              </g>
            )}
            {ch.pos.target !== undefined && Number.isFinite(ch.pos.target) && (
              <g data-hft-target>
                <line x1={Math.max(0, x(ch.pos.at))} x2={PW} y1={y(ch.pos.target)} y2={y(ch.pos.target)} className="hft-s-win" strokeDasharray="5 3" />
                <text {...labelAt(x(ch.pos.at), PW)} y={y(ch.pos.target) + (ch.pos.dir > 0 ? -3 : 11)} className="hft-tick hft-f-win">
                  TARGET {priceFmt(ch.pos.target)}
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
        {ch.pos && <path d={tri(Math.max(0, x(ch.pos.at)), y(ch.pos.entry), ch.pos.dir)} className={ch.pos.dir > 0 ? "hft-f-long" : "hft-f-short"} />}
        {/* the last price across, and its tag on the scale */}
        <line x1={0} x2={PW} y1={y(last)} y2={y(last)} className="hft-lastline" />
        <rect x={PW + 1} y={ly - 7.5} width={R - 2} height={15} rx={2} className="hft-tag-bg" />
        <text x={PW + 6} y={ly + 3.5} className="hft-tag-fg">
          {priceFmt(last)}
        </text>
        {hover && (
          <g className="hft-cross" pointerEvents="none">
            <line x1={hover.x} x2={hover.x} y1={0} y2={H - B} />
            <line x1={0} x2={PW} y1={hover.y} y2={hover.y} />
            <rect x={PW + 1} y={hover.y - 7.5} width={R - 2} height={15} rx={2} className="hft-cross-bg" />
            <text x={PW + 6} y={hover.y + 3.5} className="hft-cross-fg">
              {priceFmt(yInv(hover.y))}
            </text>
            <rect x={Math.min(PW - 52, Math.max(0, hover.x - 26))} y={H - B + 1} width={52} height={15} rx={2} className="hft-cross-bg" />
            <text x={Math.min(PW - 26, Math.max(26, hover.x))} y={H - 5} textAnchor="middle" className="hft-cross-fg">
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

/** the data panel: profit factor, win rate, trades, wins and losses, net (dollars at the order size), the average trade, t */
export function RecordPanel({ ch, note }: { ch: HftChart; note?: ReactNode }) {
  const L = ch.life;
  const usd = (bps: number) => (bps / 1e4) * ch.orderUsd;
  const winW = L.trades ? (L.wins / L.trades) * 100 : 0;
  const inR = ch.unit === "R";
  const sumR = L.sumR ?? 0;
  const rows: [string, ReactNode, string][] = inR
    ? [
        ["Profit", money(sumR * (ch.riskUsd ?? 0)), tone(sumR)],
        ["Net R", signed(sumR, 1), tone(sumR)],
        ["Avg R:R", L.avgRR ? `1 : ${f(L.avgRR, 1)}` : "—", ""],
        ["Avg R", signed(L.avgR, 2), tone(L.avgR)],
        ["Win rate", pc(L.winRate), L.trades ? (L.winRate >= 0.5 ? "up" : "down") : ""],
        ["Profit factor", L.pf === Infinity ? "∞" : f(L.pf, 2), L.trades ? (L.pf >= 1 ? "up" : "down") : ""],
        ["Trades", L.trades.toLocaleString("en-US"), ""],
      ]
    : [
    ["Profit factor", L.pf === Infinity ? "∞" : f(L.pf, 2), L.trades ? (L.pf >= 1 ? "up" : "down") : ""],
    ["Win rate", pc(L.winRate), L.trades ? (L.winRate >= 0.5 ? "up" : "down") : ""],
    ["Trades", L.trades.toLocaleString("en-US"), ""],
    ["Net", money(usd(L.netBps)), tone(L.netBps)],
    ["Avg bps", signed(L.avgNet, 2), tone(L.avgNet)],
    ["t-stat", tf(L.t), ""],
  ];
  return (
    <div className="hft-side" data-hft-record>
      <div className="hft-side-rows">
        {rows.map(([k, v, c]) => (
          <div key={k}>
            <span>{k}</span>
            <b className={c}>{v}</b>
          </div>
        ))}
      </div>
      <div className="hft-wl" title={`${L.wins} won, ${L.losses} lost`}>
        <span className="hft-wl-bar">
          <span className="win" style={{ width: `${winW}%` }} />
          <span className="loss" style={{ width: `${L.trades ? 100 - winW : 0}%` }} />
        </span>
        <span className="hft-wl-n">
          <b className="up">{L.wins.toLocaleString("en-US")} won</b>
          <b className="down">{L.losses.toLocaleString("en-US")} lost</b>
        </span>
      </div>
      <div className="hft-side-foot">{inR ? `$${ch.riskUsd ?? 0} risk a trade (1 R) · after fees` : `$${ch.orderUsd} a trade · after fees`}</div>
      {note}
    </div>
  );
}

/** the window's body: its toolbar, the candles, the equity pane and the data panel; `overlay` covers the chart (the strategy's details) */
const winName = (m: number) => (m < 60 ? `${m}m` : m < 1440 ? `${m / 60}h` : `${m / 1440}d`);

export function StrategyCharts({ id, note, overlay, source, windows = [5, 15, 30, 60], start = 15, coins, equity = true, tfs, tf0 }: { id: string; note?: ReactNode; overlay?: ReactNode; source?: ChartSource; windows?: number[]; start?: number; coins?: string[]; /** the equity pane under the candles (off where a bot gets one chart only) */ equity?: boolean; /** candle timeframes (minutes) instead of windows; `tf0` the bot's own, shown first */ tfs?: number[]; tf0?: number | null }) {
  const [ref, on] = useOnScreen<HTMLDivElement>();
  const [minutes, setMinutes] = useState(start);
  const ownTf = tfs && tf0 && tfs.includes(tf0) ? tf0 : tfs?.[1] ?? tfs?.[0];
  const [tfPick, setTf] = useState<number | undefined>(undefined);
  const tfNow = tfs ? (tfPick ?? ownTf) : undefined;
  // a bot trading several coins: the coin to show (none chosen: the one with a position, else its latest)
  const [coin, setCoin] = useState<string | undefined>(undefined);
  const ch = useHftChart(id, tfNow ? tfNow * 100 : minutes, on, source, coin, tfNow);
  const last = ch?.bars?.length ? ch.bars[ch.bars.length - 1][4] : ch?.prices.length ? ch.prices[ch.prices.length - 1][1] : null;
  const openBps = ch?.pos && last !== null ? ((last - ch.pos.entry) / ch.pos.entry) * ch.pos.dir * 1e4 : 0;
  // R is measured against the stop the trade opened with (not the moved one)
  const r0 = ch?.pos ? Math.abs(ch.pos.entry - (ch.pos.stop0 ?? ch.pos.stop ?? ch.pos.entry)) : 0;
  const openR = ch?.pos && last !== null && r0 > 0 ? ((last - ch.pos.entry) * ch.pos.dir) / r0 : null;
  const posRR = ch?.pos && r0 > 0 && ch.pos.target !== undefined && Number.isFinite(ch.pos.target) ? Math.abs(ch.pos.target - ch.pos.entry) / r0 : null;
  const coinList = coins ?? ch?.coins ?? [];
  return (
    <div className="hft-win-body" ref={ref} data-hft-charts>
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
          {ch?.pos ? (
            <span className={`hft-pos-pill ${openBps >= 0 ? "up" : "down"}`}>
              {ch.pos.dir > 0 ? "LONG" : "SHORT"} {ch.unit === "R" && openR !== null ? `${money(openR * (ch.riskUsd ?? 0))} · ${signed(openR, 2)} R${posRR ? ` of 1:${f(posRR, 1)}` : ""}` : `${signed(openBps, 1)} bps`}
            </span>
          ) : ch?.rest.length ? (
            <span className="hft-pos-pill rest">{ch.rest.length} RESTING</span>
          ) : (
            <span className="hft-pos-pill flat">FLAT</span>
          )}
        </div>
        {ch ? <CandleChart ch={ch} /> : <div className="hft-chart-empty" style={{ height: 160 }}>Loading…</div>}
        {ch && equity && <EquityPane ch={ch} />}
        {overlay && <div className="hft-overlay">{overlay}</div>}
      </div>
      {ch ? <RecordPanel ch={ch} note={note} /> : <div className="hft-side">{note}</div>}
    </div>
  );
}
