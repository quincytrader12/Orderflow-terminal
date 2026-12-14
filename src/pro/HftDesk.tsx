// The HFT desk (BOTS panel, beside the Bot Forge): the market read tick by tick, the tape it records, the
// strategies the breeder finds (with every number, like any other strategy), the ones deployed on
// paper or live, the risk gate and the kill switch. Real orders only when a strategy is set to live
// AND the desk is armed — both your call.
import { useEffect, useState } from "react";
import { desktop, type HftCand, type HftDeployed, type HftGateCfg, type HftStats, type HftView } from "../desktop/bridge";
import { Popover } from "../ui/controls";
import { StrategyCharts } from "./HftCharts";

const f = (x: number | null | undefined, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : x.toFixed(d));
/** a t-statistic: past 99 it says nothing more (a near-constant result) */
const tf = (x: number | null | undefined) => (x !== null && x !== undefined && Number.isFinite(x) && Math.abs(x) > 99 ? (x > 0 ? "> 99" : "< −99") : f(x, 1));
const pc = (x: number | null | undefined, d = 0) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${(x * 100).toFixed(d)}%`);
const gb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${Math.round(b / 1e6)} MB`);
const clock = (t: number) => {
  const d = new Date(t);
  return `${d.toLocaleTimeString("en-GB", { hour12: false })}.${String(d.getMilliseconds()).padStart(3, "0")}`;
};
const ago = (t: number, now: number) => {
  if (!t) return "never";
  const s = Math.round((now - t) / 1000);
  return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};
const tone = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "" : x > 0 ? "up" : x < 0 ? "down" : "");

export function useHft(): HftView | null {
  const [s, setS] = useState<HftView | null>(null);
  useEffect(() => {
    const api = desktop?.hft;
    if (!api) return;
    let live = true;
    const pull = () => void api.state().then((v) => live && v && setS(v)).catch(() => undefined);
    pull();
    const off = api.onState((v) => live && setS(v));
    const t = setInterval(pull, 10_000);
    return () => {
      live = false;
      off();
      clearInterval(t);
    };
  }, []);
  return s;
}

export function HftDesk({ explain }: { explain: boolean }) {
  const s = useHft();
  const [sel, setSel] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const api = desktop?.hft;
  if (!api) return <div className="pro-empty">The HFT desk runs in the desktop app.</div>;
  if (!s) return <div className="pro-empty">The HFT desk starts about a minute and a half after the app — its feeds, its tape and its breeder.</div>;
  const act = (p: Promise<unknown>, done?: string) => {
    setBusy(true);
    setMsg("");
    p.then(() => done && setMsg(done))
      .catch((e) => setMsg(String(e?.message ?? e)))
      .finally(() => setBusy(false));
  };
  const cands = s.breeder.cands;
  const pick = cands.find((c) => c.id === sel) ?? null;
  const deployedIds = new Set(s.deployed.map((d) => d.id));
  const anyLive = s.deployed.some((d) => d.mode === "live");
  const stageName = (id: string) => s.stages.find((x) => x.id === id)?.name ?? id;
  const stageIdx = (id: string) => s.stages.findIndex((x) => x.id === id);
  return (
    <div className="hft" data-hft>
      <div className="hft-bar">
        <span className={`farm-dot ${s.running ? "on" : ""}`} />
        <div className="farm-title">
          <b className="desk-name">HFT DESK</b>
          <span className="muted">
            {s.running ? `Watching ${Object.keys(s.coins).join(", ")} tick by tick · tape ${gb(s.tapeBytes)}${s.breeder.on ? ` · breeder${s.breeder.pace ? ` (${s.breeder.pace === "full" ? "full speed" : s.breeder.pace})` : ""}: ${s.breeder.note || "starting"}` : " · breeder off"}` : "Off"}
          </span>
        </div>
        <span className="grow" />
        <HftSettings s={s} busy={busy} onApply={(patch) => act(api.config(patch), "Settings saved.")} />
        {s.armed ? (
          <button className="btn hft-armed" disabled={busy} onClick={() => act(api.arm(false), "Disarmed: every strategy trades on paper.")} title="Real orders are being sent for strategies set to live. Click to disarm.">
            ● ARMED
          </button>
        ) : (
          <button
            className="btn"
            disabled={busy || !!s.gate.killed}
            title={anyLive ? "Send real orders for the strategies you set to live" : "Set at least one deployed strategy to live first"}
            onClick={() => {
              if (!anyLive) return setMsg("Set a deployed strategy to live first — arming only affects strategies set to live.");
              const names = s.deployed.filter((d) => d.mode === "live").map((d) => d.name).join(", ");
              if (window.confirm(`Arm the HFT desk?\n\nReal orders will be sent on Hyperliquid for: ${names}.\n\nEvery order passes the desk's own risk gate: ${gateWords(s.gate.cfg)}. A strategy new to live trades smaller orders on a trial beside a paper twin, and is paused by itself if live does clearly worse.`))
                act(api.arm(true), "Armed. Real orders go out for the strategies set to live.");
            }}
          >
            Arm live
          </button>
        )}
        <button className="btn danger hft-kill" disabled={busy} onClick={() => act(api.kill(), "Kill switch: every HFT position closed, disarmed.")} title="Stop everything: no new orders, every HFT position closed, disarmed">
          ■ KILL SWITCH
        </button>
      </div>
      {s.gate.killed && (
        <div className="lab-error">
          Kill switch on since {clock(s.gate.killed.at)} — {s.gate.killed.why}.{" "}
          <button className="btn" onClick={() => act(api.resetKill(), "Kill switch reset. The desk stays disarmed until you arm it.")}>
            Reset
          </button>
        </div>
      )}
      {s.tapeError && <div className="lab-error">The tape could not be written: {s.tapeError}</div>}
      {msg && (
        <div className="lab-note" onClick={() => setMsg("")}>
          {msg}
        </div>
      )}
      {explain && (
        <p className="muted hft-explain">
          The big firms win the speed race with microwave towers and chips; this desk copies the rest of the machine. Every trade and every change at the best prices is recorded to disk (the tape); a breeder tests strategies built on the research of market microstructure on it — with the time an order takes to reach the exchange, the queue ahead of a resting order and every fee — and only those that trade all day, hold up on tape they never saw and survive worse fills are listed. Deployed ones trade on paper on the live feed with the same code; real orders only for strategies you set to live, while the desk is armed, through the risk gate.
        </p>
      )}
      <Machine s={s} explain={explain} />
      <h4 className="hft-h">The gauntlet</h4>
      <Funnel s={s} />
      <h4 className="hft-h">Strategies found · {cands.length}</h4>
      {!cands.length ? (
        <div className="muted hft-empty">
          {Object.values(s.breeder.perCoin).some((x) => x.hours >= 2)
            ? "None has passed training yet — the breeder keeps going, and most never will: at real costs, most high-frequency ideas lose."
            : "The breeder starts once two hours of tape are recorded on a coin. Leave the app running: the longer the tape, the more honest the tests."}
        </div>
      ) : (
        <CandTable cands={cands} sel={sel} onSel={setSel} deployedIds={deployedIds} stageName={stageName} stageIdx={stageIdx} total={s.stages.length} />
      )}
      {pick && <CandDetail c={pick} s={s} busy={busy} deployed={deployedIds.has(pick.id)} onDeploy={() => act(api.deploy(pick.id), `Deployed on paper: ${pick.name}. It trades the live feed tick by tick — compare its paper numbers with its test below.`)} stageName={stageName} />}
      <div className="hft-dep-bar">
        <h4 className="hft-h">
          Deployed · {s.deployed.length}
          {s.deployed.some((d) => d.ready) && <span className="hft-badge ready"> {s.deployed.filter((d) => d.ready).length} ready for live</span>}
        </h4>
        <span className="grow" />
        <button
          className="btn primary"
          data-hft-top
          disabled={busy || !cands.length}
          title="The 12 strongest strategies the gauntlet has proven, all trading the live feed on paper (never live). From then on the desk keeps its top 12: a newcomer takes a place only when it is clearly stronger than the weakest."
          onClick={() => act(api.paperTop(12), "The top 12 strategies are on paper. The desk keeps the fittest 12 from now on. Nothing goes live unless you set it live and arm the desk.")}
        >
          Load top 12 on paper
        </button>
      </div>
      {s.deployed.length > 0 && <Book s={s} />}
      <div className="muted hft-auto-line" data-hft-auto>
        {s.cfg.autoPaper
          ? `Strategies that pass the gauntlet to “${stageName(s.cfg.autoStage)}” go on paper by themselves (up to ${s.cfg.autoMax} at once; ${s.deployed.filter((d) => d.auto).length} now). One that loses money over ${s.retireTrades} live-feed trades is retired. Ready for live = ${s.ready.trades}+ trades over ${s.ready.hours}+ hours, in profit with t ≥ ${s.ready.t} and profit factor ≥ ${s.ready.pf} — you get a Telegram message; it never goes live by itself.`
          : "Automatic paper trading is off (HFT settings): deploy strategies yourself from the list above."}
      </div>
      {s.deployed.length > 0 && <PickBar s={s} picked={picked} setPicked={setPicked} busy={busy} act={act} setMsg={setMsg} />}
      {!s.deployed.length ? (
        <div className="muted hft-empty">Nothing on paper yet. Strategies that pass the gauntlet go on paper by themselves — or pick one above and deploy it.</div>
      ) : (
        <div className="hft-deployed">
          {runners(s).map((d) => (
            <DeployedCard
              key={d.id}
              d={d}
              s={s}
              busy={busy}
              act={act}
              picked={picked.has(d.id)}
              onPick={(on) =>
                setPicked((p) => {
                  const n = new Set(p);
                  if (on) n.add(d.id);
                  else n.delete(d.id);
                  return n;
                })
              }
            />
          ))}
        </div>
      )}
      <h4 className="hft-h">Risk gate</h4>
      <Gate s={s} explain={explain} />
      <h4 className="hft-h">Desk log</h4>
      <div className="hft-notes">
        {s.notes.map((n, i) => (
          <div key={i} className={`hft-note ${n.kind}`}>
            <span className="mono muted">{clock(n.t)}</span> {n.text}
          </div>
        ))}
      </div>
    </div>
  );
}

