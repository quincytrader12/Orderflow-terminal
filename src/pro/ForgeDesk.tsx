// The Bot Forge: bots built from Candle Range Theory, ICT (2022 model, Silver Bullet, Power of Three,
// OTE, breakers, iFVG, turtle soup, SMT), Smart Money Concepts and Daye's Quarterly Theory, bred on
// months of 1-minute history across a basket of coins, taken through an eight-step gauntlet (held-out
// data, steadiness, dearer costs, random bots at the same time of day, the pattern repeating out of sample, walk-forward + PBO + deflated Sharpe),
// then trained on paper on Hyperliquid's live minutes — the twelve strongest, on charts like the
// desk's. A bot whose paper record confirms its test is offered to you on Telegram; it goes live only
// when you set it live AND arm the Forge.
import { useCallback, useEffect, useMemo, useState } from "react";
import { desktop, type ForgeBot, type ForgeCand, type ForgeCfg, type ForgeGate, type ForgePattern, type ForgeWhen, type ForgeReport, type ForgeStats, type ForgeView, type HftChart } from "../desktop/bridge";
import { Popover } from "../ui/controls";
import { StrategyCharts, CHART_TFS, type ChartSource } from "./HftCharts";
import { MemGauge } from "./MemGauge";

const f = (x: number | null | undefined, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : x.toFixed(d));
const tf = (x: number | null | undefined) => (x !== null && x !== undefined && Number.isFinite(x) && Math.abs(x) > 99 ? (x > 0 ? "> 99" : "< −99") : f(x, 1));
const pc = (x: number | null | undefined, d = 0) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${(x * 100).toFixed(d)}%`);
const sR = (x: number | null | undefined, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(d)}`);
const pf = (x: number | null | undefined) => (x === Infinity ? "∞" : f(x, 2));
const tone = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "" : x > 0 ? "up" : x < 0 ? "down" : "");
const clock = (t: number) => new Date(t).toLocaleTimeString("en-GB", { hour12: false });
const ago = (t: number, now = Date.now()) => {
  if (!t) return "never";
  const s = Math.round((now - t) / 1000);
  return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};
const hold = (m: number | null | undefined) => (m === null || m === undefined || !Number.isFinite(m) ? "—" : m < 90 ? `${Math.round(m)}m` : `${(m / 60).toFixed(1)}h`);

export function useForge(): ForgeView | null {
  const [s, setS] = useState<ForgeView | null>(null);
  useEffect(() => {
    const api = desktop?.forge;
    if (!api) return;
    let live = true;
    let pending: ReturnType<typeof setTimeout> | null = null;
    const pull = () => void api.state().then((v) => live && v && setS(v)).catch(() => undefined);
    pull();
    // changes come in bursts (a generation, a re-tune): one pull a moment after
    const soon = () => {
      if (pending) return;
      pending = setTimeout(() => {
        pending = null;
        pull();
      }, 400);
    };
    const off1 = api.onChanged(soon);
    const off2 = api.onNote(soon);
    const t = setInterval(pull, 5000);
    return () => {
      live = false;
      off1();
      off2();
      clearInterval(t);
      if (pending) clearTimeout(pending);
    };
  }, []);
  return s;
}

const STYLE_WORD = { scalp: "Scalper", intraday: "Intraday" } as const;

