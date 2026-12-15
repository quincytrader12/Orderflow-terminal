// The Bot Forge: bots built from Candle Range Theory, ICT (2022 model, Silver Bullet, Power of Three,
// OTE, breakers, iFVG, turtle soup, SMT), Smart Money Concepts and Daye's Quarterly Theory, bred on
// months of 1-minute history across a basket of coins, taken through an eight-step gauntlet (held-out
// data, steadiness, dearer costs, random bots at the same time of day, the pattern repeating out of sample, walk-forward + PBO + deflated Sharpe),
// then trained on paper on Hyperliquid's live minutes — the twelve strongest, on charts like the HFT
// desk's. A bot whose paper record confirms its test is offered to you on Telegram; it goes live only
// when you set it live AND arm the Forge.
import { useCallback, useEffect, useMemo, useState } from "react";
import { desktop, type ForgeBot, type ForgeCand, type ForgeCfg, type ForgeGate, type ForgePattern, type ForgeReport, type ForgeStats, type ForgeView, type HftChart } from "../desktop/bridge";
import { Popover } from "../ui/controls";
import { StrategyCharts, type ChartSource } from "./HftCharts";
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

export function ForgeDesk({ explain }: { explain: boolean }) {
  const s = useForge();
  const [sel, setSel] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [allCharts, setAllCharts] = useState(false);
  const api = desktop?.forge;
  const source = useCallback<ChartSource>((id, minutes, coin) => api!.chart(id, minutes, coin) as Promise<HftChart>, [api]);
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
          <button className="btn hft-armed" disabled={busy} onClick={() => act(api.arm(false), "Disarmed: no new live entries. Open positions keep their stop and target on the exchange.")} title="Bots set live send real orders. Click to disarm.">
            ● ARMED
          </button>
        ) : (
          <button
            className="btn"
            disabled={busy}
            data-forge-arm
            title={live.length ? "Send real orders for the bots you set live" : "Set at least one bot live first"}
            onClick={() => {
              if (!s.hasKey) return setMsg("Connect a Hyperliquid API wallet first (Connect → Hyperliquid). Use an API wallet, never your main wallet's key.");
              if (!live.length) return setMsg("Set a bot live first — arming only affects bots set live.");
              if (window.confirm(`Arm the Bot Forge?\n\nReal orders will be sent on Hyperliquid for: ${live.map((d) => d.name).join(", ")}.\n\nEach entry carries its stop and target on the exchange. The gate: ${gateWords(s.cfg.gate)}. A bot new to live trades at half the risk beside its paper twin and is paused by itself if live does clearly worse.`))
                act(api.arm(true), "Armed. Real orders go out for the bots set live.");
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
            if (window.confirm("Kill switch: cancel every Forge order, close every Forge position at market, disarm, and put every live bot back on paper?")) act(api.kill(), "Kill switch: every Forge position closed, disarmed, every bot on paper.");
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
      {explain && (
        <p className="muted hft-explain">
          Each bot is one of 57 trade models from five schools — ICT (2022 model, Silver Bullet, Power of Three, the Judas swing in Asia, London and New York, OTE, breakers and unicorns, inversion gaps, turtle soup and Raschke's turtle soup, SMT, the first presented FVG, opening-range raids and the Venom model, macros, the market maker buy and sell models, CBDR deviations, weekly profiles, One Shot One Kill, the London close reversal, the PM session and last-hour models, IPDA 20 / 40 / 60-day ranges, average daily range exhaustion, balanced price ranges, propulsion blocks, liquidity voids, CME opening gaps, short-, intermediate- and long-term highs and lows, standard-deviation projections of the shift), SMC (two-level swing and internal structure with BOS and CHoCH, protected and weak highs and lows, order blocks with inducement, continuation from the extreme, change of character at extreme and decisional blocks, mitigation blocks, quasimodo, SR flips, supply and demand, Wyckoff springs and last points of support, rejection blocks), CRT (the range candle at any timeframe with body or wick closes, the 50% filter, double purges and mother candles, the 1 am / 5 am / 9 am models, the Judas inside the candle, daily and weekly CRT, the Monday model), Quarterly Theory (90-minute, session, daily, weekly and monthly cycles with true opens, the AMDX and XAMD sequences, the Q4 reversal, precision swing points and the SMT between quarters against a correlated coin), and opening ranges (the classic ORB on every session open and the Asian range, its failed breakout, the Initial Balance, Dalton's open types, the first-candle ORB, intraday momentum, Crabel and Williams volatility breakouts with NR4 / NR7 days, Fisher's ACD) . A bot is a pattern the market repeats, not an indicator to be nudged: the breeder breeds the pattern (the model's own choices and its timeframes), and the pattern lab finds every time it occurred, measures how often it repeats and how it resolved — how far price ran its way before the invalidation, how deep it went against it first, how often it reached 1, 2, 3 R — and fits the execution from those statistics: the stop past the pattern's invalidation, the target the hit rates pay best for (the model's own, the next liquidity or a multiple of R), the hold, the breakeven, and the conditions it resolves best under (sessions, bias, news, weekends), always at the centre of a plateau of neighbouring choices. The news filter keeps a bot out of new trades around scheduled events — FOMC decisions only, high-impact US news, or high-impact news in the major currencies — read from ForexFactory's weekly calendar and the Federal Reserve's meeting calendar. The breeder tries thousands, each on several coins at once with the same settings. Any bot that shows signs of life — it passed parameter optimisation — goes straight on paper on Hyperliquid's live minutes with the same code, while the rest of the gauntlet keeps scoring it: profit on data it never saw, steady across the months, still positive at worse fills, better than random entries at the same time of day, the pattern still repeating and still paying on the held-out data with its neighbouring brackets in profit too, and — for the last step — a walk-forward test that fits the execution again on each fold, a low probability of overfitting and a deflated Sharpe that allows for how many were tried. It is dropped only if it stops passing parameter optimisation on the newest data. A bot is offered to you for live only when its paper record confirms its test.
        </p>
      )}
      <NewsLine n={s.news} />
      <h4 className="hft-h">The gauntlet</h4>
      <Funnel s={s} stageIdx={stageIdx} />
      <Islands s={s} />
      <h4 className="hft-h">Bots found · {s.cands.length}</h4>
      {!s.cands.length ? (
        <div className="muted hft-empty">
          {Object.values(s.history.coins).some((h) => h.rows > 14400)
            ? "None has passed parameter optimisation yet. The breeder keeps going — after fees most rule sets lose; the first one that shows signs of life goes straight on paper."
            : "The breeder starts once ten days of 1-minute candles are on disk for the basket (the first download takes a few minutes). Leave the app running."}
        </div>
      ) : (
        <CandTable s={s} sel={sel} onSel={setSel} stageIdx={stageIdx} stageName={stageName} />
      )}
      {pick && <CandDetail c={pick} s={s} busy={busy} onDeploy={() => act(api.deploy(pick.id), `${pick.name} is on paper on Hyperliquid — its charts are below.`)} stageName={stageName} />}
      <div className="hft-dep-bar">
        <h4 className="hft-h">
          Training on paper · {s.deployed.length} of {s.cfg.paperN}
          {s.deployed.some((d) => d.confirmed) && <span className="hft-badge ready"> {s.deployed.filter((d) => d.confirmed).length} confirmed</span>}
        </h4>
      </div>
      {s.deployed.length > 0 && <Book s={s} />}
      <div className="muted hft-auto-line" data-forge-auto>
        {s.cfg.autoPaper
          ? `Every bot that shows signs of life — it passed parameter optimisation (“${stageName("trained")}”) — goes on paper by itself, up to ${s.cfg.paperN} at once (at most ${s.cfg.perModel} of one model); the rest of the gauntlet keeps scoring it while it trades. A bot is dropped only when it no longer passes parameter optimisation: every 6 hours its pattern's occurrences are found again on the newest data and the execution re-fitted from their statistics (sooner if its paper record is plainly losing); it keeps the execution that still passes — or leaves if none does. A stronger newcomer never pushes one out; pinned bots, yours and live ones are never dropped by the desk. Confirmed = its test reaches “${stageName(s.confirm.stage)}”, ${s.confirm.scalp.trades}+ paper trades over ${s.confirm.scalp.hours}+ hours (intraday ${s.confirm.intraday.trades} over ${s.confirm.intraday.hours} h), profit factor ≥ ${s.confirm.pf}, t ≥ ${s.confirm.t}, at least half its tested edge, parameters settled — then a Telegram message. Nothing goes live by itself.`
          : "Automatic paper trading is off (Forge settings): put bots on paper yourself from the list above."}
      </div>
      {!s.deployed.length ? (
        <div className="muted hft-empty">Nothing on paper yet. A bot goes on paper as soon as it passes parameter optimisation.</div>
      ) : (
        <>
          <div className="hft-deployed" data-forge-deployed>
            {(allCharts ? s.deployed : s.deployed.slice(0, chartsN)).map((d) => (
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
  return [`$${g.riskUsd} risk a trade (1 R)`, `at most $${g.maxUsd} a position`, `${g.maxOpen} open at once`, g.dayLossUsd > 0 ? `stop for the day at −$${g.dayLossUsd}` : "no day-loss stop", g.postOnly ? "limit entries rest as maker (post-only)" : "limit entries may cross"].join(" · ");
}

/** how far the bots got: tested → each stage */
function Funnel({ s, stageIdx }: { s: ForgeView; stageIdx: (id: string) => number }) {
  const tested = s.breeder.stats.tested;
  const counts = s.stages.map((_st, i) => (i === 0 ? tested : s.cands.filter((c) => stageIdx(c.stage) >= i).length));
  const plain: Record<string, string> = {
    bred: "every bot the breeder ran over the history",
    trained: "pattern lab: every occurrence of the pattern found, its execution (stop, target, hold, breakeven) and conditions (sessions, bias, news) fitted from how it resolved on the first 70%; then in profit there (enough trades, profit factor ≥ 1.15, t ≥ 1), evenly over months and coins — passing it puts the bot on paper",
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
        Basket: <span className="mono">{s.cfg.basket.scalp.join(" ")}</span> · {s.cfg.days} days of 1-minute candles · hover a step for what it tests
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
                  <td className="c">{c.onPaper ? <span className="hft-tag paper">ON PAPER</span> : c.dropped ? <span className="hft-tag faded" title="it failed re-optimisation on the newest data; it returns if the breeder finds it again">DROPPED</span> : <span className="hft-tag idle">WAITING</span>}</td>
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

const KZ_NAME: Record<string, string> = { any: "Any time", london: "London", ny: "New York", londonNy: "London + NY", pm: "NY PM", all: "Killzones", noLunch: "No NY lunch" };
const BIAS_NAME: Record<string, string> = { none: "No bias", htf: "HTF bias", day: "Daily bias", open: "Midnight open", trend: "With trend", moDisc: "Midnight-open discount", toTrend: "Stacked true opens", toDisc: "True-open discount" };

/** the pattern lab's statistics: how often the pattern repeats, how it resolves, where it works best */
function PatternCard({ p }: { p: ForgePattern }) {
  const ctx = (rows: { id: string; n: number; avgR: number | null }[]) =>
    rows
      .filter((x) => x.n >= 5 && x.avgR !== null)
      .sort((a, b) => (b.avgR ?? 0) - (a.avgR ?? 0))
      .slice(0, 5);
  const kz = ctx(p.kz);
  const bias = ctx(p.bias);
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
      <div className="forge-pat-h">Pattern statistics</div>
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
      {(kz.length > 0 || bias.length > 0) && (
        <div className="forge-pat-ctx">
          {kz.length > 0 && (
            <div>
              <span className="forge-pat-k">By session</span>
              <div className="forge-pat-chips">
                {kz.map((x) => (
                  <span key={x.id} className="forge-pat-chip">
                    {KZ_NAME[x.id] ?? x.id} <b className={`mono ${tone(x.avgR ?? 0)}`}>{sR(x.avgR)}</b> <i className="mono">n {x.n}</i>
                  </span>
                ))}
              </div>
            </div>
          )}
          {bias.length > 0 && (
            <div>
              <span className="forge-pat-k">By bias</span>
              <div className="forge-pat-chips">
                {bias.map((x) => (
                  <span key={x.id} className="forge-pat-chip">
                    {BIAS_NAME[x.id] ?? x.id} <b className={`mono ${tone(x.avgR ?? 0)}`}>{sR(x.avgR)}</b> <i className="mono">n {x.n}</i>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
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
      {m?.source && <p className="muted">{m.source}</p>}
      <p>
        Reached <b>{stageName(c.stage)}</b> · trades {c.coins.join(", ")} with the same settings · found {ago(c.found)}.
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
      {d.failedOpt && <div className="hft-gaps warn">{d.failedOpt.why} — kept because {d.mode === "live" ? "it is set live" : d.pinned ? "it is pinned" : "you put it on paper"}.</div>}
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
      <StrategyCharts id={d.id} note={note} source={source} windows={[60, 240, 720, 1440]} start={240} coins={d.coins} overlay={info ? <BotInfo d={d} stageName={stageName} onClose={() => setInfo(false)} /> : null} />
      <div className="hft-win-status">
        <span className={`hft-dot ${d.on ? (d.mode === "live" && s.armed ? "live" : "on") : ""}`} />
        <span className="hft-win-state">
          {d.by === "auto" ? "chosen by the Forge" : "put on paper by you"} · {d.openOn.length ? d.openOn.map((o) => `${o.dir > 0 ? "long" : "short"} ${o.coin}`).join(", ") : d.resting.length ? `resting on ${d.resting.join(", ")}` : "waiting for a setup"}
          {d.lastRetune ? ` · re-tuned ${ago(d.lastRetune.at)}` : ""}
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
      {d.source && <p className="muted">{d.source}</p>}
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
      <div className="muted">Gate: {gateWords(s.cfg.gate)}. The Forge never trades a coin the HFT desk or the swarm holds live (Hyperliquid keeps one position a coin), and they keep off its coins.</div>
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
                <td className="mono">{f(p.stop, 4)}</td>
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
  const G = (k: "riskUsd" | "maxUsd" | "maxOpen" | "dayLossUsd", label: string) => (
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
        {G("riskUsd", "Live: risk a trade, $ (1 R; a trial uses half)")}
        {G("maxUsd", "Live: largest position, $")}
        {G("maxOpen", "Live: positions open at once")}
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

/** the economic calendar behind the news filter: what it knows and what comes next */
function NewsLine({ n }: { n?: ForgeView["news"] }) {
  if (!n) return null;
  const when = (t: number) => new Date(t).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const day = (t: number) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  return (
    <div className="muted hft-explain" data-forge-news>
      <b>Economic calendar</b>{" "}
      {n.events
        ? `· ${n.fomc} FOMC decisions${n.since ? ` · other news recorded since ${day(n.since)} (${n.weeks} week${n.weeks === 1 ? "" : "s"}; ForexFactory shows one week at a time, so this history grows while the app runs — before it, the news filter knows the FOMC decisions only)` : ""}${n.next ? ` · next high-impact US: ${n.next.title}, ${when(n.next.t)}` : ""}`
        : "· not read yet (it loads a few seconds after the Forge starts)"}
      {n.error && <span className="hft-note warn"> {n.error}</span>}
    </div>
  );
}