/** the market as the strategies read it, per coin, live */
function Machine({ s, explain }: { s: HftView; explain: boolean }) {
  return (
    <table className="pro-table compact hft-machine" data-hft-machine>
      <thead>
        <tr>
          <th>Coin</th>
          <th title="Hyperliquid's feed and the leader's (Binance)">Feeds</th>
          <th>Mid</th>
          <th title="bps">Spread</th>
          <th title="(bid size − ask size) / both, at the best prices — Gould & Bonart (2016)">Queue</th>
          <th title="the microprice against the mid, bps — Stoikov (2018)">Micro</th>
          <th title="order-flow imbalance over 3 s, z — Cont, Kukanov & Stoikov (2014)">OFI z</th>
          <th title="aggressive buying − selling over 3 s, share of all traded">Flow</th>
          <th title="trades a second against the last minute's pace">Burst</th>
          <th title="order-flow toxicity — Easley, López de Prado & O'Hara (2012)">VPIN</th>
          <th title="the leader against us, beyond the usual basis, bps">Lead gap</th>
          <th title="the coin's drift from bitcoin, z">Pair z</th>
          <th title="tape recorded on disk">Tape</th>
        </tr>
      </thead>
      <tbody>
        {Object.entries(s.coins).map(([coin, c]) => (
          <tr key={coin}>
            <td>
              <b>{coin}</b>
            </td>
            <td className="mono">
              <span className={c.feed === "open" ? "up" : "down"} title={c.error ?? ""}>
                HL
              </span>{" "}
              <span className={c.leadFeed === "open" ? "up" : c.leadFeed === "off" ? "muted" : "down"}>lead</span>
              {c.lagMs !== null && Number.isFinite(c.lagMs) && <span className="muted"> {Math.round(c.lagMs)} ms</span>}
            </td>
            <td className="mono">{c.live ? c.live.mid.toPrecision(6) : "—"}</td>
            <td className="mono">{f(c.live?.spreadBps, 2)}</td>
            <td className={`mono ${tone(c.live?.imb1)}`}>{f(c.live?.imb1, 2)}</td>
            <td className={`mono ${tone(c.live?.microBps)}`}>{f(c.live?.microBps, 2)}</td>
            <td className={`mono ${tone(c.live?.ofiZ)}`}>{f(c.live?.ofiZ, 1)}</td>
            <td className={`mono ${tone(c.live?.flow)}`}>{f(c.live?.flow, 2)}</td>
            <td className="mono">{c.live?.burst != null && Number.isFinite(c.live.burst) ? `${f(c.live.burst, 1)}×` : "—"}</td>
            <td className="mono">{f(c.live?.vpin, 2)}</td>
            <td className={`mono ${tone(c.live?.gapBps)}`}>{f(c.live?.gapBps, 1)}</td>
            <td className={`mono ${tone(c.live?.pairZ)}`}>{coin === "BTC" ? "—" : f(c.live?.pairZ, 1)}</td>
            <td className="mono muted">
              {gb(c.bytes)} · {c.days} d
            </td>
          </tr>
        ))}
      </tbody>
      {explain && (
        <caption className="muted">
          What the strategies read on every tick (updated every 2 s here). Green leans up, red down. The feed lag is how late Hyperliquid's book reaches this computer.
        </caption>
      )}
    </table>
  );
}

function Funnel({ s }: { s: HftView }) {
  const tried = Object.values(s.breeder.perCoin).reduce((a, x) => a + x.tried, 0);
  const counts = s.stages.map((_st, i) => (i === 0 ? tried : s.breeder.cands.filter((c) => s.stages.findIndex((x) => x.id === c.stage) >= i).length));
  const hours = Object.entries(s.breeder.perCoin)
    .map(([k, v]) => `${k} ${v.hours.toFixed(1)} h`)
    .join(" · ");
  const top = Math.max(1, counts[0] ?? 1);
  return (
    <div className="hft-gauntlet" data-hft-funnel>
      <div className="hft-pipe">
        {s.stages.map((st, i) => (
          <div key={st.id} className={`hft-pipe-step${counts[i] > 0 && i > 0 ? " on" : ""}${i === s.stages.length - 1 ? " last" : ""}`} title={st.plain}>
            <span className="hft-pipe-k">
              <i className="mono">{String(i + 1).padStart(2, "0")}</i> {st.name}
            </span>
            <b className="mono">{counts[i].toLocaleString("en-US")}</b>
            <span className="hft-pipe-bar">
              <span style={{ width: `${Math.max(counts[i] > 0 ? 3 : 0, Math.min(100, (Math.log10(1 + counts[i]) / Math.log10(1 + top)) * 100))}%` }} />
            </span>
          </div>
        ))}
      </div>
      <div className="hft-pipe-foot muted">
        Tape bred on: <span className="mono">{hours || "not yet"}</span> · the best 40 a coin are kept · hover a step for what it tests
      </div>
    </div>
  );
}