export function ForgeDesk() {
  const s = useForge();
  const [sel, setSel] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [allCharts, setAllCharts] = useState(false);
  const api = desktop?.forge;
  const source = useCallback<ChartSource>((id, minutes, coin, tf) => api!.chart(id, minutes, coin, tf) as Promise<HftChart>, [api]);
  if (!api) return <div className="pro-empty">The Bot Forge runs in the desktop app.</div>;
  if (!s) return <div className="pro-empty">The Bot Forge starts about two minutes after the app — its candles, its breeder and its bots on paper.</div>;
  const act = (p: Promise<unknown>, done?: string) => {
    setBusy(true);
    setMsg("");
    p.then(() => done && setMsg(done))
      .catch((e) => setMsg(String(e?.message ?? e)))
      .finally(() => setBusy(false));
  };
  const stageIdx = (id: string) => s.stages.findIndex((x) => x.id === id);
  const stageName = (id: string) => s.stages.find((x) => x.id === id)?.word ?? id;
  const pick = s.cands.find((c) => c.id === sel) ?? null;
  const live = s.deployed.filter((d) => d.mode === "live");
  const loading = Object.values(s.history.coins).filter((h) => h.state === "loading").length;
  const b = s.breeder;
  const chartsN = s.cfg.chartsN ?? 12;
  return (
    <div className="hft forge" data-forge>
      <div className="hft-bar">
        <span className={`farm-dot ${b.on && !b.paused ? "on" : ""}`} />
        <div className="farm-title">
          <b className="desk-name">BOT FORGE</b>
          <span className="muted">
            {s.cfg.on === false
              ? "Off"
              : `${b.on ? `Breeder ${b.paused ? "waiting for memory" : b.pace === "gentle" ? "(gentle)" : b.pace === "full" ? "(full speed)" : "running"}: ${b.note || (b.stats.lastGen ? `${b.stats.gens.toLocaleString("en-US")} generations, ${b.stats.tested.toLocaleString("en-US")} bots tested` : "starting")}` : s.cfg.breed ? "Breeder starting" : "Breeder off"} · ${s.deployed.length} on paper${live.length ? ` · ${live.length} set live` : ""}${loading ? ` · loading candles (${loading})` : ""}`}
          </span>
        </div>
        <span className="grow" />
        <ForgeSettings s={s} busy={busy} onApply={(patch) => act(api.config(patch), "Settings saved.")} />
        {s.armed ? (
          <button className="btn hft-armed" disabled={busy} onClick={() => act(api.arm(false), "Disarmed.")} title="Bots set live send real orders. Click to disarm.">
            ● ARMED
          </button>
        ) : (
          <button
            className="btn"
            disabled={busy}
            data-forge-arm
            title={live.length ? "Send real orders for the bots you set live" : "Set at least one bot live first"}
            onClick={() => {
              if (!s.hasKey) return setMsg("Connect a Hyperliquid API wallet first (never the main wallet key).");
              if (!live.length) return setMsg("No bot is set live.");
              if (window.confirm(`Arm the Bot Forge?\n\nReal orders will be sent on Hyperliquid for: ${live.map((d) => d.name).join(", ")}.\n\nEach entry carries its stop and target on the exchange. The gate: ${gateWords(s.cfg.gate)}. A bot new to live trades at half the risk beside its paper twin and is paused by itself if live does clearly worse.`))
                act(api.arm(true), "Armed.");
            }}
          >
            Arm live
          </button>
        )}
        <button
          className="btn danger hft-kill"
          disabled={busy}
          data-forge-kill
          onClick={() => {
            if (window.confirm("Kill switch: cancel every Forge order, close every Forge position at market, disarm, and put every live bot back on paper?")) act(api.kill(), "Kill switch: all closed, disarmed.");
          }}
          title="Stop everything: every Forge order cancelled, every Forge position closed, disarmed"
        >
          ■ KILL SWITCH
        </button>
      </div>
      {msg && (
        <div className="lab-note" onClick={() => setMsg("")}>
          {msg}
        </div>
      )}
      <MemGauge />
      <NewsLine n={s.news} />
      <CrowdLine c={s.crowd} />
      <h4 className="hft-h">The gauntlet</h4>
      <Funnel s={s} stageIdx={stageIdx} />
      <Islands s={s} />
      <h4 className="hft-h">Bots found · {s.cands.length}</h4>
      {!s.cands.length ? (
        <div className="muted hft-empty">
          {Object.values(s.history.coins).filter((h) => h.rows >= 1440).length >= 2
            ? "None yet."
            : "Loading candles…"}
        </div>
      ) : (
        <CandTable s={s} sel={sel} onSel={setSel} stageIdx={stageIdx} stageName={stageName} />
      )}
      {pick && <CandDetail c={pick} s={s} busy={busy} onDeploy={() => act(api.deploy(pick.id), `${pick.name} on paper.`)} stageName={stageName} />}
      <div className="hft-dep-bar">
        <h4 className="hft-h">
          Training on paper · {s.deployed.length} of {s.cfg.paperN}
          {s.deployed.some((d) => d.confirmed) && <span className="hft-badge ready"> {s.deployed.filter((d) => d.confirmed).length} confirmed</span>}
        </h4>
      </div>
      {s.deployed.length > 0 && <Book s={s} />}
      <div className="muted hft-auto-line" data-forge-auto>
        {s.cfg.autoPaper
          ? `Auto-paper · ${s.cfg.paperN} max · ${s.cfg.perModel} per model · proof: six unseen months, final check, then 4 to 7 days on paper${(s.history.exam ?? 1) < 0.99 ? ` · exam history ${Math.round((s.history.exam ?? 0) * 100)}%` : ""}`
          : "Auto-paper off"}
      </div>
      {!s.deployed.length ? (
        <div className="muted hft-empty">Nothing on paper.</div>
      ) : (
        <>
          <div className="hft-deployed" data-forge-deployed>
            {(allCharts ? s.deployed : s.deployed.slice(0, chartsN)).filter((d, i, all) => all.findIndex((x) => x.id === d.id) === i).map((d) => (
              <BotCard key={d.id} d={d} s={s} busy={busy} act={act} source={source} stageName={stageName} />
            ))}
          </div>
          {s.deployed.length > chartsN && (
            <button className="btn forge-more" onClick={() => setAllCharts(!allCharts)} data-forge-more>
              {allCharts ? `Show the strongest ${chartsN} only` : `Show all ${s.deployed.length} on paper (${s.deployed.length - chartsN} more charts)`}
            </button>
          )}
        </>
      )}
      <h4 className="hft-h">Live</h4>
      <LivePanel s={s} />
      <h4 className="hft-h">Forge log</h4>
      <div className="hft-notes">
        {[...s.notes].reverse().map((n, i) => (
          <div key={i} className={`hft-note ${n.level === "warn" || n.level === "error" ? "warn" : ""}`}>
            <span className="mono muted">{clock(n.at)}</span> {n.text}
          </div>
        ))}
      </div>
    </div>
  );
}

function gateWords(g: ForgeGate) {
  return [`$${g.riskUsd} risk a trade (1 R)`, `at most $${g.maxUsd} a position`, `${g.maxOpen} open at once`, ...(g.sideR > 0 ? [`${g.sideR} R at most one way`] : []), g.dayLossUsd > 0 ? `stop for the day at −$${g.dayLossUsd}` : "no day-loss stop", g.postOnly ? "limit entries rest as maker (post-only)" : "limit entries may cross"].join(" · ");
}

/** how far the bots got: tested → each stage */
function Funnel({ s, stageIdx }: { s: ForgeView; stageIdx: (id: string) => number }) {
  const tested = s.breeder.stats.tested;
  const counts = s.stages.map((_st, i) => (i === 0 ? tested : s.cands.filter((c) => stageIdx(c.stage) >= i).length));
  const plain: Record<string, string> = {
    bred: "every bot the breeder ran over the history",
    trained: "pattern lab: every occurrence of the pattern found, its execution (stop, target, hold) and the conditions it clearly loses under left out, from how it resolved on the first 70%; then in profit there (enough trades, profit factor ≥ 1.15, t ≥ 1), evenly over months and coins — it fills an empty chart until a bot that also held up on unseen data takes the place",
    holdout: "still in profit on the last 30% it never saw",
    steady: "every third of the history positive; still positive without its best day",
    costs: "still positive at three times the slippage and a dearer taker fee",
    random: "beats at least 75 of 100 random bots entering on other days at the same time of day, with the same coins, brackets and number of trades",
    nudge: "the pattern keeps repeating on the last 30% (at least half as often a week), its instances there are still in profit, and two thirds of the neighbouring brackets are too",
    proof: "walk-forward efficiency ≥ 0.4, probability of overfitting ≤ 35%, deflated Sharpe ≥ 90%",
  };
  const top = Math.max(1, counts[0] ?? 1);
  return (
    <div className="hft-gauntlet" data-forge-funnel>
      <div className="hft-pipe">
        {s.stages.map((st, i) => (
          <div key={st.id} className={`hft-pipe-step${counts[i] > 0 && i > 0 ? " on" : ""}${i === s.stages.length - 1 ? " last" : ""}`} title={plain[st.id] ?? st.word}>
            <span className="hft-pipe-k">
              <i className="mono">{String(i + 1).padStart(2, "0")}</i> {st.word}
            </span>
            <b className="mono">{counts[i].toLocaleString("en-US")}</b>
            <span className="hft-pipe-bar">
              <span style={{ width: `${Math.max(counts[i] > 0 ? 3 : 0, Math.min(100, (Math.log10(1 + counts[i]) / Math.log10(1 + top)) * 100))}%` }} />
            </span>
          </div>
        ))}
      </div>
      <div className="hft-pipe-foot muted">
        <span className="mono">{s.cfg.basket.scalp.join(" ")}</span> · {s.cfg.days} d · 1m
      </div>
    </div>
  );
}

