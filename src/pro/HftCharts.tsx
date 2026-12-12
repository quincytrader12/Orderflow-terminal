// A deployed HFT strategy, drawn: on the left the price it trades with every entry, exit and the
// position it holds now; on the right its record — the equity curve, profit factor, trades, wins,
// losses and win rate. Plain SVG, fed by the desk every two seconds while the card is on screen.
import { useEffect, useRef, useState } from "react";
import { desktop, type HftChart } from "../desktop/bridge";
import { useChartWidth } from "./charts";

const f = (x: number | null | undefined, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : x.toFixed(d));
/** a t-statistic: past 99 it says nothing more (a near-constant result) */
const tf = (x: number | null | undefined) => (x !== null && x !== undefined && Number.isFinite(x) && Math.abs(x) > 99 ? (x > 0 ? "> 99" : "< −99") : f(x, 1));
const pc = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${(x * 100).toFixed(0)}%`);
const hm = (t: number) => new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
const money = (v: number) => `${v < 0 ? "−" : v > 0 ? "+" : ""}$${Math.abs(v).toFixed(2)}`;
const UP = "#2ecc71";
const DOWN = "#e74c3c";

/** true while the element is on screen (so cards scrolled away do not ask the desk for data) */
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

/** the desk's chart data for one strategy, every two seconds while on screen */
export function useHftChart(id: string, minutes: number, on: boolean) {
  const [ch, setCh] = useState<HftChart | null>(null);
  useEffect(() => {
    const api = desktop?.hft;
    if (!api?.chart || !on) return;
    let live = true;
    const pull = () => void api.chart(id, minutes).then((v) => live && setCh(v)).catch(() => undefined);
    pull();
    const t = setInterval(pull, 3000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [id, minutes, on]);
  return ch;
}

const priceFmt = (v: number) => (v >= 1000 ? v.toFixed(1) : v >= 10 ? v.toFixed(2) : v.toPrecision(5));

/** the price with the strategy's trades: ▲ a long entry, ▼ a short entry, ● the exit (green won, red lost) */
export function PriceTrades({ ch, height = 200 }: { ch: HftChart; height?: number }) {
  const [ref, W0] = useChartWidth(420);
  const W = Math.max(200, W0);
  const H = height;
  const R = 56; // the price scale on the right
  const pts = ch.prices;
  const ys = [...pts.map((p) => p[1]), ...ch.trades.flatMap((t) => [t.entry, t.exit]), ...(ch.pos ? [ch.pos.entry] : []), ...ch.rest.map((r) => r.px)].filter(Number.isFinite);
  if (pts.length < 2 || !ys.length)
    return (
      <div className="hft-chart-empty" ref={ref}>
        {ch.feed && ch.feed.state !== "open" ? `${ch.coin}: the live feed is ${ch.feed.state === "connecting" ? "connecting" : "down"}${ch.feed.error ? ` (${ch.feed.error.slice(0, 120)})` : ""} — its 1-minute prices are being fetched` : `${ch.coin}: the first prices are on their way…`}
      </div>
    );
  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  const pad = (hi - lo) * 0.1 || hi * 0.0005;
  const y = (v: number) => 8 + (1 - (v - lo + pad) / (hi - lo + 2 * pad)) * (H - 26);
  const t0 = ch.from;
  const x = (t: number) => ((t - t0) / Math.max(1, ch.now - t0)) * (W - R);
  const line = pts.map(([t, v], i) => `${i ? "L" : "M"}${x(t).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const last = pts[pts.length - 1][1];
  const ticks = [lo, (lo + hi) / 2, hi];
  const tri = (cx: number, cy: number, dir: number) => (dir > 0 ? `M${cx},${cy - 6}L${cx - 5},${cy + 3}L${cx + 5},${cy + 3}Z` : `M${cx},${cy + 6}L${cx - 5},${cy - 3}L${cx + 5},${cy - 3}Z`);
  const openBps = ch.pos ? ((last - ch.pos.entry) / ch.pos.entry) * ch.pos.dir * 1e4 : 0;
  return (
    <div className="hft-chart" ref={ref}>
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={`${ch.coin} price with the strategy's trades`}>
        {ticks.map((v, i) => (
          <g key={i}>
            <line x1={0} x2={W - R} y1={y(v)} y2={y(v)} className="pro-grid" />
            <text x={W - R + 4} y={y(v) + 3} className="pro-tick">
              {priceFmt(v)}
            </text>
          </g>
        ))}
        {[0, 0.5, 1].map((k, i) => (
          <text key={i} x={Math.min(W - R - 30, Math.max(0, k * (W - R) - (k ? 30 : 0)))} y={H - 4} className="pro-tick">
            {hm(t0 + k * (ch.now - t0))}
          </text>
        ))}
        <path d={line} fill="none" stroke="var(--text-dim, #9aa4b2)" strokeWidth={1.2} vectorEffect="non-scaling-stroke" />
        {ch.rest.map((r, i) => (
          <line key={`r${i}`} x1={0} x2={W - R} y1={y(r.px)} y2={y(r.px)} stroke={r.dir > 0 ? UP : DOWN} strokeDasharray="2 3" opacity={0.7} />
        ))}
        {ch.trades.map((t, i) => {
          const c = t.net > 0 ? UP : DOWN;
          const xa = Math.max(0, x(t.t0));
          return (
            <g key={i} data-hft-trade>
              <line x1={xa} y1={y(t.entry)} x2={x(t.t1)} y2={y(t.exit)} stroke={c} strokeDasharray="3 2" strokeWidth={1} />
              {x(t.t0) >= 0 && <path d={tri(xa, y(t.entry), t.dir)} fill={t.dir > 0 ? UP : DOWN} />}
              <circle cx={x(t.t1)} cy={y(t.exit)} r={3.2} fill={c} stroke="var(--bg, #000)" strokeWidth={0.8}>
                <title>
                  {`${t.dir > 0 ? "Long" : "Short"} ${hm(t.t0)} → ${hm(t.t1)}: ${priceFmt(t.entry)} → ${priceFmt(t.exit)}, ${f(t.net, 2)} bps (${t.why})`}
                </title>
              </circle>
            </g>
          );
        })}
        {ch.pos && (
          <g data-hft-open>
            <rect x={Math.max(0, x(ch.pos.at))} y={Math.min(y(ch.pos.entry), y(last))} width={Math.max(1, W - R - Math.max(0, x(ch.pos.at)))} height={Math.max(1, Math.abs(y(last) - y(ch.pos.entry)))} fill={openBps >= 0 ? UP : DOWN} opacity={0.14} />
            <line x1={Math.max(0, x(ch.pos.at))} x2={W - R} y1={y(ch.pos.entry)} y2={y(ch.pos.entry)} stroke={ch.pos.dir > 0 ? UP : DOWN} strokeWidth={1.4} />
            <path d={tri(Math.max(0, x(ch.pos.at)), y(ch.pos.entry), ch.pos.dir)} fill={ch.pos.dir > 0 ? UP : DOWN} />
          </g>
        )}
        <circle cx={x(pts[pts.length - 1][0])} cy={y(last)} r={2.5} fill="var(--accent, #f5a623)" />
      </svg>
      <div className="hft-chart-legend">
        <span>
          <b style={{ color: UP }}>▲</b> long <b style={{ color: DOWN }}>▼</b> short · <b style={{ color: UP }}>●</b> won <b style={{ color: DOWN }}>●</b> lost
        </span>
        {ch.pos ? (
          <span className={openBps >= 0 ? "up" : "down"}>
            {ch.pos.dir > 0 ? "LONG" : "SHORT"} open at {priceFmt(ch.pos.entry)} · {f(openBps, 1)} bps
          </span>
        ) : (
          <span className="muted">{ch.rest.length ? `${ch.rest.length} resting order${ch.rest.length > 1 ? "s" : ""}` : "flat"}</span>
        )}
        <span className="muted">
          {ch.trades.length} trade{ch.trades.length === 1 ? "" : "s"} in view
        </span>
        {ch.source === "minute" && <span className="muted" title={ch.feed?.error ?? ""}>1-minute prices (live feed {ch.feed?.state === "open" ? "quiet" : ch.feed?.state ?? "off"})</span>}
      </div>
    </div>
  );
}