type SortKey = "rank" | "t" | "net" | "sharpe" | "day" | "ret" | "win";
const SORTS: [SortKey, string][] = [
  ["rank", "Stage, then t"],
  ["t", "t-statistic"],
  ["net", "Net bps"],
  ["sharpe", "Sharpe"],
  ["ret", "Return a day"],
  ["day", "Trades a day"],
  ["win", "Win rate"],
];

function CandTable({ cands, sel, onSel, deployedIds, stageName, stageIdx, total }: { cands: HftCand[]; sel: string | null; onSel: (id: string) => void; deployedIds: Set<string>; stageName: (id: string) => string; stageIdx: (id: string) => number; total: number }) {
  const [sort, setSort] = useState<SortKey>("rank");
  const [show, setShow] = useState<"all" | "proven" | "paper" | "fresh">("all");
  const proven = (c: HftCand) => stageIdx(c.stage) >= total - 3;
  const val = (c: HftCand): number => {
    const o = c.oos;
    const n = (x: number | null | undefined) => (Number.isFinite(x as number) ? (x as number) : -Infinity);
    switch (sort) {
      case "t": return n(o.t);
      case "net": return n(o.avgNet);
      case "sharpe": return n(o.sharpe);
      case "day": return n(o.perDay);
      case "ret": return n(o.retDay);
      case "win": return n(o.winRate);
      default: return stageIdx(c.stage) * 1e6 + n(o.t);
    }
  };
  const rows = cands
    .filter((c) => (show === "proven" ? proven(c) : show === "paper" ? deployedIds.has(c.id) : show === "fresh" ? !c.stale : true))
    .sort((a, b) => Number(!!a.stale) - Number(!!b.stale) || val(b) - val(a));
  const nProven = cands.filter(proven).length;
  const nPaper = cands.filter((c) => deployedIds.has(c.id)).length;
  const nFaded = cands.filter((c) => c.stale).length;
  const filters: [typeof show, string, number][] = [
    ["all", "All", cands.length],
    ["proven", "Proven", nProven],
    ["paper", "On paper", nPaper],
    ["fresh", "Holding up", cands.length - nFaded],
  ];
  return (
    <div className="hft-found" data-hft-found>
      <div className="hft-found-bar">
        <div className="hft-seg" role="tablist">
          {filters.map(([k, label, n]) => (
            <button key={k} className={show === k ? "on" : ""} onClick={() => setShow(k)} role="tab" aria-selected={show === k}>
              {label} <span className="mono">{n}</span>
            </button>
          ))}
        </div>
        <span className="grow" />
        {nFaded > 0 && <span className="hft-found-note">{nFaded} faded on the newest tape (listed last)</span>}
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
        <table className="pro-table hft-cands" data-hft-cands>
          <colgroup>
            <col style={{ width: 36 }} />
            <col />
            <col style={{ width: 206 }} />
            <col span={9} style={{ width: 63 }} />
            <col style={{ width: 84 }} />
          </colgroup>
          <thead>
            <tr>
              <th className="c">#</th>
              <th className="l">Strategy</th>
              <th className="l">Gauntlet stage</th>
              <th title="trades a day on the unseen tape">Trades/d</th>
              <th title="share of trades that made money after every fee">Win</th>
              <th title="average trade after every fee, bps">Net bps</th>
              <th title="profit factor: gross wins over gross losses">PF</th>
              <th title="a year's Sharpe from hourly results">Sharpe</th>
              <th title="per-trade t-statistic">t</th>
              <th title="deepest drawdown at 1× (one position the size of the account)">Max DD</th>
              <th title="return a day at 1×">Ret/d</th>
              <th title="average hold">Hold</th>
              <th className="c">Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c, i) => {
              const [head, ...rest] = c.name.split(" · ");
              const sp = head.lastIndexOf(" ");
              const fam = sp > 0 ? head.slice(0, sp) : head;
              const coin = sp > 0 ? head.slice(sp + 1) : c.coin;
              const si = stageIdx(c.stage);
              const on = deployedIds.has(c.id);
              return (
                <tr key={c.id} className={`${sel === c.id ? "sel" : ""}${c.stale ? " faded" : ""}`} onClick={() => onSel(c.id)} title={c.rule}>
                  <td className="c mono hft-rank">{i + 1}</td>
                  <td className="l">
                    <span className="hft-strat">
                      <span className="hft-strat-top">
                        <span className="hft-fam">{fam}</span>
                        <span className="hft-coin">{coin}</span>
                      </span>
                      <span className="hft-params mono">{rest.join(" · ")}</span>
                    </span>
                  </td>
                  <td className="l" title={c.why || stageName(c.stage)}>
                    <span className="hft-stage">
                      <span className={`hft-stage-name${si >= total - 3 ? " pro" : ""}`}>{stageName(c.stage)}</span>
                      <span className="hft-stage-bar" aria-hidden>
                        {Array.from({ length: total }, (_, k) => (
                          <i key={k} className={k <= si ? (si >= total - 3 ? "pro" : "on") : ""} />
                        ))}
                        <em className="mono">
                          {si + 1}/{total}
                        </em>
                      </span>
                    </span>
                  </td>
                  <td className="mono">{f(c.oos.perDay, 0)}</td>
                  <td className="mono">{pc(c.oos.winRate)}</td>
                  <td className={`mono ${tone(c.oos.avgNet)}`}>{f(c.oos.avgNet, 2)}</td>
                  <td className="mono">{f(c.oos.pf, 2)}</td>
                  <td className="mono">{f(c.oos.sharpe, 1)}</td>
                  <td className="mono b">{tf(c.oos.t)}</td>
                  <td className="mono">{pc(c.oos.maxDD, 2)}</td>
                  <td className={`mono ${tone(c.oos.retDay)}`}>{pc(c.oos.retDay, 2)}</td>
                  <td className="mono">{f(c.oos.holdS, 1)}s</td>
                  <td className="c">
                    {c.stale ? <span className="hft-tag faded">FADED</span> : on ? <span className="hft-tag paper">ON PAPER</span> : <span className="hft-tag idle">LISTED</span>}
                  </td>
                </tr>
              );
            })}
            {!rows.length && (
              <tr>
                <td colSpan={13} className="l muted hft-found-empty">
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

function StatRows({ a, b, la, lb }: { a: HftStats; b: HftStats | null; la: string; lb: string }) {
  const rows: [string, (x: HftStats) => string][] = [
    ["Trades", (x) => String(x.trades)],
    ["Trades a day", (x) => f(x.perDay, 1)],
    ["Win rate", (x) => pc(x.winRate)],
    ["Average trade, net of fees (bps)", (x) => f(x.avgNet, 2)],
    ["Average trade before fees (bps)", (x) => f(x.avgGross, 2)],
    ["Profit factor", (x) => f(x.pf, 2)],
    ["Sharpe (a year)", (x) => f(x.sharpe, 2)],
    ["t (per trade)", (x) => tf(x.t)],
    ["Deepest drawdown at 1×", (x) => pc(x.maxDD, 2)],
    ["Return a day at 1×", (x) => pc(x.retDay, 3)],
    ["Average hold", (x) => `${f(x.holdS, 1)} s`],
    ["Entries filled as maker", (x) => pc(x.makerIn)],
  ];
  return (
    <table className="pro-table compact">
      <thead>
        <tr>
          <th />
          <th>{la}</th>
          {b && <th>{lb}</th>}
        </tr>
      </thead>
      <tbody>
        {rows.map(([k, g]) => (
          <tr key={k}>
            <td>{k}</td>
            <td className="mono">{g(a)}</td>
            {b && <td className="mono">{g(b)}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function CandDetail({ c, s, busy, deployed, onDeploy, stageName }: { c: HftCand; s: HftView; busy: boolean; deployed: boolean; onDeploy: () => void; stageName: (id: string) => string }) {
  const fam = s.families[c.fam];
  return (
    <div className="hft-detail" data-hft-detail>
      <div className="hft-detail-head">
        <b>{c.name}</b>
        <span className="muted"> · {fam?.name}</span>
        <span className="grow" />
        <button className="btn bb2-primary" disabled={busy || deployed} onClick={onDeploy}>
          {deployed ? "Deployed" : "Deploy on paper"}
        </button>
      </div>
      <p>{c.rule}</p>
      <p className="muted">
        {fam?.plain} <i>{fam?.papers.join("; ")}</i>
      </p>
      <p>
        Reached <b>{stageName(c.stage)}</b>
        {c.why ? ` — stopped there: ${c.why}` : ""}. Bred on {c.hours.toFixed(1)} h of {c.coin} tape, one of {c.tried.toLocaleString("en-US")} tried on it
        {c.beat !== null ? ` · beat ${c.beat} of 100 random bots` : ""}
        {c.nudge ? ` · ${c.nudge.kept} of ${c.nudge.tried} nudged copies in profit` : ""}
        {c.dsr !== null ? ` · chance the edge is real ${pc(c.dsr)}` : ""}
        {c.fillRate !== null ? ` · resting entries filled ${pc(c.fillRate)}` : ""}
        {c.missed ? ` · ${c.missed} entries missed (price ran past the band)` : ""}.
      </p>
      {c.newest && (
        <p className={c.stale ? "down" : "muted"}>
          On the newest tape ({ago(c.newest.at, s.at)}): {stageName(c.newest.stage)}, {f(c.newest.avgNet, 2)} bps a trade, {f(c.newest.perDay, 0)} a day{c.newest.why ? ` — ${c.newest.why}` : ""}.
        </p>
      )}
      <StatRows a={c.is} b={c.oos} la="Training (first 70 %)" lb="Unseen tape (last 30 %)" />
      {c.double && <p className="muted">With worse fills (three times the slippage, half again the latency): {f(c.double.avgNet, 2)} bps a trade over {c.double.trades} trades.</p>}
    </div>
  );
}

/** every deployed strategy together, as one book: what is running, its trades, win rate and net */
export function Book({ s }: { s: HftView }) {
  const ds = s.deployed;
  const trades = ds.reduce((n, d) => n + (d.life?.trades ?? 0), 0);
  const wins = ds.reduce((n, d) => n + (d.life?.wins ?? 0), 0);
  const netBps = ds.reduce((n, d) => n + (d.life?.netBps ?? 0), 0);
  const usd = (netBps / 1e4) * s.gate.cfg.orderUsd;
  const inProfit = ds.filter((d) => (d.life?.netBps ?? 0) > 0).length;
  const open = ds.filter((d) => d.on && d.state !== "flat").length;
  const cells: [string, string, string][] = [
    ["Top places", `${ds.length} / ${s.cfg.autoMax}`, ds.length >= s.cfg.autoMax ? "up" : ""],
    ["Strategies", `${ds.filter((d) => d.on).length} / ${ds.length}`, ""],
    ["On paper", String(ds.filter((d) => d.mode === "paper").length), ""],
    ["Live", String(ds.filter((d) => d.live).length), ds.some((d) => d.live) ? "down" : ""],
    ["Ready for live", String(ds.filter((d) => d.ready).length), ds.some((d) => d.ready) ? "up" : ""],
    ["In a trade", String(open), ""],
    ["Trades", trades.toLocaleString("en-US"), ""],
    ["Win rate", trades ? pc(wins / trades, 1) : "—", trades ? (wins / trades >= 0.5 ? "up" : "down") : ""],
    ["In profit", `${inProfit} of ${ds.length}`, ""],
    ["Net", `${usd < 0 ? "−" : usd > 0 ? "+" : ""}$${Math.abs(usd).toFixed(2)}`, tone(usd)],
  ];
  return (
    <div className="hft-book" data-hft-book>
      {cells.map(([k, v, c]) => (
        <div key={k}>
          <span>{k}</span>
          <b className={c}>{v}</b>
        </div>
      ))}
    </div>
  );
}

/** the deployed strategies, best runners first: live, then ready for live, then by net result on the live feed */
export function runners(s: HftView): HftDeployed[] {
  return [...s.deployed].sort((a, b) => Number(b.live) - Number(a.live) || Number(b.ready) - Number(a.ready) || (b.life?.netBps ?? 0) - (a.life?.netBps ?? 0));
}

/**
 * Pick several of the top runners and set them live together (or back to paper). Setting live is the
 * same as one at a time — each starts a trial at the smaller size beside its paper twin — and real
 * orders go out only while the desk is armed, which you are asked about straight after.
 */
function PickBar({ s, picked, setPicked, busy, act, setMsg }: { s: HftView; picked: Set<string>; setPicked: (p: Set<string>) => void; busy: boolean; act: (p: Promise<unknown>, done?: string) => void; setMsg: (m: string) => void }) {
  const api = desktop!.hft!;
  const list = runners(s).filter((d) => d.liveCapable);
  const sel = s.deployed.filter((d) => picked.has(d.id));
  const choose = (ds: HftDeployed[]) => setPicked(new Set(ds.map((d) => d.id)));
  const goLive = () => {
    const ds = sel.filter((d) => d.liveCapable && d.mode !== "live");
    if (!ds.length) return setMsg(sel.length ? "The selected strategies are already live." : "Tick the strategies you want live first (the box on each chart window, or Top 3 / 6 / 12).");
    const notReady = ds.filter((d) => !d.ready).length;
    const lines = ds.map((d) => `• ${d.coin} · ${d.name}${d.ready ? " (ready)" : ""}${d.life ? ` — ${d.life.trades} trades, ${d.life.netBps >= 0 ? "+" : ""}${d.life.netBps.toFixed(1)} bps net` : ""}${d.size ? `, $${d.size.usd} an order` : ""}`).join("\n");
    const ids = new Set(ds.map((d) => d.id));
    const same = ds.filter((d) => d.overlap && ids.has(d.overlap.with) && d.overlap.weaker);
    const sameWords = same.length ? `Same bet twice: ${same.map((d) => `${d.name} moves with ${d.overlap!.name} (ρ ${d.overlap!.rho.toFixed(2)})`).join("; ")}. Setting both live doubles the risk on one idea — consider leaving the weaker on paper.\n\n` : "";
    const ok = window.confirm(
      `Set ${ds.length} strateg${ds.length === 1 ? "y" : "ies"} live?\n\n${lines}\n\n${sameWords}${notReady ? `${notReady} of them ${notReady === 1 ? "has" : "have"} not yet met the desk's own “ready for live” bar.\n\n` : ""}Each starts on a live trial at the smaller size beside its paper twin, and is paused by itself if live does clearly worse. Every order passes the desk's risk gate: ${gateWords(s.gate.cfg)}.${s.armed ? "\n\nThe desk is ARMED: real orders can go out as soon as they signal." : "\n\nNo real order goes out until the desk is armed — you are asked next."}`,
    );
    if (!ok) return;
    act(
      api.modes(ds.map((d) => d.id), "live").then((r) => {
        const skip = r.skipped.length ? ` Skipped: ${r.skipped.map((x) => `${x.name ?? x.id} (${x.why})`).join(", ")}.` : "";
        if (!r.state.armed && !r.state.gate.killed && r.set.length && window.confirm(`${r.set.length} set live. Arm the HFT desk now?\n\nReal orders will be sent on Hyperliquid for every strategy set to live, through the risk gate. You can disarm or hit the kill switch at any time.`))
          return api.arm(true).then(() => setMsg(`Armed: ${r.set.join(", ")} trade live, each on its trial.${skip}`));
        setMsg(`Set live: ${r.set.join(", ")}.${r.state.armed ? " The desk is armed: real orders go out." : " Arm the desk to send real orders."}${skip}`);
      }),
    );
  };
  const toPaper = () => {
    const ds = sel.filter((d) => d.mode === "live");
    if (!ds.length) return setMsg("None of the selected is live.");
    act(api.modes(ds.map((d) => d.id), "paper"), `Back on paper: ${ds.map((d) => d.name).join(", ")}.`);
  };
  return (
    <div className="hft-pick" data-hft-pick>
      <span className="muted">Select</span>
      {[3, 6, 12].map((n) => (
        <button key={n} className="chip" disabled={busy || !list.length} onClick={() => choose(list.slice(0, n))} data-hft-pick-top={n}>
          Top {n}
        </button>
      ))}
      <button className="chip" disabled={busy || !list.some((d) => d.ready)} onClick={() => choose(list.filter((d) => d.ready))} title="Every strategy that has met the ready-for-live bar">
        Ready
      </button>
      <button className="chip" disabled={busy || !picked.size} onClick={() => setPicked(new Set())}>
        None
      </button>
      <span className="grow" />
      <span className="hft-pick-n" data-hft-picked>
        {sel.length} selected
      </span>
      <button className="btn hft-pick-live" disabled={busy || !sel.length} onClick={goLive} data-hft-pick-live title="Set the selected strategies live (you confirm first; real orders only while the desk is armed)">
        ● Set selected live
      </button>
      <button className="btn" disabled={busy || !sel.some((d) => d.mode === "live")} onClick={toPaper} data-hft-pick-paper>
        Back to paper
      </button>
    </div>
  );
}

export function DeployedCard({ d, s, busy, act, picked, onPick }: { d: HftDeployed; s: HftView; busy: boolean; act: (p: Promise<unknown>, done?: string) => void; picked?: boolean; onPick?: (on: boolean) => void }) {
  const api = desktop!.hft!;
  const [info, setInfo] = useState(false);
  const mode = d.live ? "LIVE" : d.mode === "live" ? (s.armed ? "LIVE · NEXT" : "LIVE · DISARMED") : "PAPER";
  const note = (
    <>
      {!d.ready && d.gaps.length > 0 && d.mode !== "live" && (
        <div className="hft-gaps" title={d.gaps.join(" · ")}>
          <span>Before it is ready for live:</span> {d.gaps.join(" · ")}
        </div>
      )}
      {d.ready && <div className="hft-gaps ok">Ready for live — it stays on paper until you set it live.</div>}
    </>
  );
  return (
    <div className={`hft-win ${d.live ? "live" : d.ready ? "ready" : ""} ${d.on ? "" : "off"}`} data-hft-dep>
      <div className="hft-win-title" title={d.rule}>
        {onPick && <input type="checkbox" className="hft-win-pick" checked={!!picked} disabled={busy || !d.liveCapable} onChange={(e) => onPick(e.target.checked)} title="Select (to set several live, or back to paper, at once)" data-hft-pick-one />}
        <span className="hft-win-coin">{d.coin}</span>
        <span className="hft-win-name">{d.name}</span>
        {d.ready && <span className="hft-tag ready">READY</span>}
        {d.mode === "live" && d.trial && !d.trial.done && (
          <span className="hft-tag trial" title={`$${d.trial.usd} an order until it passes its trial`}>
            TRIAL
          </span>
        )}
        {d.overlap && (
          <span className={`hft-tag same ${d.overlap.weaker ? "weak" : ""}`} title={`Its results move with ${d.overlap.name} (correlation ${d.overlap.rho.toFixed(2)} over the last day)${d.overlap.weaker ? " — it is the weaker of the two, so it is the first to make way for a better strategy." : "."}`} data-hft-same>
            SAME BET
          </span>
        )}
        <span className={`hft-tag ${d.live ? "live" : d.mode === "live" ? "wait" : "paper"}`}>{mode}</span>
        <button className={`hft-win-btn ${info ? "on" : ""}`} title="Its rule, its test against the live feed, its latest trades" onClick={() => setInfo(!info)}>
          i
        </button>
        <button className="hft-win-btn close" disabled={busy} title="Remove it from the desk" onClick={() => act(api.undeploy(d.id))}>
          ✕
        </button>
      </div>
      <StrategyCharts id={d.id} note={note} overlay={info ? <Details d={d} onClose={() => setInfo(false)} /> : null} />
      {d.trial && (
        <div className="hft-win-trial">
          <TrialLine d={d} s={s} />
        </div>
      )}
      <div className="hft-win-status">
        <span className={`hft-dot ${d.on ? (d.live ? "live" : "on") : ""}`} />
        <span className="hft-win-state">
          {d.auto ? "found by the desk" : "deployed by you"} · {d.on ? d.state : "paused"}
          {d.live && d.resting > 0 ? ` · ${d.resting} resting` : ""}
          {d.live && d.liveTp ? " · target resting" : ""}
          {d.tot ? ` · ${d.tot.signals.toLocaleString("en-US")} signals` : ""}
          {d.size ? <span title={`Order size: ${d.size.from === "flat" ? "the cap" : `the cap × confidence ${Math.round(d.size.conf * 100)}% (from its ${d.size.from}) × calm ${Math.round(d.size.calm * 100)}%`}`}>{` · $${d.size.usd} an order`}</span> : null}
          {d.tot && (d.tot.pulled || d.tot.chased) ? ` · ${d.tot.pulled ?? 0} pulled · ${d.tot.chased ?? 0} chased` : ""}
        </span>
        <span className="grow" />
        <label className="check" title="Run it (paper or live)">
          <input type="checkbox" checked={d.on} disabled={busy} onChange={(e) => act(api.toggle(d.id, e.target.checked))} /> On
        </label>
        <select className="ctl" value={d.mode} disabled={busy} onChange={(e) => act(api.mode(d.id, e.target.value as "paper" | "live"), e.target.value === "live" ? "Set to live: it sends real orders only while the desk is armed." : "Back on paper.")}>
          <option value="paper">Paper</option>
          <option value="live" disabled={!d.liveCapable}>
            Live
          </option>
        </select>
      </div>
    </div>
  );
}

/** a deployed strategy's details, over its chart: the rule, its test against the live feed, its signals and latest trades */
function Details({ d, onClose }: { d: HftDeployed; onClose: () => void }) {
  const st = d.stats;
  return (
    <div className="hft-details">
      <div className="hft-details-head">
        <b>{d.name}</b>
        <span className="grow" />
        <button className="hft-win-btn" onClick={onClose} title="Back to the chart">
          ✕
        </button>
      </div>
      <div className="hft-rule">{d.rule}</div>
      <table className="hft-kv">
        <thead>
          <tr>
            <th />
            <th>Test (unseen)</th>
            <th>Live feed</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Trades</td>
            <td>{d.test.trades}</td>
            <td>{st.trades}</td>
          </tr>
          <tr>
            <td>Per day</td>
            <td>{f(d.test.perDay, 0)}</td>
            <td>{f(st.perDay, 0)}</td>
          </tr>
          <tr>
            <td>Win rate</td>
            <td>{pc(d.test.winRate)}</td>
            <td>{pc(st.winRate)}</td>
          </tr>
          <tr>
            <td>Avg net, bps</td>
            <td>{f(d.test.avgNet, 2)}</td>
            <td className={tone(st.avgNet)}>{f(st.avgNet, 2)}</td>
          </tr>
          <tr>
            <td>t-stat</td>
            <td>{tf(d.test.t)}</td>
            <td>{tf(st.t)}</td>
          </tr>
          <tr>
            <td>Return/day at 1×</td>
            <td>{pc(d.test.retDay, 2)}</td>
            <td className={tone(st.retDay)}>{pc(st.retDay, 2)}</td>
          </tr>
        </tbody>
      </table>
      {d.pnl && d.pnl.trades > 0 && (
        <table className="hft-kv hft-pnl" data-hft-pnl title="Summed over its trades on the live feed: what it made after crossing the spread at the prices that triggered it, less the fees, less the drift to the fill">
          <thead>
            <tr>
              <th>Where its result came from</th>
              <th>bps in all</th>
              <th>a trade</th>
            </tr>
          </thead>
          <tbody>
            {(
              [
                ["Edge after the spread", d.pnl.edgeBps],
                ["Fees", -d.pnl.feesBps],
                ["Entry slippage & delay", -d.pnl.slipBps],
                ["Net", d.pnl.netBps],
              ] as const
            ).map(([k, v]) => (
              <tr key={k}>
                <td>{k}</td>
                <td className={tone(v)}>{f(v, 1)}</td>
                <td className={tone(v)}>{f(v / d.pnl!.trades, 2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="muted hft-sig">
        {d.tot ? `${d.tot.signals.toLocaleString("en-US")} signals · ${d.tot.iocMissed} missed (price ran away)` : ""}
        {d.lastSignal ? ` · last ${clock(d.lastSignal.t)} ${d.lastSignal.dir > 0 ? "buy" : "sell"} at ${d.lastSignal.px.toPrecision(6)}, spread ${f(d.lastSignal.spread, 2)} bps` : " · no signal yet"}
      </div>
      {d.recent.length > 0 && (
        <div className="hft-trades mono">
          {d.recent.map((t, i) => (
            <div key={i}>
              {clock(t.t1)} {t.dir > 0 ? "L" : "S"} {t.entry.toPrecision(6)}→{t.exit.toPrecision(6)} <span className={tone(t.net)}>{f(t.net, 2)}</span> <span className="muted">{t.why}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** a live strategy's trial: its live trades next to its paper twin's, the slippage, the size */
function TrialLine({ d, s }: { d: HftDeployed; s: HftView }) {
  const tr = d.trial!;
  const L = tr.live;
  const P = tr.paper;
  const state = tr.paused ? `paused ${clock(tr.paused.at)} — ${tr.paused.why}` : tr.done ? `passed ${clock(tr.done)}: full size, $${tr.usd} an order` : `${L.trades} of ${tr.judge}–${tr.graduate} live trades · $${tr.usd} an order until it passes`;
  return (
    <div className={`hft-trial ${tr.paused ? "paused" : tr.done ? "done" : ""}`} data-hft-trial>
      <b>Live trial</b> <span className="muted">{state}</span>
      <div className="mono">
        Live {L.trades} trades · <span className={tone(L.avgNet)}>{f(L.avgNet, 2)} bps</span> a trade · won {pc(L.winRate)} — paper twin {P.trades} · <span className={tone(P.avgNet)}>{f(P.avgNet, 2)} bps</span> · won {pc(P.winRate)}
        {Number.isFinite(tr.slipBps) ? ` · slippage ${f(tr.slipBps, 1)} bps (tests assume ${f(tr.assumedSlip, 1)})` : ""}
        {Number.isFinite(tr.fillRate) ? ` · ${pc(tr.fillRate)} of its orders filled` : ""}
      </div>
      {!tr.done && !tr.paused && (
        <div className="muted">
          Paused by itself (with a Telegram message) if, after {tr.judge} live trades, live loses and does {s.trialRules.worseBps} bps a trade worse than its twin, loses clearly, or slips more than {s.trialRules.slipX}× what the tests assume; full size once {tr.graduate} live trades are in profit and in line with the twin.
        </div>
      )}
    </div>
  );
}

/** the delay to Hyperliquid, measured, and the one the tests use */
function Latency({ s }: { s: HftView }) {
  const L = s.latency;
  if (!L) return null;
  const ms = (x: number | null) => (x !== null && Number.isFinite(x) ? `${Math.round(x)} ms` : "—");
  const follows = L.auto ? (L.from === "none" ? "(follows the measured delay once measured)" : `(follows the measured ${L.from === "orders" ? "orders" : "requests"})`) : "(your setting)";
  return (
    <div className="muted" data-hft-latency>
      Delay to Hyperliquid: {L.nPing ? `requests ${ms(L.pingMs)} (75 % under ${ms(L.pingP75)}, ${L.nPing} timed)` : "not measured yet"}
      {L.nOrder ? ` · real orders ${ms(L.orderMs)} (75 % under ${ms(L.orderP75)}, ${L.nOrder})` : ""}
      {L.feedLagMs !== null ? ` · the book arrives ${ms(L.feedLagMs)} after the exchange stamps it` : ""} · the tests and paper trades assume <b>{L.used} ms</b> {follows}
    </div>
  );
}

/** the risk gate's caps in words (0 is off) */
function gateWords(c: HftGateCfg) {
  const cap = (v: number, on: string, off: string) => (v > 0 ? on : off);
  const same = c.sameDir ?? 0;
  return [
    `$${c.orderUsd} an order`,
    cap(c.coinUsd, `$${c.coinUsd} a coin`, "no cap a coin"),
    cap(c.grossUsd, `$${c.grossUsd} in all`, "no cap in all"),
    cap(c.perMin, `${c.perMin} orders a minute`, "no orders-a-minute cap"),
    cap(same, `${same} live strateg${same === 1 ? "y" : "ies"} a coin in one direction`, "no stacking cap"),
    cap(c.dayLossUsd, `stop for the day at −$${c.dayLossUsd}`, "no day-loss stop"),
    cap(c.streak, `pause after ${c.streak} losses in a row`, "no pause on a losing run"),
  ].join(" · ");
}

function Gate({ s, explain }: { s: HftView; explain: boolean }) {
  const g = s.gate;
  const names: Record<string, string> = { size: "Size", band: "Price band", position: "Position", stack: "Stacking", rate: "Message rate", loss: "Loss limit", data: "Stale data / spread", killed: "Kill switch" };
  return (
    <div className="hft-gate" data-hft-gate>
      <div className="hft-gate-row">
        {Object.entries(names).map(([k, n]) => (
          <span key={k} className="hft-gate-cell">
            <span className="muted">{n}</span> <b className={g.blocked[k] ? "down" : ""}>{g.blocked[k] ?? 0}</b>
          </span>
        ))}
        <span className="hft-gate-cell">
          <span className="muted">Passed</span> <b className="up">{g.passed}</b>
        </span>
        <span className="hft-gate-cell">
          <span className="muted">Today (live)</span> <b className={tone(g.dayPnl)}>${g.dayPnl.toFixed(2)}</b>
        </span>
      </div>
      <div className="muted">
        Limits: {gateWords(g.cfg)} · {g.perMinNow} orders in the last minute · {g.cfg.bandBps} bps band · no order on a book older than {g.cfg.staleMs / 1000} s
        {g.pausedUntil > s.at ? ` · paused until ${new Date(g.pausedUntil).toLocaleTimeString()}` : ""}
      </div>
      {s.exposure && <Exposure s={s} />}
      <Latency s={s} />
      {explain && (
        <p className="muted">
          Every live order passes every gate before it leaves this computer (blocked counts above). Orders on their way or resting count as held. Any cap set to 0 is off. Closing a position is never blocked. The kill switch fires by itself at the day&apos;s loss limit (when one is set) or after {g.cfg.maxErrors} failed orders in a row (an order that simply found no fill at its price is not a failure). The order ticket&apos;s ⚙ limits are for your manual orders: they do not hold HFT orders back.
        </p>
      )}
    </div>
  );
}

type HftPatch = Parameters<NonNullable<NonNullable<typeof desktop>["hft"]>["config"]>[0];

function HftSettings({ s, busy, onApply }: { s: HftView; busy: boolean; onApply: (patch: HftPatch) => void }) {
  const c = s.cfg;
  const [coins, setCoins] = useState(c.coins.join(" "));
  const [leader, setLeader] = useState(c.leader);
  const [pace, setPace] = useState(c.pace);
  const [lat, setLat] = useState(String(c.costs.latMs));
  const [taker, setTaker] = useState(String(c.costs.takerBps));
  const [maker, setMaker] = useState(String(c.costs.makerBps));
  const [gate, setGate] = useState({ ...c.gate });
  const [breed, setBreed] = useState(c.breed);
  const [minPerDay, setMinPerDay] = useState(String(c.minPerDay));
  const [autoPaper, setAutoPaper] = useState(c.autoPaper);
  const [autoStage, setAutoStage] = useState(c.autoStage);
  const [autoMax, setAutoMax] = useState(String(c.autoMax));
  const [latAuto, setLatAuto] = useState(c.latAuto !== false);
  const [autoCoins, setAutoCoins] = useState(c.autoCoins !== false);
  const [coinsN, setCoinsN] = useState(String(c.coinsN ?? 5));
  const [calAuto, setCalAuto] = useState(c.calAuto !== false);
  const [feesAuto, setFeesAuto] = useState(c.feesAuto !== false);
  const [sizing, setSizing] = useState<"confidence" | "flat">(c.sizing ?? "confidence");
  const [picking, setPicking] = useState("");
  const [daily, setDaily] = useState(c.daily !== false);
  const [dailyHour, setDailyHour] = useState(String(c.dailyHour ?? 21));
  const pick = s.coinPick;
  const cal = s.calib;
  const num = (v: string) => Number(v);
  const scoreNow = (apply: boolean) => {
    setPicking("Scoring every Hyperliquid coin…");
    desktop!
      .hft!.pickCoins(apply)
      .then((v) => {
        setPicking(v.coinPick?.error ? `Could not score the coins: ${v.coinPick.error}` : apply ? `Watching ${v.cfg.coins.join(", ")}.` : "Scored — see the table.");
        if (apply) setCoins(v.cfg.coins.join(" "));
      })
      .catch((e) => setPicking(`Could not score the coins: ${e instanceof Error ? e.message : String(e)}`));
  };
  const G = (k: keyof typeof gate, label: string) => (
    <label>
      <span>{label}</span>
      <input className="ctl mono" value={String(gate[k])} onChange={(e) => setGate({ ...gate, [k]: Number(e.target.value) })} style={{ width: 80 }} />
    </label>
  );
  return (
    <Popover label="Settings" title="Coins, the leader market, costs and the risk gate" align="right">
      <div className="farm-settings hft-settings">
        <label className="check">
          <input type="checkbox" checked={autoCoins} onChange={(e) => setAutoCoins(e.target.checked)} data-hft-autocoins /> Pick the coins by themselves (liquid, cheap to cross, moving, following the leader; re-checked every 6 hours, a coin with a strategy on it stays)
        </label>
        <label>
          <span>…how many coins</span>
          <input className="ctl mono" value={coinsN} disabled={!autoCoins} onChange={(e) => setCoinsN(e.target.value)} style={{ width: 80 }} />
        </label>
        <label>
          <span>Coins (Hyperliquid perpetuals; bitcoin is always watched)</span>
          <input className="ctl mono" value={coins} disabled={autoCoins} onChange={(e) => setCoins(e.target.value)} />
        </label>
        <div className="hft-coinpick" data-hft-coinpick>
          <div className="hft-coinpick-head">
            <span className="muted">{pick?.at ? `Scored ${new Date(pick.at).toLocaleString()}` : "Not scored yet"}</span>
            <span className="grow" />
            <button className="chip" disabled={busy || !!picking.startsWith("Scoring")} onClick={() => scoreNow(false)}>
              Score now
            </button>
            <button className="chip" disabled={busy || !!picking.startsWith("Scoring")} onClick={() => scoreNow(true)} title="Score and watch the best now">
              Watch the best
            </button>
          </div>
          {picking && <div className="muted">{picking}</div>}
          {pick?.rows?.length ? (
            <table className="hft-kv">
              <thead>
                <tr>
                  <th>Coin</th>
                  <th>Score</th>
                  <th>Traded / day</th>
                  <th>Cost to cross</th>
                  <th>Day range</th>
                  <th>Follows leader</th>
                </tr>
              </thead>
              <tbody>
                {pick.rows.slice(0, 10).map((r) => (
                  <tr key={r.coin} className={pick.chosen.includes(r.coin) ? "on" : ""}>
                    <td>
                      <b>{r.coin}</b>
                      {pick.chosen.includes(r.coin) ? " ●" : ""}
                    </td>
                    <td>{r.score.toFixed(2)}</td>
                    <td>${r.volUsd >= 1e9 ? `${(r.volUsd / 1e9).toFixed(1)}B` : `${Math.round(r.volUsd / 1e6)}M`}</td>
                    <td>{r.costBps === null ? "—" : `${r.costBps.toFixed(1)} bps`}</td>
                    <td>{r.rangePct.toFixed(1)} %</td>
                    <td>{r.follow === null ? "—" : r.follow.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </div>
        <label>
          <span>Leader market (moves first)</span>
          <select className="ctl" value={leader} onChange={(e) => setLeader(e.target.value as typeof leader)}>
            <option value="binance">Binance perpetuals</option>
            <option value="bybit">Bybit perpetuals</option>
            <option value="off">None</option>
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={breed} onChange={(e) => setBreed(e.target.checked)} /> Breed strategies on the tape
        </label>
        <label>
          <span>Breeder pace</span>
          <select className="ctl" value={pace} onChange={(e) => setPace(e.target.value as typeof pace)}>
            <option value="auto">Auto (as fast as the cores allow without the screens stuttering)</option>
            <option value="gentle">Gentle (about 40 % of a core)</option>
            <option value="balanced">Balanced</option>
            <option value="full">Full (a whole core)</option>
          </select>
        </label>
        <label>
          <span>Fewest trades a day to count as HFT</span>
          <input className="ctl mono" value={minPerDay} onChange={(e) => setMinPerDay(e.target.value)} style={{ width: 80 }} />
        </label>
        <label className="check">
          <input type="checkbox" checked={autoPaper} onChange={(e) => setAutoPaper(e.target.checked)} /> Put strategies that pass the gauntlet on paper by themselves
        </label>
        <label>
          <span>…once they reach</span>
          <select className="ctl" value={autoStage} onChange={(e) => setAutoStage(e.target.value)}>
            {s.stages.slice(2).map((st) => (
              <option key={st.id} value={st.id}>
                {st.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>…at most this many at once</span>
          <input className="ctl mono" value={autoMax} onChange={(e) => setAutoMax(e.target.value)} style={{ width: 80 }} />
        </label>
        <label className="check">
          <input type="checkbox" checked={latAuto} onChange={(e) => setLatAuto(e.target.checked)} /> Test with the delay measured to Hyperliquid (now {c.costs.latMs} ms)
        </label>
        <label>
          <span>…or this delay, ms</span>
          <input className="ctl mono" value={lat} disabled={latAuto} onChange={(e) => setLat(e.target.value)} style={{ width: 80 }} />
        </label>
        <label className="check">
          <input type="checkbox" checked={calAuto} onChange={(e) => setCalAuto(e.target.checked)} /> Tests follow the live fills (slippage and how often resting orders fill)
        </label>
        {cal && (
          <div className="muted hft-cal-line" data-hft-calib>
            {cal.ready.slip || cal.ready.queue
              ? `Measured: live slippage ${cal.slipGap >= 0 ? "+" : ""}${cal.slipGap.toFixed(2)} bps against paper (${cal.nLiveSlip} live fills) · resting fills ${Math.round(cal.liveRate * 100)} % live vs ${Math.round(cal.paperRate * 100)} % paper → tests use ${cal.used.slipBps.toFixed(2)} bps slippage, queue ×${cal.used.queueX.toFixed(2)}`
              : `Waiting for live fills to measure (${cal.nLiveSlip} taken, ${cal.nLiveRest} resting so far) — tests use ${cal.used.slipBps.toFixed(2)} bps slippage`}
          </div>
        )}
        <label className="check">
          <input type="checkbox" checked={feesAuto} onChange={(e) => setFeesAuto(e.target.checked)} /> Use my own Hyperliquid fees (read from the account once a key is saved)
        </label>
        {s.fees?.fromAccount && (
          <div className="muted hft-cal-line">
            Your account: {s.fees.fromAccount.takerBps} bps taking, {s.fees.fromAccount.makerBps} bps resting
          </div>
        )}
        {s.fees?.error && <div className="muted hft-cal-line">Fees not read: {s.fees.error}</div>}
        <label>
          <span>Order size</span>
          <select className="ctl" value={sizing} onChange={(e) => setSizing(e.target.value as "confidence" | "flat")}>
            <option value="confidence">By confidence and calm (up to the cap below)</option>
            <option value="flat">Always the cap</option>
          </select>
        </label>
        <label>
          <span>Fees, bps: taker / maker</span>
          <span>
            <input className="ctl mono" value={taker} onChange={(e) => setTaker(e.target.value)} style={{ width: 60 }} /> / <input className="ctl mono" value={maker} onChange={(e) => setMaker(e.target.value)} style={{ width: 60 }} />
          </span>
        </label>
        <label className="check">
          <input type="checkbox" checked={daily} onChange={(e) => setDaily(e.target.checked)} /> A summary of the desk on Telegram every day (trades, dollars, edge vs fees vs slippage, best and worst)
        </label>
        <label>
          <span>…at this hour (0–23, your time)</span>
          <input className="ctl mono" value={dailyHour} disabled={!daily} onChange={(e) => setDailyHour(e.target.value)} style={{ width: 80 }} />
        </label>
        <b>Risk gate (live orders)</b>
        {G("orderUsd", "Most in one order, $")}
        {G("coinUsd", "Most held on one coin, $ (0: no cap)")}
        {G("grossUsd", "Most held in all, $ (0: no cap)")}
        {G("perMin", "Orders a minute (0: no cap)")}
        {G("bandBps", "Price band, bps")}
        {G("dayLossUsd", "Stop for the day at a loss of, $ (0: off)")}
        {G("streak", "Pause after this many losses in a row (0: off)")}
        {G("maxSpreadBps", "Widest spread to trade, bps")}
        {G("sameDir", "Live strategies on one coin in one direction (0: no cap)")}
        <button
          className="btn"
          disabled={busy}
          onClick={() =>
            onApply({
              ...(autoCoins ? { coinsN: num(coinsN) } : { coins: coins.split(/[\s,]+/).filter(Boolean) }),
              autoCoins,
              daily,
              dailyHour: num(dailyHour),
              calAuto,
              feesAuto,
              sizing,
              leader,
              pace,
              breed,
              minPerDay: num(minPerDay),
              autoPaper,
              autoStage,
              autoMax: num(autoMax),
              latAuto,
              costs: { ...(latAuto ? {} : { latMs: num(lat) }), takerBps: num(taker), makerBps: num(maker) },
              gate,
            })
          }
        >
          Save
        </button>
      </div>
    </Popover>
  );
}

/** what the HFT strategies hold now, by coin, and what is on its way or resting */
function Exposure({ s }: { s: HftView }) {
  const x = s.exposure;
  const coins = Object.entries(x.byCoin).filter(([, v]) => Math.abs(v) > 0.005);
  const usd = (v: number) => `${v < 0 ? "−" : ""}$${Math.abs(v).toFixed(2)}`;
  return (
    <div className="muted" data-hft-exposure>
      HFT holds {usd(x.heldUsd)} across coins of ${s.gate.cfg.grossUsd}
      {coins.map(([k, v]) => ` · ${k} ${v >= 0 ? "+" : ""}${usd(v)}`).join("")}
      {x.pendingUsd > 0 ? ` · ${usd(x.pendingUsd)} in orders on their way or resting (counted as held)` : ""}
    </div>
  );
}