/** the schools the models come from, in the order the desk shows them */
const SCHOOLS: [string, string][] = [
  ["ICT", "Inner Circle Trader"],
  ["SMC", "Smart money concepts"],
  ["CRT", "Candle range theory"],
  ["QT", "Quarterly theory"],
  ["ORB", "Opening range breakouts"],
];

/** the breeder's islands: one per model, how many tried, how many passed training, the best fitness */
function Islands({ s }: { s: ForgeView }) {
  const [style, setStyle] = useState<"scalp" | "intraday">("scalp");
  const rows = s.breeder.islands[style] ?? [];
  if (!rows.length && !(s.breeder.islands.intraday ?? []).length) return null;
  const name = (id: string) => s.models.find((m) => m.id === id)?.title ?? id;
  const school = (id: string) => s.models.find((m) => m.id === id)?.school;
  return (
    <div className="forge-islands" data-forge-islands>
      <div className="hft-found-bar">
        <span className="muted">The breeder by model</span>
        <div className="hft-seg" role="tablist">
          {(["scalp", "intraday"] as const).map((k) => (
            <button key={k} className={style === k ? "on" : ""} onClick={() => setStyle(k)}>
              {STYLE_WORD[k]}
            </button>
          ))}
        </div>
      </div>
      {SCHOOLS.map(([id, word]) => {
        const list = rows.filter((r) => (school(r.model) ?? "ICT") === id);
        if (!list.length) return null;
        const passed = list.reduce((a, r) => a + r.passed, 0);
        return (
          <div key={id} className="forge-school" data-forge-school={id}>
            <div className="forge-school-h">
              <span className="forge-school-code">{id}</span>
              <span className="forge-school-word">{word}</span>
              <span className="mono muted">
                {list.length} models · {passed} passed
              </span>
            </div>
            <div className="forge-island-grid">
              {list.map((r) => (
                <div key={r.model} className={`forge-island${r.passed > 0 ? " on" : ""}`} title={`${name(r.model)}: ${r.tried} tried, ${r.passed} passed training; best training fitness ${f(r.best, 2)}`}>
                  <span className="forge-island-k">{name(r.model)}</span>
                  <b className="mono">{r.tried.toLocaleString("en-US")}</b>
                  <span className={`mono${r.passed ? " pass" : ""}`}>{r.passed} passed</span>
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

type SortKey = "rank" | "avgR" | "t" | "pf" | "win" | "day" | "dsr";
const SORTS: [SortKey, string][] = [
  ["rank", "Stage, then score"],
  ["avgR", "Avg R (held out)"],
  ["t", "t-statistic"],
  ["pf", "Profit factor"],
  ["win", "Win rate"],
  ["day", "Trades a day"],
  ["dsr", "Deflated Sharpe"],
];

function CandTable({ s, sel, onSel, stageIdx, stageName }: { s: ForgeView; sel: string | null; onSel: (id: string) => void; stageIdx: (id: string) => number; stageName: (id: string) => string }) {
  const [sort, setSort] = useState<SortKey>("rank");
  const [show, setShow] = useState<"all" | "scalp" | "intraday" | "proven" | "paper">("all");
  const total = s.stages.length;
  const proven = (c: ForgeCand) => stageIdx(c.stage) >= stageIdx("nudge");
  const val = (c: ForgeCand): number => {
    const o = c.test?.oos;
    const a = c.test?.all;
    const n = (x: number | null | undefined) => (Number.isFinite(x as number) ? (x as number) : -Infinity);
    switch (sort) {
      case "avgR": return n(o?.avgR);
      case "t": return n(a?.t);
      case "pf": return n(a?.pf);
      case "win": return n(a?.winRate);
      case "day": return n(a?.perDay);
      case "dsr": return n(c.test?.dsr);
      default: return c.score;
    }
  };
  const rows = useMemo(
    () => s.cands.filter((c) => (show === "scalp" || show === "intraday" ? c.style === show : show === "proven" ? proven(c) : show === "paper" ? c.onPaper : true)).sort((a, b) => val(b) - val(a)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [s.cands, show, sort],
  );
  const filters: [typeof show, string, number][] = [
    ["all", "All", s.cands.length],
    ["scalp", "Scalpers", s.cands.filter((c) => c.style === "scalp").length],
    ["intraday", "Intraday", s.cands.filter((c) => c.style === "intraday").length],
    ["proven", "Repeats +", s.cands.filter(proven).length],
    ["paper", "On paper", s.cands.filter((c) => c.onPaper).length],
  ];
  return (
    <div className="hft-found" data-forge-found>
      <div className="hft-found-bar">
        <div className="hft-seg" role="tablist">
          {filters.map(([k, label, n]) => (
            <button key={k} className={show === k ? "on" : ""} onClick={() => setShow(k)} role="tab" aria-selected={show === k}>
              {label} <span className="mono">{n}</span>
            </button>
          ))}
        </div>
        <span className="grow" />
        <label className="hft-found-sort">
          Sort
          <select className="ctl" value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
            {SORTS.map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="hft-found-scroll">
        <table className="pro-table hft-cands forge-cands" data-forge-cands>
          <colgroup>
            <col style={{ width: 36 }} />
            <col />
            <col style={{ width: 196 }} />
            <col span={10} style={{ width: 60 }} />
            <col style={{ width: 84 }} />
          </colgroup>
          <thead>
            <tr>
              <th className="c">#</th>
              <th className="l">Bot</th>
              <th className="l">Gauntlet stage</th>
              <th title="trades a day over the whole history, all basket coins together">Trades/d</th>
              <th title="share of trades that made money after every fee">Win</th>
              <th title="average trade in R (the result over the risk its stop set) on the held-out 30%, after fees">Avg R OOS</th>
              <th title="average trade in R over the whole history, after fees">Avg R</th>
              <th title="profit factor: gross wins over gross losses (R)">PF</th>
              <th title="per-trade t-statistic over the whole history">t</th>
              <th title="walk-forward efficiency: what the re-chosen bot kept out of sample, as a share of in sample">WFE</th>
              <th title="probability of backtest overfitting (CSCV) — lower is better">PBO</th>
              <th title="deflated Sharpe: chance the edge is real after allowing for every bot tried">DSR</th>
              <th title="95th-percentile drawdown in R over 500 reshuffles of its trades">MC DD</th>
              <th className="c">Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c, i) => {
              const si = stageIdx(c.stage);
              const t = c.test;
              return (
                <tr key={c.id} className={sel === c.id ? "sel" : ""} onClick={() => onSel(c.id)} title={c.words}>
                  <td className="c mono hft-rank">{i + 1}</td>
                  <td className="l">
                    <span className="hft-strat">
                      <span className="hft-strat-top">
                        <span className="hft-fam">{c.name}</span>
                        <span className={`hft-coin forge-style ${c.style}`}>{STYLE_WORD[c.style]}</span>
                      </span>
                      <span className="hft-params mono">{c.words}</span>
                    </span>
                  </td>
                  <td className="l" title={stageName(c.stage)}>
                    <span className="hft-stage">
                      <span className={`hft-stage-name${si >= total - 2 ? " pro" : ""}`}>{stageName(c.stage)}</span>
                      <span className="hft-stage-bar" aria-hidden>
                        {Array.from({ length: total }, (_, k) => (
                          <i key={k} className={k <= si ? (si >= total - 2 ? "pro" : "on") : ""} />
                        ))}
                        <em className="mono">
                          {si + 1}/{total}
                        </em>
                      </span>
                    </span>
                  </td>
                  <td className="mono">{f(t?.all?.perDay, 1)}</td>
                  <td className="mono">{pc(t?.all?.winRate)}</td>
                  <td className={`mono b ${tone(t?.oos?.avgR)}`}>{sR(t?.oos?.avgR)}</td>
                  <td className={`mono ${tone(t?.all?.avgR)}`}>{sR(t?.all?.avgR)}</td>
                  <td className="mono">{pf(t?.all?.pf)}</td>
                  <td className="mono">{tf(t?.all?.t)}</td>
                  <td className="mono">{f(t?.wf?.wfe, 2)}</td>
                  <td className="mono">{pc(t?.pbo)}</td>
                  <td className="mono">{pc(t?.dsr)}</td>
                  <td className="mono">{f(t?.mcDD, 1)}</td>
                  <td className="c">{c.onPaper ? <span className="hft-tag paper">ON PAPER</span> : c.dropped ? <span className="hft-tag faded" title="it failed on paper or on the newest data; its pattern is benched">DROPPED</span> : <span className="hft-tag idle">WAITING</span>}</td>
                </tr>
              );
            })}
            {!rows.length && (
              <tr>
                <td colSpan={14} className="l muted hft-found-empty">
                  Nothing in this view yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function StatTable({ r }: { r: ForgeReport }) {
  const cols: [string, ForgeStats | null][] = [
    ["Training (first 70%)", r.is],
    ["Held out (last 30%)", r.oos],
    ["Whole history", r.all],
  ];
  const rows: [string, (x: ForgeStats) => string][] = [
    ["Trades", (x) => String(x.trades)],
    ["Trades a day", (x) => f(x.perDay, 2)],
    ["Win rate", (x) => pc(x.winRate)],
    ["Average trade (R, after fees)", (x) => sR(x.avgR)],
    ["Sum (R)", (x) => sR(x.sumR, 1)],
    ["Profit factor", (x) => pf(x.pf)],
    ["t (per trade)", (x) => tf(x.t)],
    ["Deepest drawdown (R)", (x) => f(x.maxDD, 1)],
    ["Average hold", (x) => hold(x.holdMin)],
  ];
  return (
    <table className="pro-table compact">
      <thead>
        <tr>
          <th />
          {cols.map(([k, v]) => v && <th key={k}>{k}</th>)}
        </tr>
      </thead>
      <tbody>
        {rows.map(([k, g]) => (
          <tr key={k}>
            <td>{k}</td>
            {cols.map(([c, v]) => v && <td key={c} className="mono">{g(v)}</td>)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function proofWords(r: ForgeReport | null) {
  if (!r) return "";
  const out: string[] = [];
  if (r.thirds?.length) out.push(`thirds ${r.thirds.map((x) => sR(x, 1)).join(" / ")} R`);
  if (r.costs) out.push(`at dearer costs ${sR(r.costs.avgR)} R a trade`);
  if (r.random !== undefined && r.random !== null) out.push(`beat ${r.random} of 100 random bots`);
  if (r.pattern?.repeat) out.push(`repeats ${f(r.pattern.repeat.is, 1)} → ${f(r.pattern.repeat.oos, 1)} a week out of sample, ${sR(r.pattern.oosEdge)} R an instance there`);
  if (r.nudge !== undefined && r.nudge !== null) out.push(r.pattern ? `${r.nudge} of ${r.nudgeOf ?? 6} neighbouring brackets in profit` : `${r.nudge} of 6 nudged copies in profit`);
  if (r.wf) out.push(`walk-forward ${r.wf.folds} folds, ${sR(r.wf.oosAvgR)} R a trade out of sample, efficiency ${f(r.wf.wfe, 2)}`);
  if (r.pbo !== undefined && r.pbo !== null) out.push(`probability of overfitting ${pc(r.pbo)}`);
  if (r.dsr !== undefined && r.dsr !== null) out.push(`deflated Sharpe ${pc(r.dsr)}`);
  if (r.mcDD !== undefined && Number.isFinite(r.mcDD)) out.push(`Monte Carlo drawdown ${f(r.mcDD, 1)} R (95%)`);
  return out.join(" · ");
}

const WHEN_KIND: [ForgeWhen["kind"], string][] = [["momentum", "Momentum"], ["week", "Week"], ["side", "Side"], ["session", "Session"], ["day", "Weekday"], ["coin", "Coin"]];
const WHEN_NAME: Record<string, string> = { against: "Against it", mixed: "Mixed", with: "With it", calm: "Calm", wild: "Wild", long: "Long", short: "Short", asia: "Asia", london: "London", ny: "New York", late: "Late", "0": "Sun", "1": "Mon", "2": "Tue", "3": "Wed", "4": "Thu", "5": "Fri", "6": "Sat" };
const WHEN_WORD: Record<ForgeWhen["v"], string> = { win: "Wins", lose: "Loses", even: "Even", few: "Few" };

/** when the pattern wins, loses or breaks even */
function WhenTable({ rows }: { rows: ForgeWhen[] }) {
  return (
    <div className="forge-when" data-forge-when title="Momentum and week: every time the pattern showed up, before the momentum rule picks. The rest: this bot's own trades over the last 240 days, updated daily. Wins or Loses needs clear evidence; Even has the trades but no lean; Few has too few to tell.">
      {WHEN_KIND.map(([kind, label]) => {
        const xs = rows.filter((x) => x.kind === kind);
        if (!xs.length) return null;
        return (
          <div key={kind} className="forge-when-g">
            <span className="forge-pat-k">{label}</span>
            {xs.map((x) => (
              <div key={x.id} className={`forge-when-r ${x.v}`}>
                <span>{WHEN_NAME[x.id] ?? x.id}</span>
                <b className={`mono ${x.v === "win" ? "up" : x.v === "lose" ? "down" : ""}`}>{sR(x.avgR)}</b>
                <i className="mono">{pc(x.win)}</i>
                <em>{WHEN_WORD[x.v]}</em>
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** the pattern lab's statistics: how often the pattern repeats, how it resolves, where it works best */
function PatternCard({ p }: { p: ForgePattern }) {
  const cells: [string, string, string, string][] = [
    ["Instances", p.n.toLocaleString("en-US"), "", "independent occurrences on the training window (a pattern still standing on the next bars is the same one)"],
    ["A week", f(p.perWeek, 1), "", "how often it repeats"],
    ["Weeks present", pc(p.weeks), "", "share of weeks it showed up in at least once"],
    ["Filled", pc(p.fill), "", "share of instances whose entry filled"],
    ["Long", pc(p.long), "", "share of instances that were longs"],
    ["Edge per instance", `${sR(p.exp.avgR)} R`, tone(p.exp.avgR ?? 0), "every instance traded with the fitted execution, after fees and slippage"],
    ["Win rate", pc(p.exp.winRate), "", ""],
    ["Months in profit", `${p.months.up} / ${p.months.of}`, "", ""],
  ];
  if (p.repeat) cells.push(["A week, held out", f(p.repeat.oos, 1), p.repeat.oos >= 0.5 * p.repeat.is ? "up" : "down", `how often it repeated on the held-out 30% (${f(p.repeat.is, 1)} a week in training)`]);
  if (p.oosEdge !== undefined) cells.push(["Edge, held out", `${sR(p.oosEdge)} R`, tone(p.oosEdge ?? 0), `${p.oosN ?? 0} instances on the held-out 30%`]);
  const cols = Math.ceil(cells.length / 2);
  return (
    <div className="forge-pat" data-forge-pattern>
      {p.when && p.when.length > 0 && (
        <>
          <div className="forge-pat-h">When it wins and loses</div>
          <WhenTable rows={p.when} />
        </>
      )}
      <div className="forge-pat-h forge-when-h">Pattern statistics</div>
      <div className="hft-book forge-pat-kpi" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
        {cells.map(([k, v, c, t], i) => (
          <div key={k} title={t} className={`${i >= cols ? "r2" : ""}${(i + 1) % cols === 0 ? " end" : ""}`}>
            <span>{k}</span>
            <b className={c}>{v}</b>
          </div>
        ))}
      </div>
      <div className="forge-pat-row">
        <div className="forge-pat-hits" title="share of filled instances that reached each multiple of the stop before the stop (no costs), within the hold">
          <span className="forge-pat-k">Reached before the stop</span>
          {p.hit.map(([k, v], i) => (
            <div key={k} className="forge-pat-hit">
              <i className="mono">{k}R</i>
              <span className="forge-pat-bar">
                <span style={{ width: `${Math.round((v ?? 0) * 100)}%` }} />
                {p.oosHit?.[i]?.[1] !== undefined && p.oosHit?.[i]?.[1] !== null && <em style={{ left: `${Math.round((p.oosHit[i][1] ?? 0) * 100)}%` }} title="out of sample" />}
              </span>
              <b className="mono">{pc(v)}</b>
            </div>
          ))}
        </div>
        <div className="forge-pat-side">
          <div>
            <span className="forge-pat-k">Run in its favour (R)</span>
            <b className="mono">{p.mfe.map((x) => f(x, 2)).join(" · ")}</b>
            <i className="muted">quartiles, before the stop</i>
          </div>
          <div>
            <span className="forge-pat-k">Against it before 1 R</span>
            <b className="mono">
              {f(p.mae1, 2)} R · {f(p.mae1hi, 2)} R
            </b>
            <i className="muted">median · 80% of winners</i>
          </div>
          <div>
            <span className="forge-pat-k">Time to 1 R</span>
            <b className="mono">{p.to1 === null ? "—" : `${Math.round(p.to1)} min`}</b>
            <i className="muted">median</i>
          </div>
        </div>
      </div>
    </div>
  );
}

function CandDetail({ c, s, busy, onDeploy, stageName }: { c: ForgeCand; s: ForgeView; busy: boolean; onDeploy: () => void; stageName: (id: string) => string }) {
  const m = s.models.find((x) => x.id === c.model);
  return (
    <div className="hft-detail" data-forge-detail>
      <div className="hft-detail-head">
        <b>{c.name}</b>
        <span className="muted"> · {m?.title} · {STYLE_WORD[c.style]}</span>
        <span className="grow" />
        <button className="btn bb2-primary" disabled={busy || c.onPaper} onClick={onDeploy}>
          {c.onPaper ? "On paper" : "Put on paper"}
        </button>
      </div>
      <p>{c.words}</p>
      <p>
        <b>{stageName(c.stage)}</b> · {c.coins.join(" ")} · {ago(c.found)}
      </p>
      {c.test && <p className="muted">{proofWords(c.test)}</p>}
      {c.test?.pattern && <PatternCard p={c.test.pattern} />}
      {c.test && <StatTable r={c.test} />}
    </div>
  );
}

/** every bot on paper together */
function Book({ s }: { s: ForgeView }) {
  const ds = s.deployed;
  const trades = ds.reduce((n, d) => n + d.life.trades, 0);
  const wins = ds.reduce((n, d) => n + d.life.wins, 0);
  const sumR = ds.reduce((n, d) => n + (d.life.sumR ?? 0), 0);
  const usd = sumR * s.cfg.gate.riskUsd;
  const inProfit = ds.filter((d) => (d.life.sumR ?? 0) > 0).length;
  const inTrade = ds.filter((d) => d.openOn.length).length;
  const cells: [string, string, string][] = [
    ["On paper", `${ds.length} / ${s.cfg.paperN}`, ds.length >= s.cfg.paperN ? "up" : ""],
    ["Scalpers", String(ds.filter((d) => d.style === "scalp").length), ""],
    ["Intraday", String(ds.filter((d) => d.style === "intraday").length), ""],
    ["Confirmed", String(ds.filter((d) => d.confirmed).length), ds.some((d) => d.confirmed) ? "up" : ""],
    ["Live", String(ds.filter((d) => d.mode === "live").length), ds.some((d) => d.mode === "live") ? "down" : ""],
    ["In a trade", String(inTrade), ""],
    ["Trades", trades.toLocaleString("en-US"), ""],
    ["Win rate", trades ? pc(wins / trades, 1) : "—", trades ? (wins / trades >= 0.5 ? "up" : "down") : ""],
    ["In profit", `${inProfit} of ${ds.length}`, ""],
    ["Net", `${sR(sumR, 1)} R · ${usd < 0 ? "−" : usd > 0 ? "+" : ""}$${Math.abs(usd).toFixed(2)}`, tone(usd)],
  ];
  return (
    <div className="hft-book" data-forge-book>
      {cells.map(([k, v, c]) => (
        <div key={k}>
          <span>{k}</span>
          <b className={c}>{v}</b>
        </div>
      ))}
    </div>
  );
}

function BotCard({ d, s, busy, act, source, stageName }: { d: ForgeBot; s: ForgeView; busy: boolean; act: (p: Promise<unknown>, done?: string) => void; source: ChartSource; stageName: (id: string) => string }) {
  const api = desktop!.forge!;
  const [info, setInfo] = useState(false);
  const mode = d.mode === "live" ? (s.armed ? (d.trial?.state === "trial" ? "LIVE · TRIAL" : "LIVE") : "LIVE · DISARMED") : "PAPER";
  const note = (
    <>
      {!d.confirmed && d.gaps.length > 0 && d.mode !== "live" && (
        <div className="hft-gaps" title={d.gaps.join(" · ")}>
          <span>Before it is confirmed:</span> {d.gaps.join(" · ")}
        </div>
      )}
      {d.confirmed && d.mode !== "live" && <div className="hft-gaps ok">Confirmed — it stays on paper until you set it live.</div>}
      {d.failedOpt && <div className="hft-gaps warn">{d.failedOpt.why} — kept because {d.mode === "live" ? "it is set live" : d.pinned ? "it is pinned" : "it is in profit on paper"}.</div>}
      {d.cycle && (
        <div className={`hft-gaps ${d.cycle.state === "probation" ? "" : "warn"}`} title={d.cycle.why} data-forge-cycle>
          {d.cycle.state === "learning" ? "Losing — reviewing its losses" : d.cycle.state === "reopt" ? "Losing — re-optimising" : `Probation after it ${d.cycle.how}: ${d.cycle.since}/${d.cycle.need} trades${d.cycle.avgR !== null && Number.isFinite(d.cycle.avgR) ? `, ${sR(d.cycle.avgR)} R a trade` : ""} — dropped if still losing`}
        </div>
      )}
    </>
  );
  const setMode = (m: "paper" | "live") => {
    if (m === "live") {
      const words = d.confirmed ? "Its paper record has confirmed its test." : `It is NOT confirmed yet: ${d.gaps.join("; ")}.`;
      if (!window.confirm(`Set ${d.name} live?\n\n${words}\n\nIt starts on a trial at half the risk ($${Math.max(1, s.cfg.gate.riskUsd / 2)} a trade) beside its paper twin, and is paused by itself if live does clearly worse. Real orders only while the Forge is armed.`)) return;
    }
    act(api.mode(d.id, m), m === "live" ? (s.armed ? "Set live: real orders from its next signal." : "Set live: arm the Forge to send real orders.") : "Back on paper.");
  };
  return (
    <div className={`hft-win forge-win ${d.mode === "live" ? "live" : d.confirmed ? "ready" : ""} ${d.on ? "" : "off"}`} data-forge-bot>
      <div className="hft-win-title" title={d.words}>
        <span className={`hft-win-coin forge-style ${d.style}`}>{d.style === "scalp" ? "SCALP" : "INTRA"}</span>
        <span className="hft-win-name">{d.name}</span>
        {d.confirmed && <span className="hft-tag ready">CONFIRMED</span>}
        {d.pinned && (
          <span className="hft-tag idle" title="Pinned: the desk never drops it">
            PINNED
          </span>
        )}
        <span className={`hft-tag ${d.mode === "live" ? (s.armed ? "live" : "wait") : "paper"}`}>{mode}</span>
        <button className={`hft-win-btn ${info ? "on" : ""}`} title="Its rules, its test, its parameter history" onClick={() => setInfo(!info)}>
          i
        </button>
        <button className="hft-win-btn close" disabled={busy} title="Retire it from paper" onClick={() => act(api.undeploy(d.id))}>
          ✕
        </button>
      </div>
      <StrategyCharts id={d.id} note={note} source={source} tfs={CHART_TFS} tf0={d.tf} coins={d.coins} equity={false} overlay={info ? <BotInfo d={d} stageName={stageName} onClose={() => setInfo(false)} /> : null} />
      <div className="hft-win-status">
        <span className={`hft-dot ${d.on ? (d.mode === "live" && s.armed ? "live" : "on") : ""}`} />
        <span className="hft-win-state" title={d.openOn.length ? openWords(d.openOn) : undefined} data-forge-open>
          {d.openOn.length ? openWords(d.openOn) : `${d.by === "auto" ? "chosen by the Forge" : "put on paper by you"} · `}
          {d.openOn.length ? "" : d.resting.length ? `resting on ${d.resting.join(", ")}` : "waiting for a setup"}
          {d.lastRetune && !d.openOn.length ? ` · re-tuned ${ago(d.lastRetune.at)}` : ""}
        </span>
        <span className="grow" />
        <label className="check" title="Pin: the desk never drops it">
          <input type="checkbox" checked={d.pinned} disabled={busy} onChange={(e) => act(api.pin(d.id, e.target.checked))} /> Pin
        </label>
        <label className="check" title="Run it (paper or live)">
          <input type="checkbox" checked={d.on} disabled={busy} onChange={(e) => act(api.toggle(d.id, e.target.checked))} /> On
        </label>
        <select className="ctl" value={d.mode} disabled={busy} onChange={(e) => setMode(e.target.value as "paper" | "live")} data-forge-mode>
          <option value="paper">Paper</option>
          <option value="live">Live</option>
        </select>
      </div>
    </div>
  );
}

/** every coin the bot is in, by side, with its R now: "Long BTC +0.64 locked · SOL −0.10" */
const openWords = (on: ForgeBot["openOn"]) =>
  [1, -1]
    .map((dir) => ({ dir, list: on.filter((o) => o.dir === dir) }))
    .filter((x) => x.list.length)
    .map((x) => `${x.dir > 0 ? "Long" : "Short"} ${x.list.map((o) => `${o.coin}${o.r == null ? "" : ` ${sR(o.r)}`}${o.locked ? " locked" : ""}`).join(" · ")}`)
    .join(" · ");

const MISTAKE: Record<string, [string, string]> = {
  straight: ["Straight out", "never got half way to 1 R"],
  stalled: ["Stalled", "got past half of 1 R, then lost"],
  gave: ["Gave it back", "was 1 R or more up, and closed at a loss"],
};
const EXAM_WORD = { none: "Queued", passed: "Passed", failed: "Failed", thin: "Too few trades" } as const;

/** how far a bot is with proving itself, and how it loses when it does */
function ProofCard({ d }: { d: ForgeBot }) {
  const e = d.exam;
  if (!e) return null;
  const fin = d.final?.state ?? "none";
  const cells: [string, string, string, string][] = [
    ["Exam", e.state === "none" && !e.ready ? `Loading ${pc(e.share)}` : EXAM_WORD[e.state], e.state === "passed" ? "up" : e.state === "failed" ? "down" : "", "its settings on six months they were never fitted on"],
    ["Final", fin === "passed" ? "Passed" : fin === "failed" ? "Failed" : fin === "running" ? "Running" : "Queued", fin === "passed" ? "up" : fin === "failed" ? "down" : "", "entry a bar late, jittered settings, price noise, shuffled prices"],
    ["On paper", `Day ${Math.min(e.need.most, Math.floor(e.days) + 1)}/${e.paper >= e.need.trades ? e.need.days : e.need.most}`, d.confirmed ? "up" : "", `${e.need.days} days with ${e.need.trades} trades, or ${e.need.most} days with one: time off is caught up, not lost`],
  ];
  if (e.trades !== undefined && e.state !== "none")
    cells.push(
      ["Trades", String(e.trades), "", ""],
      ["Avg R", sR(e.avgR), tone(e.avgR ?? 0), "after fees and slippage"],
      ["Months up", `${e.up} / ${e.of}`, "", ""],
    );
  const bad = (e.mistakes ?? []).filter((m) => m.n);
  return (
    <div className="forge-pat forge-proof" data-forge-proof>
      <div className="forge-pat-h">Proof</div>
      <div className="hft-book forge-pat-kpi" style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}>
        {cells.map(([k, v, c, t], i) => (
          <div key={k} title={t} className={`${i >= 3 ? "r2" : ""}${(i + 1) % 3 === 0 ? " end" : ""}`}>
            <span>{k}</span>
            <b className={c}>{v}</b>
          </div>
        ))}
      </div>
      {bad.length > 0 && (
        <>
          <div className="forge-pat-h forge-when-h">How it loses · share of trades</div>
          <div className="forge-when forge-lose">
            {bad.map((m) => (
              <div key={m.id} className="forge-when-r" title={`${m.n} of ${e.n} trades: ${MISTAKE[m.id]?.[1] ?? ""}`}>
                <span>{MISTAKE[m.id]?.[0] ?? m.id}</span>
                <b className="mono down">{sR(m.sumR, 1)} R</b>
                <i className="mono">{pc(m.share)}</i>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function BotInfo({ d, stageName, onClose }: { d: ForgeBot; stageName: (id: string) => string; onClose: () => void }) {
  const r = d.testNow ?? d.test;
  return (
    <div className="hft-details" data-forge-info>
      <div className="hft-details-head">
        <b>{d.name}</b> <span className="muted">· {d.modelName}</span>
        <span className="grow" />
        <button className="hft-win-btn" onClick={onClose}>
          ✕
        </button>
      </div>
      <p>{d.words}</p>
      <ProofCard d={d} />
      <p>
        Test: <b>{stageName(d.stage)}</b>
        {d.stageNow && d.stageNow !== d.stage ? ` · on the newest data: ${stageName(d.stageNow)}` : ""} · trades {d.coins.join(", ")}
      </p>
      {r && <p className="muted">{proofWords(r)}</p>}
      {(d.pattern ?? r?.pattern) && <PatternCard p={(d.pattern ?? r?.pattern)!} />}
      {r && <StatTable r={r} />}
      {d.live && (
        <p>
          Live: {d.live.trades} trades, {sR(d.live.sumR, 1)} R, {d.live.usd >= 0 ? "+" : "−"}${Math.abs(d.live.usd).toFixed(2)}
        </p>
      )}
      <div className="muted">
        Parameters:{" "}
        {d.params
          .slice()
          .reverse()
          .map((p) => `${new Date(p.at).toLocaleString()} — ${p.why}${p.from ? ` (${p.from})` : ""}`)
          .join(" · ")}
      </div>
      <div className="mono muted forge-genes">
        {Object.entries(d.g)
          .map(([k, v]) => `${k}=${String(v)}`)
          .join("  ")}
      </div>
    </div>
  );
}

function LivePanel({ s }: { s: ForgeView }) {
  const L = s.live;
  return (
    <div className="hft-gate" data-forge-live>
      <div className="hft-gate-row">
        <span className="hft-gate-cell">
          <span className="muted">State</span> <b className={s.armed ? "down" : ""}>{s.armed ? "ARMED" : "disarmed"}</b>
        </span>
        <span className="hft-gate-cell">
          <span className="muted">API wallet</span> <b className={s.hasKey ? "up" : ""}>{s.hasKey ? "connected" : "none"}</b>
        </span>
        <span className="hft-gate-cell">
          <span className="muted">Open</span> <b>{L.open.length}</b>
        </span>
        <span className="hft-gate-cell">
          <span className="muted">Today</span> <b className={tone(L.day.usd)}>${L.day.usd.toFixed(2)}</b>
        </span>
        <span className="hft-gate-cell">
          <span className="muted">Trades today</span> <b>{L.day.trades}</b>
        </span>
      </div>
      <div className="muted">Gate: {gateWords(s.cfg.gate)}</div>
      {L.open.length > 0 && (
        <table className="pro-table compact" data-forge-open>
          <thead>
            <tr>
              <th className="l">Bot</th>
              <th>Coin</th>
              <th>Side</th>
              <th>State</th>
              <th>Entry</th>
              <th>Stop</th>
              <th>Target</th>
              <th>Size</th>
              <th>Risk</th>
            </tr>
          </thead>
          <tbody>
            {L.open.map((p) => (
              <tr key={`${p.id}${p.coin}`} title={p.error ?? ""}>
                <td className="l">{p.name}</td>
                <td>{p.coin}</td>
                <td className={p.dir > 0 ? "up" : "down"}>{p.dir > 0 ? "Long" : "Short"}</td>
                <td>{p.state}</td>
                <td className="mono">{f(p.entry, 4)}</td>
                <td className={`mono ${(p.stop - p.entry) * p.dir > 0 ? "up" : ""}`}>{f(p.stop, 4)}</td>
                <td className="mono">{f(p.target, 4)}</td>
                <td className="mono">{f(p.size, 4)}</td>
                <td className="mono">${f(p.riskUsd, 2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

type ForgePatch = Partial<Omit<ForgeCfg, "gate" | "basket">> & { gate?: Partial<ForgeGate>; basket?: Partial<ForgeCfg["basket"]> };

function ForgeSettings({ s, busy, onApply }: { s: ForgeView; busy: boolean; onApply: (patch: ForgePatch) => void }) {
  const c = s.cfg;
  const [on, setOn] = useState(c.on !== false);
  const [breed, setBreed] = useState(c.breed);
  const [pace, setPace] = useState(c.pace);
  const [scalp, setScalp] = useState(c.styles.includes("scalp"));
  const [intra, setIntra] = useState(c.styles.includes("intraday"));
  const [basket, setBasket] = useState(c.basket.scalp.join(" "));
  const [paperN, setPaperN] = useState(String(c.paperN));
  const [chartsN, setChartsN] = useState(String(c.chartsN ?? 12));
  const [autoPaper, setAutoPaper] = useState(c.autoPaper);
  const [gate, setGate] = useState({ ...c.gate });
  const [daily, setDaily] = useState(c.daily);
  const [dailyHour, setDailyHour] = useState(String(c.dailyHour));
  const G = (k: "riskUsd" | "maxUsd" | "maxOpen" | "dayLossUsd" | "sideR", label: string) => (
    <label>
      <span>{label}</span>
      <input className="ctl mono" value={String(gate[k])} onChange={(e) => setGate({ ...gate, [k]: Number(e.target.value) })} style={{ width: 80 }} />
    </label>
  );
  return (
    <Popover label="Settings" title="The basket, the breeder, the paper desk and the live gate" align="right">
      <div className="farm-settings hft-settings" data-forge-settings>
        <label className="check">
          <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} /> The Forge is on (candles, paper bots)
        </label>
        <label className="check">
          <input type="checkbox" checked={breed} onChange={(e) => setBreed(e.target.checked)} /> Breed new bots
        </label>
        <label>
          <span>Breeder pace (the memory governor may slow it)</span>
          <select className="ctl" value={pace} onChange={(e) => setPace(e.target.value as ForgeCfg["pace"])}>
            <option value="gentle">Gentle</option>
            <option value="balanced">Balanced</option>
            <option value="full">Full speed</option>
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={scalp} onChange={(e) => setScalp(e.target.checked)} /> Scalpers (1–5 minute bots)
        </label>
        <label className="check">
          <input type="checkbox" checked={intra} onChange={(e) => setIntra(e.target.checked)} /> Intraday (5–15 minute bots, held for hours)
        </label>
        <label>
          <span>Basket (Hyperliquid perpetuals; every bot trades all of them with the same settings)</span>
          <input className="ctl mono" value={basket} onChange={(e) => setBasket(e.target.value)} />
        </label>
        <label className="check">
          <input type="checkbox" checked={autoPaper} onChange={(e) => setAutoPaper(e.target.checked)} /> Put every bot that passes parameter optimisation on paper by itself
        </label>
        <label>
          <span>Paper desk: bots on paper at once (up to 96)</span>
          <input className="ctl mono" value={paperN} onChange={(e) => setPaperN(e.target.value)} style={{ width: 80 }} />
        </label>
        <label>
          <span>Charts shown (the strongest on paper)</span>
          <input className="ctl mono" value={chartsN} onChange={(e) => setChartsN(e.target.value)} style={{ width: 80 }} />
        </label>
        {G("riskUsd", "Live: most risk a trade, $ (1 R; a bot earns it with its record)")}
        {G("maxUsd", "Live: largest position, $ (Hyperliquid takes no order under $10)")}
        {G("maxOpen", "Live: positions open at once")}
        {G("sideR", "Live: most risk one way (all longs, or all shorts), R (0: off)")}
        {G("dayLossUsd", "Live: stop for the day at a loss of, $ (0: off)")}
        <label className="check">
          <input type="checkbox" checked={gate.postOnly} onChange={(e) => setGate({ ...gate, postOnly: e.target.checked })} /> Limit entries rest as maker (post-only)
        </label>
        <label className="check">
          <input type="checkbox" checked={daily} onChange={(e) => setDaily(e.target.checked)} /> Daily Telegram summary
        </label>
        <label>
          <span>…at hour</span>
          <input className="ctl mono" value={dailyHour} onChange={(e) => setDailyHour(e.target.value)} style={{ width: 80 }} />
        </label>
        <button
          className="btn"
          disabled={busy}
          onClick={() => {
            const coins = basket.split(/[\s,]+/).filter(Boolean);
            onApply({
              on,
              breed,
              pace,
              styles: [...(scalp ? ["scalp" as const] : []), ...(intra ? ["intraday" as const] : [])],
              basket: { scalp: coins, intraday: coins },
              paperN: Number(paperN),
              chartsN: Number(chartsN),
              autoPaper,
              gate,
              daily,
              dailyHour: Number(dailyHour),
            });
          }}
        >
          Save
        </button>
      </div>
    </Popover>
  );
}

/** the crowd filter: which side is fuller than usual, a coin at a time (bots skip that side) */
function CrowdLine({ c }: { c?: ForgeView["crowd"] }) {
  if (!c) return null;
  const coins = Object.entries(c.coins);
  return (
    <div className="muted hft-explain" title="Accounts long against short on Binance perpetuals, compared with their own 30 days. A trade on the fuller side is skipped. Without fresh numbers nothing is skipped." data-forge-crowd>
      <b>Crowd</b>{" "}
      {c.on ? coins.map(([coin, x]) => `· ${coin} ${x.lean > 0 ? "long" : "short"}-heavy`).join(" ") : c.error ? "· not reachable, filter off" : "· loading"}
    </div>
  );
}

/** the economic calendar behind the news filter: what it knows and what comes next */
function NewsLine({ n }: { n?: ForgeView["news"] }) {
  if (!n) return null;
  const when = (t: number) => new Date(t).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const day = (t: number) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  return (
    <div className="muted hft-explain" data-forge-news>
      <b>Economic calendar</b>{" "}
      {n.events
        ? `· ${n.fomc} FOMC${n.since ? ` · news since ${day(n.since)}` : ""}${n.next ? ` · next: ${n.next.title}, ${when(n.next.t)}` : ""}`
        : "· loading"}
      {n.error && <span className="hft-note warn"> {n.error}</span>}
    </div>
  );
}