/** the record: equity curve (bps, and dollars at the order size), profit factor, trades, wins, losses, win rate */
export function RecordPanel({ ch, height = 200 }: { ch: HftChart; height?: number }) {
  const [ref, W0] = useChartWidth(320);
  const W = Math.max(160, W0);
  const H = Math.round(height * 0.55);
  const L = ch.life;
  const pts = ch.curve;
  const usd = (bps: number) => (bps / 1e4) * ch.orderUsd;
  const vals = [0, ...pts.map((p) => p[1])];
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const pad = (hi - lo) * 0.1 || 1;
  const R = 50;
  const y = (v: number) => 4 + (1 - (v - lo + pad) / (hi - lo + 2 * pad)) * (H - 10);
  const t0 = pts.length ? pts[0][0] : 0;
  const t1 = pts.length ? pts[pts.length - 1][0] : 1;
  const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * (W - R);
  const line = [`M0,${y(0).toFixed(1)}`, ...pts.map(([t, v]) => `L${x(t).toFixed(1)},${y(v).toFixed(1)}`)].join("");
  const end = pts.length ? pts[pts.length - 1][1] : 0;
  const wins = L.wins;
  const losses = L.losses;
  const winW = L.trades ? (wins / L.trades) * 100 : 0;
  return (
    <div className="hft-record" ref={ref} data-hft-record>
      {pts.length < 2 ? (
        <div className="hft-chart-empty" style={{ height: H }}>
          The equity curve starts with its first trades.
        </div>
      ) : (
        <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label="Equity curve">
          <line x1={0} x2={W - R} y1={y(0)} y2={y(0)} className="pro-grid" />
          <path d={`${line}L${x(t1).toFixed(1)},${y(0).toFixed(1)}Z`} fill={end >= 0 ? UP : DOWN} opacity={0.12} />
          <path d={line} fill="none" stroke={end >= 0 ? UP : DOWN} strokeWidth={1.6} vectorEffect="non-scaling-stroke" />
          {y(0) - y(hi) > 12 && (
            <text x={W - R + 4} y={y(hi) + 3} className="pro-tick">
              {f(hi, 0)}
            </text>
          )}
          <text x={W - R + 4} y={y(0) + 3} className="pro-tick">
            0 bps
          </text>
          {lo < 0 && y(lo) - y(0) > 12 && (
            <text x={W - R + 4} y={y(lo) + 3} className="pro-tick">
              {f(lo, 0)}
            </text>
          )}
        </svg>
      )}
      <div className="hft-tiles">
        <div>
          <span>Profit factor</span>
          <b className={L.pf >= 1 ? "up" : L.pf < 1 ? "down" : ""}>{L.pf === Infinity ? "∞" : f(L.pf, 2)}</b>
        </div>
        <div>
          <span>Trades</span>
          <b>{L.trades.toLocaleString("en-US")}</b>
        </div>
        <div>
          <span>Win rate</span>
          <b>{pc(L.winRate)}</b>
        </div>
        <div>
          <span>Net</span>
          <b className={L.netBps > 0 ? "up" : L.netBps < 0 ? "down" : ""}>
            {f(L.netBps, 0)} bps · {money(usd(L.netBps))}
          </b>
        </div>
        <div>
          <span>Per trade</span>
          <b className={L.avgNet > 0 ? "up" : L.avgNet < 0 ? "down" : ""}>{f(L.avgNet, 2)} bps</b>
        </div>
        <div>
          <span>t</span>
          <b>{tf(L.t)}</b>
        </div>
      </div>
      <div className="hft-wl" title={`${wins} won, ${losses} lost`}>
        <span className="hft-wl-bar">
          <span style={{ width: `${winW}%`, background: UP }} />
          <span style={{ width: `${L.trades ? 100 - winW : 0}%`, background: DOWN }} />
        </span>
        <span className="mono">
          <b className="up">{wins.toLocaleString("en-US")} won</b> · <b className="down">{losses.toLocaleString("en-US")} lost</b>
        </span>
      </div>
      <div className="muted hft-record-note">Every trade since it was deployed · dollars at ${ch.orderUsd} a trade, after fees</div>
    </div>
  );
}

/** both, side by side (or one above the other in a compact card), with the time window */
export function StrategyCharts({ id, compact = false }: { id: string; compact?: boolean }) {
  const [ref, on] = useOnScreen<HTMLDivElement>();
  const [minutes, setMinutes] = useState(15);
  const ch = useHftChart(id, minutes, on);
  return (
    <div className={`hft-charts ${compact ? "compact" : ""}`} ref={ref} data-hft-charts>
      <div className="hft-charts-col">
        <div className="hft-charts-head">
          <b>What it is doing</b>
          <span className="grow" />
          {[5, 15, 30, 60].map((m) => (
            <button key={m} className={`chip ${m === minutes ? "active" : ""}`} onClick={() => setMinutes(m)}>
              {m}m
            </button>
          ))}
        </div>
        {ch ? <PriceTrades ch={ch} height={compact ? 170 : 200} /> : <div className="hft-chart-empty">Loading…</div>}
      </div>
      <div className="hft-charts-col">
        <div className="hft-charts-head">
          <b>How it is doing</b>
        </div>
        {ch ? <RecordPanel ch={ch} height={compact ? 130 : 200} /> : <div className="hft-chart-empty">Loading…</div>}
      </div>
    </div>
  );
}
