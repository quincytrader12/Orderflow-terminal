// FARM — the edge finder: a strategy farm that runs by itself while the
// terminal is open. Bots are bred from the bot builder's blocks, trained on
// the first 70 % of the history, and must survive the unseen 30 %, the
// steadiness and double-cost checks, 100 random bots, their settings nudged,
// 1,000 shuffles and a significance test that allows for every bot tried. The
// survivors are forward-tested on fresh data; the best five are here, with
// the team that fits together best, what the search has learned and how
// overfit it is — ready to open in the bot builder or deploy to the crypto
// swarm, which is the user's call.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { desktop, type FarmView } from "../desktop/bridge";
import { sendToBot } from "../lab/bridge";
import {
  cardWords,
  etaWords,
  isStar,
  LADDER,
  sizedUp,
  STAGES,
  type FleetItem,
  type PaceBoard,
  type Survivor,
  type Team,
} from "../lab/farm";
import { buildSpec, STYLE_MAP, STYLES, type StyleId } from "../lab/flow";
import { startLabLink, useLab, type Authority } from "../lab/store";
import { testedStats } from "../lab/live";
import { regimeList, withRegimes } from "../lab/regime";
import { Popover, type PanelProps } from "../ui/controls";
import { useZarRate } from "../ui/zarRate";
import { accountWords, DEFAULT_ACCOUNT_USD, needWords, MIN_ORDER_USD } from "../lab/accountFit";
import { Bars, LineChart } from "./charts";
import { HftDesk } from "./HftDesk";
import { ForgeDesk } from "./ForgeDesk";

const pct = (x: number, d = 1) =>
  !Number.isFinite(x)
    ? "—"
    : Math.abs(x) >= 100
      ? `${x > 0 ? ">" : "<−"}10,000%`
      : `${(x * 100).toFixed(d)}%`;
const num = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "—");
const int = (x: number) =>
  Number.isFinite(x) ? Math.round(x).toLocaleString("en-US") : "—";
const ago = (t: number, now: number) => {
  if (!t) return "never";
  const m = Math.round((now - t) / 60_000);
  return m < 1
    ? "just now"
    : m < 60
      ? `${m} min ago`
      : m < 48 * 60
        ? `${Math.round(m / 60)} h ago`
        : `${Math.round(m / 1440)} days ago`;
};
const paceOf = (s: StyleId) => STYLE_MAP[s]?.name.split(" — ")[0] ?? s;
const STAGE_TONE: Record<string, string> = {
  new: "",
  incubating: "muted",
  proving: "up",
  proven: "up b",
  faded: "down",
};

export interface FarmConfig {
  explain: boolean;
  /** each pace's top five: best overall (quality) or best return */
  sort?: "quality" | "return";
  /** the Bot Forge (the default), candle strategies (the edge finder) or the HFT desk */
  view?: "forge" | "candles" | "hft";
}
export const FARM_PANEL_DEFAULTS: FarmConfig = { explain: true };

const PRIORITY_WORDS: Record<string, [string, string]> = {
  smart: ["Share smartly", "Everything runs together — the HFT desk, the Bot Forge and the edge finder — while memory allows. When free memory runs short the edge finder's farm waits first, then the Forge's breeder slows and waits; trading never pauses. Each comes back by itself once there is room (see the memory gauge)."],
  hftOnly: ["HFT only", "The edge finder stays off while the HFT desk runs, and does not start with the terminal — the desk has the computer to itself."],
  hft: ["HFT first", "The edge finder runs, but pauses by itself when memory runs short (under about 900 MB free) and comes back once there is plenty again — never sooner than half an hour after."],
  share: ["Share", "Both run as they are: nothing pauses for the other."],
};

/**
 * On the HFT desk: who gets the computer (HFT first, HFT only, share) and the edge finder (candle
 * strategies) on or off. The desk does not need the edge finder — its feeds, breeder and strategies are
 * its own. Stopped by you, the edge finder stays stopped when the terminal opens again.
 */
function EdgeFinderSwitch({ farm }: { farm: FarmView | null }) {
  const F = desktop?.lab?.farm;
  const H = desktop?.hft;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [prio, setPrio] = useState<string>("smart");
  useEffect(() => {
    let live = true;
    const read = () => void H?.state().then((s) => live && s && setPrio(s.cfg.priority ?? "smart")).catch(() => undefined);
    read();
    const t = setInterval(read, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [H]);
  if (!F) return null;
  const on = !!(farm?.running || farm?.starting);
  const paused = !on && !!farm?.yielded;
  const go = (p: Promise<unknown>) => {
    setBusy(true);
    setErr("");
    p.catch((e) => setErr(String(e?.message ?? e))).finally(() => setBusy(false));
  };
  const state = on ? (farm?.starting ? "starting" : "running") : paused ? "paused for the desk" : "stopped";
  return (
    <span className={`hft-ef${on ? " on" : ""}${paused ? " paused" : ""}`} data-edge-switch>
      <label className="hft-ef-prio" title={PRIORITY_WORDS[prio]?.[1]}>
        Priority
        <select
          className="ctl"
          value={prio}
          disabled={busy || !H}
          onChange={(e) => {
            const v = e.target.value as "smart" | "hft" | "hftOnly" | "share";
            setPrio(v);
            if (H) go(H.config({ priority: v }));
          }}
          data-hft-priority
        >
          {Object.entries(PRIORITY_WORDS).map(([k, [name]]) => (
            <option key={k} value={k}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <span className="hft-ef-dot" aria-hidden />
      <span className="hft-ef-text" title={paused ? farm?.yielded?.why : undefined}>
        Edge finder {state}
      </span>
      {on ? (
        <button className="chip" disabled={busy} onClick={() => go(F.stop())} title="Stop the edge finder (candle strategies) until you start it again — the HFT desk keeps running" data-edge-stop>
          ■ Stop
        </button>
      ) : (
        <button
          className="chip"
          disabled={busy || prio === "hftOnly"}
          onClick={() => go(F.start())}
          title={prio === "hftOnly" ? "HFT only is set: change the priority to run the edge finder" : "Start the edge finder beside the desk"}
          data-edge-start
        >
          ▶ Start
        </button>
      )}
      {err && <span className="down hft-ef-err">{err}</span>}
    </span>
  );
}

export function FarmPanel({ config: c, setConfig }: PanelProps<FarmConfig>) {
  useEffect(() => startLabLink(), []);
  const farm = useLab((s) => s.farm);
  const [sel, setSel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [now, setNow] = useState(Date.now());
  const listed = useRef<Survivor[]>([]);
  const onTeamSel = useCallback((id: string) => {
    if (listed.current.some((x) => x.id === id)) setSel(id);
  }, []);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  // the strategy on show stays on show: it is chosen once (the first listed) and then only by a click
  const shown = useRef<Survivor | null>(null);
  const firstId =
    farm?.tops?.find((b) => b.rows?.length)?.rows[0]?.id ??
    farm?.top?.[0]?.id ??
    null;
  useEffect(() => {
    if (!sel && firstId) setSel(firstId);
  }, [sel, firstId]);
  const view = c.view ?? "forge";
  const viewSwitch = (
    <span className="farm-sort hft-switch" data-view>
      <button className={`chip ${view === "forge" ? "active" : ""}`} onClick={() => setConfig({ view: "forge" })} title="The Bot Forge: ICT, SMC, CRT and Quarterly Theory bots, bred, proven, trained on paper on Hyperliquid" data-view-forge>
        🤖 Bot Forge
      </button>
      <button className={`chip ${view === "hft" ? "active" : ""}`} onClick={() => setConfig({ view: "hft" })} title="The HFT desk: tick-by-tick strategies on the order book and the tape">
        ⚡ HFT desk
      </button>
      <button className={`chip ${view === "candles" ? "active" : ""}`} onClick={() => setConfig({ view: "candles" })} title="The edge finder: strategies on candles (scalping, intraday, swing, position)" data-view-candles>
        Edge finder
      </button>
    </span>
  );
  if (view === "forge")
    return (
      <div className="pro-panel farm" data-farm>
        <div className="farm-head">
          {viewSwitch}
          <EdgeFinderSwitch farm={farm} />
          <span className="grow" />
          <label className="check">
            <input type="checkbox" checked={c.explain} onChange={(e) => setConfig({ explain: e.target.checked })} /> Explain
          </label>
        </div>
        <div className="pro-scroll">
          <ForgeDesk explain={c.explain} />
        </div>
      </div>
    );
  if (view === "hft")
    return (
      <div className="pro-panel farm" data-farm>
        <div className="farm-head">
          {viewSwitch}
          <EdgeFinderSwitch farm={farm} />
          <span className="grow" />
          <label className="check">
            <input type="checkbox" checked={c.explain} onChange={(e) => setConfig({ explain: e.target.checked })} /> Explain
          </label>
        </div>
        <div className="pro-scroll">
          <HftDesk explain={c.explain} />
        </div>
      </div>
    );
  if (!desktop?.lab?.farm)
    return (
      <div className="pro-empty">
        The edge finder runs in the desktop app (it breeds and tests bots on
        years of history, all the time).
      </div>
    );
  if (!farm)
    return <div className="pro-empty">Connecting to the edge finder…</div>;
  const F = desktop.lab.farm;
  const act = (p: Promise<unknown>, done?: string) => {
    setBusy(true);
    setMsg("");
    p.then(() => done && setMsg(done))
      .catch((e) => setMsg(String(e?.message ?? e)))
      .finally(() => setBusy(false));
  };
  // a top five for each pace (a state saved by an earlier version has one list for all)
  const boards: PaceBoard[] =
    farm.tops ??
    (farm.top.length + farm.watch.length
      ? [
          {
            id: "all",
            name: "All paces",
            rows: [...farm.top, ...farm.watch],
            held: farm.survivors,
            live: farm.survivors,
          },
        ]
      : []);
  const kept = farm.kept ?? [];
  const keptIds = new Set(kept.map((x) => x.id));
  // proven and over 200 % a year: the ones offered on the phone, listed whether or not they make a pace's top five
  const stars = farm.stars ?? [];
  const byReturn = c.sort === "return";
  const rowsOf = (b: PaceBoard) => (byReturn ? b.byRet ?? b.rows : b.rows);
  const all = [...kept, ...stars, ...boards.flatMap((b) => rowsOf(b)), ...boards.flatMap((b) => b.byRet ?? [])];
  listed.current = all;
  const found = all.find((s) => s.id === sel) ?? null;
  if (found) shown.current = found;
  // one that has left the lists since it was picked stays on show until another is clicked
  const pick =
    found ?? (sel && shown.current?.id === sel ? shown.current : null) ?? all[0] ?? null;
  const rankOf = (s: Survivor) => {
    for (const b of boards) {
      const i = rowsOf(b).findIndex((r) => r.id === s.id);
      if (i >= 0) return { n: i + 1, pace: b.name };
    }
    const k = stars.findIndex((r) => r.id === s.id);
    if (k >= 0) return { n: k + 1, pace: "⭐ Stars" };
    return null;
  };
  const running = farm.running;
  const starting = !!farm.starting;
  return (
    <div className="pro-panel farm" data-farm>
      <div className="farm-head">
        <span
          className={`farm-dot ${running ? "on" : starting ? "wait" : ""}`}
        />
        <div className="farm-title">
          <b>Edge finder</b>
          <span className="muted">
            {running
              ? `Running · generation ${int(farm.gen)} · ${int(farm.tried)} bots tried · ${num(farm.rate, 0)} a minute`
              : starting
                ? farm.note || "Starting…"
                : farm.tried
                  ? `Stopped · ${int(farm.tried)} bots tried so far — its survivors are kept`
                  : "Stopped"}
          </span>
        </div>
        {viewSwitch}
        <span className="grow" />
        <AccountBox
          farm={farm}
          busy={busy}
          onSet={(usd, zar) => {
            if (!F.account) return;
            act(F.account(usd, zar), "Strategies are now judged for this account: the lists and the phone show what fits it.");
          }}
        />
        <Settings
          farm={farm}
          busy={busy || starting}
          onApply={(patch) =>
            act(
              F.start(patch),
              "Restarted with the new settings: survivors already found are kept.",
            )
          }
        />
        <span className="farm-sort" data-sort>
          <button className={`chip ${byReturn ? "" : "active"}`} onClick={() => setConfig({ sort: "quality" })} title="Each pace's top five by overall quality: steadiness, fresh data, significance">
            Best overall
          </button>
          <button className={`chip ${byReturn ? "active" : ""}`} onClick={() => setConfig({ sort: "return" })} title="Each pace's top five by a year's return (at 1× or sized up), proven first">
            Best return
          </button>
        </span>
        <label className="check">
          <input
            type="checkbox"
            checked={c.explain}
            onChange={(e) => setConfig({ explain: e.target.checked })}
          />{" "}
          Explain
        </label>
        {running || starting ? (
          <button
            className="btn farm-stop"
            disabled={busy}
            onClick={() =>
              act(
                F.stop(),
                "Stopped. Everything it found is kept; it stays stopped until you start it again.",
              )
            }
          >
            ■ Stop
          </button>
        ) : (
          <button
            className="btn bb2-primary farm-start"
            disabled={busy}
            onClick={() => act(F.start())}
          >
            ▶ Start
          </button>
        )}
      </div>
      {farm.error && <div className="lab-error">{farm.error}</div>}
      {msg && (
        <div className="lab-note" onClick={() => setMsg("")}>
          {msg}
        </div>
      )}
      <div className="pro-scroll">
        <Status farm={farm} now={now} />
        <ArmyBox
          farm={farm}
          explain={c.explain}
          busy={busy || starting}
          onSel={setSel}
          onMsg={setMsg}
          onFocus={(patch) => act(F.start(patch), "Scalping focus: the edge finder now breeds and tests only scalping strategies (1-, 5-, 15-minute and hourly) on these coins — everything it found before is kept.")}
        />
        {c.explain && (
          <div className="farm-intro">
            Every bot is treated as curve-fitted until it proves it is not. The
            edge finder breeds bots from the bot builder’s blocks, trains each
            on the first part of the history, and keeps it only if it survives
            every check of the gauntlet — the last of them the <b>vault</b>: the
            most recent 15 % of the history, which nothing is bred or checked
            on, so a bot that passes has a result on fresh data the moment it
            is found. Each pace has its own population and its own top five.
            One survivor is kept of each kind (pace, strategies, filters):
            copies of a kind are one idea, tested once. It runs by itself while
            the terminal is open; deploying is always your call.
          </div>
        )}

        {boards.length === 0 && (
          <div className="lab-note">
            {running || starting
              ? "No bot has survived every check yet. That is the point: most ideas do not hold up on data they never saw. Leave it running — a strategy appears here the moment one earns it."
              : "Nothing has survived every check yet. Press Start and leave it running while you use the terminal."}
          </div>
        )}
        {kept.length > 0 && (
          <div data-kept>
            <div className="pro-section farm-board-head">
              <span>★ KEPT — THE STRATEGIES YOU CHOSE TO KEEP</span>
              <span className="muted">never dropped · {kept.length}</span>
            </div>
            <Table rows={kept} sel={pick?.id ?? null} onSel={setSel} />
          </div>
        )}
        {stars.length > 0 && (
          <div data-stars>
            <div className="pro-section farm-board-head">
              <span>⭐ STARS — PROVEN AND OVER 200 % A YEAR (OFFERED ON YOUR PHONE)</span>
              <span className="muted">{stars.length} · /stars on Telegram</span>
            </div>
            {c.explain && (
              <div className="lab-line muted">
                Proven on fresh data and over 200 % a year on data they never saw, at 1× or sized up to a 15 % worst drop. Each pace’s top five below is ordered by overall quality (steadiness, fresh data, significance), not by return — so a star can be missing from it.
              </div>
            )}
            <Table rows={stars} sel={pick?.id ?? null} onSel={setSel} />
          </div>
        )}
        {boards.map((b) => (
          <div key={b.id} data-board={b.id}>
            <div className="pro-section farm-board-head">
              <span>
                {b.name.toUpperCase()} — TOP {Math.max(5, rowsOf(b).length)}
                {byReturn ? " BY RETURN" : ""}
              </span>
              <span className="muted">
                {b.live
                  ? `${b.live} standing${b.held > b.live ? ` · ${b.held - b.live} faded` : ""}`
                  : "none standing yet"}
              </span>
            </div>
            {rowsOf(b).length ? (
              <Table rows={rowsOf(b)} sel={pick?.id ?? null} onSel={setSel} />
            ) : (
              <div className="lab-line muted farm-none">
                {running || starting
                  ? "Nothing has survived at this pace yet — it is being bred and tested alongside the others."
                  : "Nothing has survived at this pace yet."}
              </div>
            )}
          </div>
        ))}
        {pick && (
          <Detail
            key={pick.id}
            s={pick}
            rank={rankOf(pick)}
            onMsg={setMsg}
            explain={c.explain}
            kept={keptIds.has(pick.id)}
          />
        )}

        <div className="pro-section">
          THE TEAM POOL — UP TO FIVE TEAMS: ONE SCALPING, ONE INTRADAY AND ONE SWING STRATEGY EACH
        </div>
        {(farm.teams?.length ?? 0) > 0 ? (
          <TeamPool
            teams={farm.teams!}
            explain={c.explain}
            onSel={onTeamSel}
            onMsg={setMsg}
          />
        ) : (
          <div className="lab-line muted farm-none" data-team-none>
            <b>No proven team yet — nothing to deploy.</b> A team is made only of proven edges: each of its scalping, intraday and swing strategies must be significant on the unseen data <i>and</i> have 25 or more trades on fresh data, in profit, with a Sharpe of 0.75 or more.
            {!(farm.cfg.styles.some((x) => x === "scalp" || x === "scalp15") && farm.cfg.styles.some((x) => x === "intraday" || x === "intraday15") && farm.cfg.styles.some((x) => x === "swing" || x === "week")) && " Add the scalping, intraday and swing paces under ⚙ Settings."}
            {(farm.teamWait ?? []).map((w) => (
              <div key={w.pace} data-wait={w.pace}>
                • <b>{w.pace ? w.pace[0].toUpperCase() + w.pace.slice(1) : ""}</b>: {w.proven ? <span className="up">{w.proven} proven edge{w.proven === 1 ? "" : "s"} ✓</span> : "none proven yet"}
                {!w.proven && w.best ? ` — closest: ${w.best.name.split(" · ")[0]} (${w.best.missing.join("; ")})` : !w.proven ? " — nothing standing yet" : ""}
              </div>
            ))}
          </div>
        )}

        {farm.fleet.length > 0 && (
          <>
            <div className="pro-section">
              THE LIVE FLEET — YOUR DEPLOYED STRATEGIES ON FRESH DATA
            </div>
            <Fleet fleet={farm.fleet} top={farm.top} onMsg={setMsg} />
          </>
        )}

        <div className="farm-grid">
          <div>
            <div className="pro-section">
              THE GAUNTLET — HOW MANY BOTS GOT THROUGH EACH CHECK
            </div>
            <Funnel farm={farm} explain={c.explain} />
          </div>
          <div>
            <div className="pro-section">
              FRESH DATA — THE SURVIVORS SINCE THEY WERE FOUND
            </div>
            <div className="farm-ladder">
              {LADDER.map((l) => (
                <div
                  key={l.id}
                  className={`farm-rung r-${l.id}`}
                  title={l.plain}
                >
                  <b className="mono">{farm.ladder[l.id] ?? 0}</b>
                  <span>{l.name}</span>
                </div>
              ))}
            </div>
            {c.explain && (
              <div className="lab-line muted">
                A survivor’s fresh-data record starts with the vault and carries
                on into the candles that arrive after it was found. Fewer than 8
                trades there is incubating; 8 or more and in profit is proving;
                25 or more, in profit, with a Sharpe of 0.75 or more is proven —
                and it stays proven while its Sharpe stays above 0.5 and it stays
                in profit, so one trade either way does not flip it. One that
                loses fades and is dropped, and its kind is not tried again.
              </div>
            )}
            <div className="pro-section">THE SEARCH ITSELF</div>
            <Search farm={farm} explain={c.explain} />
          </div>
        </div>

        {(farm.blocks?.length ?? 0) > 0 && (
          <>
            <div className="pro-section">
              WHAT IS WORKING — THE BLOCKS BEHIND THE BOTS THAT GOT FURTHEST
            </div>
            <Blocks farm={farm} explain={c.explain} />
          </>
        )}

        <div className="pro-section">LATEST VERDICTS</div>
        <div className="farm-log">
          {farm.recent.length ? (
            farm.recent.slice(0, 10).map((r, i) => (
              <div
                key={i}
                className={`farm-log-row ${r.at === "proof" ? "up" : ""}`}
              >
                <span className="mono muted">
                  {new Date(r.t).toISOString().slice(11, 16)}
                </span>
                <b>
                  {r.at === "proof"
                    ? "survived"
                    : r.why.startsWith("passed every check")
                      ? "candidate"
                      : `out at: ${STAGES.find((x) => x.id === r.at)?.name.toLowerCase() ?? r.at}`}
                </b>
                <span className="farm-log-name">{r.name}</span>
                <span className="muted">{r.why}</span>
              </div>
            ))
          ) : (
            <div className="lab-line muted">
              Only the bots that trained well face the checks; their verdicts
              appear here.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Funnel({ farm, explain }: { farm: FarmView; explain: boolean }) {
  const max = Math.max(1, farm.funnel.bred);
  return (
    <div className="farm-funnel">
      {STAGES.map((s, i) => {
        const n = farm.funnel[s.id] ?? 0;
        const prev = i ? (farm.funnel[STAGES[i - 1].id] ?? 0) : n;
        return (
          <div
            key={s.id}
            className="farm-step"
            title={s.plain}
            data-stage={s.id}
          >
            <span className="farm-step-name">
              {i + 1}. {s.name}
            </span>
            <span className="farm-bar">
              <i
                style={{
                  width: `${Math.max(n ? 1.5 : 0, Math.sqrt(n / max) * 100)}%`,
                }}
              />
            </span>
            <b className="mono">{int(n)}</b>
            <span className="mono muted">
              {i ? (prev ? pct(n / prev, 0) : "—") : ""}
            </span>
            {explain && <small className="muted">{s.plain}</small>}
          </div>
        );
      })}
    </div>
  );
}

/** how strong the evidence for a survivor is, in a word or two */
// Each part of the screen redraws only when what it shows changed: the edge finder's state
// arrives every second and a half, but its lists change at most every 20 seconds.
const Table = memo(TableView);
const Detail = memo(
  DetailView,
  (a, b) => a.s === b.s && a.rank?.n === b.rank?.n && a.rank?.pace === b.rank?.pace && a.explain === b.explain && a.kept === b.kept && a.onMsg === b.onMsg,
);
const TeamPool = memo(TeamPoolView);
const Fleet = memo(FleetView);

function evidence(s: Survivor): { text: string; tone: string } {
  if (isStar(s)) return { text: "⭐ Proven · over 200 %", tone: "up b" };
  if (s.stage === "proven")
    return { text: s.sig ? "Proven · significant" : s.confirmed ? "Proven · confirmed on new coins" : "Proven on fresh data", tone: "up b" };
  if (s.stage === "proving")
    return { text: s.slip ? "Proving · was proven" : s.sig ? "Proving · significant" : "Proving on fresh data", tone: "up" };
  if (s.sig) return { text: "Significant", tone: "up" };
  return { text: "Candidate", tone: "muted" };
}

function TableView({
  rows,
  sel,
  onSel,
}: {
  rows: Survivor[];
  sel: string | null;
  onSel: (id: string) => void;
}) {
  return (
    <div className="farm-wide">
      <table className="pro-table farm-table">
        <thead>
          <tr>
            <th className="l">#</th>
            <th className="l">STRATEGY</th>
            <th
              className="l"
              title="Proven or proving on fresh data (the vault and the candles since), significant after every kind tried, or a candidate still to prove itself"
            >
              EVIDENCE
            </th>
            <th title="A year’s return on the unseen 30 %, trading one times the account (no leverage)">A YEAR · 1×</th>
            <th title="The same edge sized up until its worst drop on the unseen 30 % would have been 15 %, at most 5× — every loss grows by the same multiple. Simple scaling: compounding and the swarm’s risk rules left out.">SIZED UP</th>
            <th title="Return for the risk on the unseen 30 %">SHARPE</th>
            <th title="Share of its trades on the unseen 30 % that made money, after costs — and how many trades that is. A low win rate can still be a strong edge when the wins are much bigger than the losses (look at the return and the Sharpe with it).">WIN RATE</th>
            <th title="The biggest fall from a high on the unseen 30 %">
              WORST DROP
            </th>
            <th title="Share of months (or weeks) that made money on the unseen 30 %">
              MONTHS UP
            </th>
            <th title="Its result in the vault — the most recent 15 % of the history, which nothing is bred or checked on — and on the candles that have arrived since it was found">
              FRESH DATA
            </th>
            <th title="The chance it is a fluke, allowing for every kind of bot that reached the unseen data (its q-value): under 10 % counts as significant">
              FLUKE ODDS
            </th>
            <th title={`The share of its trades Hyperliquid would take on your account: it takes no order under $${MIN_ORDER_USD}, so a small trade is rounded up to $${MIN_ORDER_USD} while its loss at the stop stays within 2 % of the account, and skipped otherwise. Fits when nine in ten of its trades can be placed; only those are offered on the phone.`}>
              FITS ACCOUNT
            </th>
            <th className="l">LADDER</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((s, i) => {
            const ev = evidence(s);
            return (
              <tr
                key={s.id}
                className={sel === s.id ? "sel" : ""}
                onClick={() => onSel(s.id)}
                data-survivor={s.id}
              >
                <td className="l b">{i + 1}</td>
                <td className="l farm-name" title={s.name}>
                  {s.name.split(" · ").slice(0, 2).join(" · ")}
                </td>
                <td className={`l ${ev.tone}`}>{ev.text}</td>
                <td className={`mono ${s.oos.cagr >= 0 ? "up" : "down"}`}>
                  {pct(s.oos.cagr, 0)}
                </td>
                <td className={`mono b ${s.oos.cagr >= 0 ? "up" : "down"}`} data-sized>
                  {(() => {
                    const z = sizedUp(s.oos.cagr, s.oos.maxDD);
                    return `${pct(z.ret, 0)} · ${num(z.lev, 1)}×`;
                  })()}
                </td>
                <td className="mono">{num(s.oos.sharpe)}</td>
                <td className="mono" data-winrate>
                  {Number.isFinite(s.oos.winRate) ? `${pct(s.oos.winRate, 0)} · ${s.oos.trades} tr` : "—"}
                </td>
                <td className="mono down">{pct(-s.oos.maxDD)}</td>
                <td className="mono">{pct(s.periods.up, 0)}</td>
                <td
                  className={`mono ${s.forward && s.forward.trades ? (s.forward.ret >= 0 ? "up" : "down") : "muted"}`}
                >
                  {s.forward && s.forward.trades
                    ? `${pct(s.forward.ret)} · ${s.forward.trades} tr · ${num(s.forward.days, 0)} d`
                    : "waiting"}
                </td>
                <td className={`mono ${s.sig ? "up" : "muted"}`}>
                  {s.q === undefined
                    ? "—"
                    : s.q < 0.001
                      ? "<0.1%"
                      : pct(s.q, s.q < 0.1 ? 1 : 0)}
                </td>
                <td className={`mono ${s.card?.fit ? (s.card.fit.fits ? "up" : "down") : "muted"}`} data-fit={s.card?.fit ? (s.card.fit.fits ? "yes" : "no") : "unknown"}>
                  {s.card?.fit
                    ? s.card.fit.fits
                      ? `✓ ${pct(s.card.fit.share, 0)}`
                      : `✗ needs ${needWords(s.card.fit)}`
                    : "…"}
                </td>
                <td className={`l ${STAGE_TONE[s.stage] ?? ""}`}>
                  {LADDER.find((l) => l.id === s.stage)?.name ?? s.stage}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function DetailView({
  s,
  rank,
  onMsg,
  explain,
  kept,
}: {
  s: Survivor;
  rank: { n: number; pace: string } | null;
  onMsg: (m: string) => void;
  explain: boolean;
  kept: boolean;
}) {
  const [authority, setAuthority] = useState<Authority>("council");
  const [done, setDone] = useState(false);
  const built = useMemo(() => buildSpec(s.flow), [s]);
  const checks = [
    {
      name: "Trained",
      value: `Sharpe ${num(s.is.sharpe)} on the first 70 % · ${s.is.trades} trades`,
      pass: true,
    },
    {
      name: "Unseen 30 %",
      value: `Sharpe ${num(s.oos.sharpe)} · ${pct(s.oos.totalReturn)} · ${s.oos.trades} trades · win rate ${pct(s.oos.winRate, 0)}`,
      pass: true,
    },
    ...(s.checks
      ? [
          {
            name: "Steady",
            value: `in profit in ${s.checks.thirds} of 3 thirds of the unseen stretch · on ${s.checks.coinsUp} of ${s.checks.coins} coin${s.checks.coins === 1 ? "" : "s"} · ${s.checks.noBest >= 0 ? "+" : ""}${num(s.checks.noBest, 1)} R without its best 5 % of trades`,
            pass: true,
          },
          {
            name: "Double costs",
            value: `Sharpe ${num(s.checks.cost2)} at twice the fees and slippage (${num(s.oos.sharpe)} at normal costs)`,
            pass: s.checks.cost2 > 0,
          },
        ]
      : []),
    {
      name: "100 random bots",
      value: `beat ${s.beat} of 100`,
      pass: s.beat >= 75,
    },
    {
      name: "Settings nudged",
      value: `${s.nudge.kept} of ${s.nudge.tried} still made money`,
      pass: s.nudge.kept >= s.nudge.tried / 2,
    },
    {
      name: "1,000 shuffles",
      value: `unlucky drawdown ${pct(s.mc.dd95, 0)} at 1 % risk a trade · ${pct(s.mc.pLoss, 0)} of orders end lower`,
      pass: true,
    },
    {
      name: "Significant",
      value: `t = ${num(s.oos.t)} · odds it is a fluke, allowing for every kind of bot that reached the unseen data: ${s.q === undefined ? "—" : s.q < 0.001 ? "under 0.1 %" : pct(s.q, 1)} (under 10 % counts)${s.sig ? "" : " — a candidate: fresh data can still prove it"}`,
      pass: s.sig,
    },
    ...(s.vault
      ? [
          {
            name: "The vault",
            value: s.vault.trades
              ? `${pct(s.vault.ret)} over ${s.vault.trades} trade${s.vault.trades === 1 ? "" : "s"} in the ${num(s.vault.days, 0)} most recent days of the history, which nothing was bred or checked on`
              : `no trades in its ${num(s.vault.days, 0)} days yet`,
            pass: s.vault.ret >= 0,
          },
        ]
      : []),
    {
      name: "Fresh data",
      value:
        s.forward && s.forward.trades
          ? `${pct(s.forward.ret)} over ${s.forward.trades} trades in ${num(s.forward.days, 0)} days${s.vault ? " (the vault and the candles since)" : ""} · Sharpe ${num(s.forward.sharpe)}${s.vault && s.forward.trades > s.vault.trades ? ` · ${s.forward.trades - s.vault.trades} of them since it was found` : ""}`
          : "no trades on new candles yet",
      pass: !s.forward || s.forward.ret >= 0,
    },
  ];
  const open = () => {
    sendToBot({
      block: "flow",
      id: "flow",
      from: "the edge finder",
      flow: s.flow,
      name: s.name,
    });
    onMsg(
      `Opened “${s.name}” in the bot builder (BOT): every block shows what it is built of.`,
    );
  };
  const deploy = () => {
    if (!desktop?.lab) return;
    void desktop.lab
      .deploy(
        {
          spec: withRegimes({ ...built.spec, name: s.name }, s.regimes),
          tfH: s.tfH,
          stats: {
            sharpe: s.oos.sharpe,
            t: s.oos.t,
            dsr: s.dsr,
            trades: s.oos.trades,
              ...testedStats(s.oos, s.tfH),
            verdict: `edge finder · ${s.stage}`,
          },
          authority,
        },
        { crypto: true, meme: false },
        s.coins,
      )
      .then(() => {
        setDone(true);
        onMsg(
          `Deployed “${s.name}” to the crypto swarm (${authority === "tested" ? "trades as tested" : "the council decides"}). The edge finder now watches it on fresh data in “The live fleet”.`,
        );
      })
      .catch((e) => onMsg(String(e?.message ?? e)));
  };
  return (
    <div className="farm-detail" data-detail>
      <div className="pro-section">
        {rank ? `${rank.pace.toUpperCase()} #${rank.n} — ` : "NO LONGER LISTED — "}
        {s.name.toUpperCase()}
      </div>
      {s.card && (
        <div className="farm-card" data-card>
          <b>WHAT DEPLOYING IT MEANS</b>
          {cardWords(s.card).map((x) => (
            <div key={x}>• {x}</div>
          ))}
        </div>
      )}
      {s.confirm && (
        <div className={`lab-line ${s.confirmed ? "up" : "muted"}`} data-confirm>
          {s.confirmed ? "✓ Confirmed" : "Not confirmed"} on coins it was never bred on ({s.confirm.coins.join(", ")}): in profit on {s.confirm.up} of {s.confirm.coins.length}, {s.confirm.trades} trades, {pct(s.confirm.ret)} pooled, Sharpe {num(s.confirm.sharpe)} — the chance of that by luck, allowing for every strategy re-tested, {num((s.confirm.q ?? s.confirm.p) * 100, 1)} %.
        </div>
      )}
      {s.stage === "proven" && s.provenAt ? (
        <div className="lab-line up" data-proven-since>
          ✓ Proven on fresh data since {new Date(s.provenAt).toISOString().slice(0, 10)} — it keeps the badge while it stays in profit with a Sharpe above 0.5 there.
        </div>
      ) : s.slip ? (
        <div className="lab-line warn" data-slip>
          ⚠ Was proven until {new Date(s.slip.at).toISOString().slice(0, 16).replace("T", " ")} UTC: {s.slip.why}. It earns the badge back at 25+ trades, in profit, with a Sharpe of 0.75 or more on fresh data.
        </div>
      ) : null}
      <div className="lab-grid2">
        <div>
          <ul className="farm-rules">
            {s.summary.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
          <LineChart
            series={[
              {
                values: s.curve,
                color: "var(--pro-head, #ffd200)",
                width: 1.6,
              },
            ]}
            marker={Math.round(s.curve.length * 0.69)}
            height={150}
            labels={
              <>
                the whole history at unit size · trained left of the line, never
                seen right of it · found{" "}
                {new Date(s.foundAt).toISOString().slice(0, 10)}
              </>
            }
          />
        </div>
        <div>
          <table className="pro-table compact farm-checks">
            <tbody>
              {checks.map((k) => (
                <tr key={k.name}>
                  <td className={`l b ${k.pass ? "up" : "down"}`}>
                    {k.pass ? "✓" : "✕"}
                  </td>
                  <td className="l b">{k.name}</td>
                  <td className="l">{k.value}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {s.periods.list.length > 0 && (
            <Bars
              rows={s.periods.list
                .slice(-12)
                .map((p) => ({
                  label: new Date(p.t).toLocaleDateString(
                    "en-GB",
                    s.periods.unit === "week"
                      ? { day: "2-digit", month: "short", timeZone: "UTC" }
                      : { month: "short", year: "2-digit", timeZone: "UTC" },
                  ),
                  value: p.ret,
                }))}
              format={(v) => pct(v, 1)}
            />
          )}
          <div className="lab-line mono muted">
            {s.periods.unit === "week" ? "weeks" : "months"} on the unseen data:{" "}
            {pct(s.periods.up, 0)} positive · average {pct(s.periods.avg, 1)} ·
            worst {pct(s.periods.worst, 1)}
          </div>
        </div>
      </div>
      <div className="farm-actions">
        <button
          className="btn farm-open"
          onClick={open}
          title="Open it in the bot builder: every block shows what it is built of; test it there for the full read-out and the optimizer"
        >
          Open in the bot builder
        </button>
        <button
          className={`btn${kept ? " active" : ""}`}
          data-keep
          onClick={() =>
            void desktop?.lab?.farm
              ?.pin(s.id, !kept)
              .then(() => onMsg(kept ? `“${s.name}” is no longer kept: it stays while it holds its place.` : `Kept “${s.name}”: it stays on the KEPT list for good, whatever newer strategies or fresh candles do.`))
              .catch((e) => onMsg(String(e?.message ?? e)))
          }
          title="Keep this strategy for good: it is never dropped from the lists, even when newer ones score higher or the candles reload"
        >
          {kept ? "★ Kept" : "☆ Keep"}
        </button>
        <span className="muted">Who decides its trades:</span>
        <button
          className={`chip${authority === "council" ? " active" : ""}`}
          onClick={() => setAuthority("council")}
          title="It proposes; the swarm’s council votes and can block a signal"
        >
          Council decides
        </button>
        <button
          className={`chip${authority === "tested" ? " active" : ""}`}
          onClick={() => setAuthority("tested")}
          title="It takes every signal it was tested on; only Guardian and Risk can stop a trade"
        >
          Trade as tested
        </button>
        <button
          className="btn bb2-primary farm-deploy"
          disabled={done}
          onClick={deploy}
        >
          {done ? "✓ Deployed" : "⇢ Deploy to the crypto swarm"}
        </button>
      </div>
      {explain && s.stage === "new" && (
        <div className="lab-line muted">
          Found{" "}
          {new Date(s.foundAt).toISOString().slice(0, 16).replace("T", " ")}{" "}
          UTC. It has passed every test on history; fresh candles will show
          whether it keeps working. Deploying now is your call — many traders
          wait for “proving”.
        </div>
      )}
    </div>
  );
}

/** the edge finder at a glance: the engine, its data, what is standing, how the search is going */
/** an exchange's error, in words */
function whyWords(e: string): string {
  if (/429|rate.?limit|too many|ddos|exceeded/i.test(e)) return "the exchange asked for fewer requests a minute (a rate limit) — it waits five minutes before trying again.";
  if (/only part of the history/i.test(e)) return "a big download and a slow answer — what came in is kept, and each try carries on from there until it is complete.";
  if (/did not answer|timed? ?out|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|network|fetch failed/i.test(e)) return "no answer from the exchange (the internet connection, or the exchange is slow).";
  return e.length > 160 ? `${e.slice(0, 160)}…` : e;
}

function Status({ farm, now }: { farm: FarmView; now: number }) {
  const d = farm.data;
  const mins = (t: number) => Math.max(0, Math.round((t - now) / 60_000));
  const newest = farm.dataTo
    ? new Date(farm.dataTo).toISOString().slice(0, 16).replace("T", " ")
    : "—";
  const L = farm.ladder;
  const standing = (L.new ?? 0) + (L.incubating ?? 0) + (L.proving ?? 0) + (L.proven ?? 0);
  const bad = !!d && !d.ok;
  return (
    <div className="farm-status" data-status>
      <div>
        <small>ENGINE</small>
        <b className={farm.running ? "up" : "muted"}>
          {farm.running ? "Running" : farm.starting ? "Starting…" : "Stopped"}
        </b>
        <span className="muted">
          {int(farm.tried)} bots tried
          {farm.running ? ` · ${num(farm.rate, 0)} a minute` : ""} · generation{" "}
          {int(farm.gen)}
        </span>
      </div>
      <div data-data={bad ? "healing" : "ok"}>
        <small>DATA</small>
        <b className={bad ? "warn" : "up"}>
          {bad
            ? d!.missing.length
              ? "Some markets missing — retrying"
              : "On saved candles — retrying"
            : "Up to date"}
        </b>
        <span className="muted">
          {bad ? (
            <>
              {[...d!.stale, ...d!.missing].slice(0, 4).join(", ")}
              {d!.stale.length + d!.missing.length > 4 ? "…" : ""} could not be
              refreshed. It carries on with the candles it has and tries again
              {d!.nextTryAt ? ` in ${mins(d!.nextTryAt) || "under 1"} min` : " shortly"} (try{" "}
              {d!.tries + 1}); nothing needs doing.
              {d!.error && <span className="farm-why" data-why> Why: {whyWords(d!.error)}</span>}
            </>
          ) : (
            <>
              newest candle {newest} UTC · loaded {ago(farm.dataAt, now)}
              {d?.nextTryAt ? ` · next check in ${mins(d.nextTryAt)} min` : ""}
              {d?.late?.length ? (
                <span data-late title={d.lateError ? whyWords(d.lateError) : ""}>
                  {` · ${d.late.length} market${d.late.length === 1 ? "" : "s"} missed a refresh (${d.late.slice(0, 2).join(", ")}${d.late.length > 2 ? "…" : ""}); their candles are still recent`}
                </span>
              ) : null}
              {d?.building?.length ? (
                <span data-building title="The 10-second order-flow candles are built from the trades the swarm streams while it runs (and those the charts recorded) — no exchange sells them. Breeding on them starts once a coin has a full day.">
                  {` · order flow building (${d.building.slice(0, 3).join(", ")}${d.building.length > 3 ? "…" : ""} of 24 h)`}
                  {d.recording?.length ? ` — recording ${d.recording.join(" ")} now` : " — not recording yet (starts two minutes after Novus Ordo opens)"}
                </span>
              ) : null}
              {d?.hl && (
                <span data-hl={d.hl.off.length ? "partial" : "on"} title={d.hl.off.length ? `Not on Hyperliquid's prices: ${d.hl.off.join(", ")}${d.hl.error ? ` — ${d.hl.error}` : ""}` : "The recent stretch — the vault and fresh data — is Hyperliquid's own prices and funding"}>
                  {" · "}
                  {d.hl.off.length ? `Hyperliquid prices for ${d.hl.on.length} of ${d.hl.on.length + d.hl.off.length}` : "Hyperliquid prices ✓"}
                </span>
              )}
            </>
          )}
        </span>
      </div>
      <div>
        <small>STANDING</small>
        <b>
          {int(standing)} survivor{standing === 1 ? "" : "s"}
        </b>
        <span className="muted">
          {int(L.proven ?? 0)} proven · {int(L.proving ?? 0)} proving ·{" "}
          {int(L.incubating ?? 0)} incubating · {int(farm.funnel.proof ?? 0)}{" "}
          significant
        </span>
      </div>
      <div>
        <small>SEARCH</small>
        <b>{int(farm.kinds ?? farm.entrants ?? 0)} kinds tested</b>
        <span className="muted">
          {int(farm.dupes ?? 0)} copies skipped · overfit meter{" "}
          {typeof farm.pbo === "number" ? pct(farm.pbo, 0) : "—"} ·{" "}
          {farm.cfg.coins.join(" ")}
        </span>
      </div>
    </div>
  );
}

/** the search itself: how overfit it is, how many kinds of bot it keeps, how many reached the unseen data */
function Search({ farm, explain }: { farm: FarmView; explain: boolean }) {
  const p = farm.pbo;
  const has = typeof p === "number" && Number.isFinite(p);
  const tone = !has ? "muted" : p! < 0.25 ? "up" : p! < 0.5 ? "warn" : "down";
  const word = !has
    ? "not measured yet"
    : p! < 0.25
      ? "low — the bots that train best tend to stay ahead on other data"
      : p! < 0.5
        ? "moderate — training rank carries over only partly"
        : "high — the best bot in training is no better than the rest on other data: there may be no edge to find in these coins and paces";
  return (
    <div className="farm-search" data-search>
      <div className="farm-meter" title="Probability of backtest overfitting (Bailey, Borwein, López de Prado & Zhu 2017), by combinatorially symmetric cross-validation over the latest bots that made money in training">
        <span>Overfit meter</span>
        <span className="farm-bar">
          <i className={tone} style={{ width: `${has ? Math.max(2, p! * 100) : 0}%` }} />
        </span>
        <b className={`mono ${tone}`}>{has ? pct(p!, 0) : "—"}</b>
      </div>
      <div className="lab-line">
        <span className={tone}>{word}</span>
      </div>
      <div className="lab-kv mono">
        <span>{int(farm.niches ?? 0)} niches kept</span>
        <span>{int(farm.kinds ?? 0)} kinds reached the unseen data</span>
        <span>{int(farm.dupes ?? 0)} copies skipped</span>
      </div>
      {explain && (
        <div className="lab-line muted">
          The meter cuts the training years into eight stretches and asks, for
          every way of splitting them in half: does the bot that did best on
          one half stay in the top half on the other? The share of splits where
          it does not is the reading — near 50 % or more means the search is
          fitting noise. The significance bar rises with every kind of bot
          that reaches the unseen data, so a long search cannot talk itself
          into a fluke; copies of a kind already held are skipped, so the work
          goes into new ideas.
        </div>
      )}
    </div>
  );
}

/** the blocks the farm has learned are working: it draws these more often */
function Blocks({ farm, explain }: { farm: FarmView; explain: boolean }) {
  const rows = farm.blocks ?? [];
  const KIND: Record<string, string> = {
    strategy: "Strategy",
    model: "Market model",
    join: "How rules are joined",
    risk: "Risk",
  };
  return (
    <div className="farm-wide" data-blocks>
      <table className="pro-table compact farm-blocks">
        <thead>
          <tr>
            <th className="l">BLOCK</th>
            <th className="l">KIND</th>
            <th title="Bots tried with this block">TRIED</th>
            <th title="Of those, how many trained well enough to face the gauntlet">
              FACED THE GAUNTLET
            </th>
            <th title="Of those, how many survived every check">SURVIVED</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((b) => (
            <tr key={`${b.kind}:${b.id}`}>
              <td className="l b">{b.name}</td>
              <td className="l muted">{KIND[b.kind] ?? b.kind}</td>
              <td className="mono">{int(b.tried)}</td>
              <td className="mono">
                {int(b.passed)} · {pct(b.passed / Math.max(1, b.tried), 0)}
              </td>
              <td className={`mono ${b.survived ? "up b" : "muted"}`}>
                {int(b.survived)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {explain && (
        <div className="lab-line muted">
          The farm keeps count for every block and draws the ones that keep
          producing good bots more often. A block that has produced nothing is
          drawn less, never dropped: what fails alone may work in a combination
          not tried yet.
        </div>
      )}
    </div>
  );
}

/** the team pool: up to five teams to choose from */
/** the coins a scalping army trades on by default (the most liquid on Hyperliquid and Binance) */
const ARMY_COINS = ["BTC", "ETH", "SOL", "BNB", "XRP", "DOGE", "AVAX", "LINK"];
const SCALP_STYLES: StyleId[] = ["flow10", "scalp1", "scalp5", "scalp15", "scalp"];
const tfOf = (tfH: number) => (tfH <= 1 / 60 + 1e-9 ? "1m" : tfH <= 1 / 12 + 1e-9 ? "5m" : tfH <= 0.25 + 1e-9 ? "15m" : tfH <= 1 ? "1h" : `${tfH}h`);

/**
 * The scalping army: proven scalping strategies that fit into each other (none moving with
 * another), each on its own coins, deployed together and run by the swarm at the same time.
 * While it forms: who is in so far, and the recruits on their way with what each still needs.
 */
function ArmyBox({ farm, explain, busy, onSel, onMsg, onFocus }: { farm: FarmView; explain: boolean; busy: boolean; onSel: (id: string) => void; onMsg: (m: string) => void; onFocus: (patch: Partial<FarmView["cfg"]>) => void }) {
  const a = farm.army ?? null;
  const recruits = farm.armyRecruits ?? [];
  const deployed = useLab((st) => st.status?.deployed ?? []);
  const [working, setWorking] = useState(false);
  const focused = farm.cfg.styles.every((x) => SCALP_STYLES.includes(x));
  const left = a ? a.members.filter((m) => !deployed.some((d) => d.name === m.name)) : [];
  const deploy = async (authority: "tested" | "council") => {
    const F = desktop?.lab?.farm;
    if (!a || !F?.deployArmy) return;
    if (!confirm(`Deploy the scalping army to the crypto swarm?\n\n${a.members.map((m) => `• ${m.name}`).join("\n")}\n\nThe swarm then trades ${a.coins.slice(0, 8).join(", ")} with up to ${Math.min(8, a.members.length)} positions at once — each risking less, so the account's risk stays what it was. Each member starts on probation at ¼ size. ${authority === "tested" ? "Each trades as tested (only Guardian and Risk can stop a trade)." : "The council can block a signal it disagrees with."}`)) return;
    setWorking(true);
    try {
      const r = await F.deployArmy(authority);
      onMsg(`The scalping army is deployed: ${r.added} new of ${r.members} members. The swarm trades ${r.coins.join(", ")}, up to ${r.maxOpen} positions at once.`);
    } catch (e) {
      onMsg(String((e as Error)?.message ?? e));
    } finally {
      setWorking(false);
    }
  };
  return (
    <div className="farm-army" data-army={a ? (a.ready ? "ready" : "forming") : "none"}>
      <div className="pro-section farm-board-head">
        <span>⚔️ THE SCALPING ARMY — PROVEN SCALPERS THAT TRADE TOGETHER, AS ONE UNIT, ON MANY COINS AT ONCE</span>
        <span className="muted">
          {a ? `${a.members.length} member${a.members.length === 1 ? "" : "s"} · ${a.coins.length} coins` : "forming"}{" "}
          <button
            className={`chip ${focused ? "active" : ""}`}
            disabled={busy || focused}
            data-army-focus
            title="Point the whole edge finder at scalping: it breeds and tests only 1-, 5-, 15-minute and hourly scalping strategies, on up to eight of the most liquid coins. What it found before is kept."
            onClick={() => onFocus({ styles: SCALP_STYLES, coins: [...new Set([...farm.cfg.coins, ...ARMY_COINS])].slice(0, 8) })}
          >
            {focused ? "⚡ Scalping focus on" : "⚡ Scalping focus"}
          </button>
        </span>
      </div>
      {explain && (
        <div className="lab-line muted">
          The edge finder picks scalping strategies one by one, best first — the steadiest on data they never saw, a high win rate counting in — and lets each next one in only if it does not move with any member already in and the army is at least as strong with it. Each member keeps its own coins (its best, shared out so no two wait on each other for a coin), so they trade different markets at the same time; each carries the same share of the risk, and each sits out the market regimes it lost in on data it never saw. Recruits are paper-traded live by the swarm on every coin it watches — 25 paper trades in profit and steady prove one faster; losing on paper fades it. A deployed member that is paused for drifting (or retired) is left out, the next proven scalper steps up, and the swap is offered on your phone. Only proven edges join: significant on the unseen data (or confirmed on new coins) and proven on fresh data. Every entry is timed by the Microstructure agent.
        </div>
      )}
      {a ? (
        <>
          <div className="farm-team-stats">
            <div>
              <small>TOGETHER · SHARPE</small>
              <b className={`mono ${a.sharpe >= 1.5 ? "up" : ""}`}>{num(a.sharpe)}</b>
              <span className="muted">best member alone {num(a.solo.sharpe)}</span>
            </div>
            <div>
              <small>A YEAR · 1×</small>
              <b className={`mono ${a.ret >= 0 ? "up" : "down"}`}>{pct(a.ret, 0)}</b>
              <span className="muted">worst drop {pct(-a.maxDD)}</span>
            </div>
            <div>
              <small>WIN RATE</small>
              <b className="mono">{a.winRate === null ? "—" : pct(a.winRate, 0)}</b>
              <span className="muted">of all their trades on unseen data</span>
            </div>
            <div>
              <small>TRADES A DAY</small>
              <b className="mono">{a.perDay === null ? "—" : num(a.perDay, a.perDay < 10 ? 1 : 0)}</b>
              <span className="muted">all members · {a.coins.join(" ")}</span>
            </div>
            <div>
              <small>MOVE TOGETHER</small>
              <b className="mono">{num(a.corr)}</b>
              <span className="muted">average correlation · {int(a.days)} days</span>
            </div>
          </div>
          <div className="lab-line muted" data-army-tested>
            {a.replay
              ? `Tested trade by trade: every member's trades replayed in time order under the swarm's rules — ${int(a.replay.taken)} taken; lost ${int(a.replay.lost.coin)} to a coin already held, ${int(a.replay.lost.slots)} to full slots, ${int(a.replay.lost.lean)} to leaning too far one way (at most ${Math.max(2, Math.ceil(Math.min(8, a.members.length) / 2))} on a side). At most ${a.replay.peak} open at once.`
              : "Tested day by day for now — each member's trades are being kept, then the army is tested trade by trade."}
          </div>
          <table className="pro-table compact farm-team-table" data-army-members>
            <thead>
              <tr>
                <th className="l">MEMBER</th>
                <th className="l">CANDLES</th>
                <th className="l" title="Its own coins in the army: its best on the unseen data, kept apart from the other members' so no two wait on each other for a coin">ITS COINS</th>
                <th title="Share of its trades on the unseen data that made money, after costs">WIN RATE</th>
                <th title="Its share of the army's risk: inverse volatility, so each member carries the same risk">SHARE OF RISK</th>
                <th className="l" title="The market regimes it sits out live: those where it lost on data it never saw (volatility against the last 200 candles; trending or ranging by how straight the price moved)">SITS OUT</th>
                <th title="Its record on fresh data: the vault and the candles since it was found">FRESH DATA</th>
                <th title="Starter army: until it is deployed, the army is paper-traded live on each member's own coins (swarm running or not) — never an order. Shown here only: it does not count toward proven.">ON PAPER</th>
                <th className="l">STAGE</th>
              </tr>
            </thead>
            <tbody>
              {a.members.map((m) => (
                <tr key={m.id} onClick={() => onSel(m.id)} data-member={m.id}>
                  <td className="l b farm-name" title={m.name}>
                    {m.name.split(" · ").slice(0, 2).join(" · ")}
                    {deployed.some((d) => d.name === m.name) ? <span className="up"> · ✓ deployed</span> : null}
                  </td>
                  <td className="l muted">{tfOf(m.tfH)}</td>
                  <td className="l muted" title={`tested on ${(m.coins ?? []).join(" ")}`} data-member-coins>{(m.assigned?.length ? m.assigned : m.coins ?? []).join(" ")}</td>
                  <td className="mono">{Number.isFinite(m.oos?.winRate) ? `${pct(m.oos.winRate!, 0)} · ${m.oos.trades} tr` : "—"}</td>
                  <td className="mono">{pct(m.weight, 0)}</td>
                  <td className="l muted" data-member-sits>{regimeList(m.regimes?.blocked) || "—"}</td>
                  <td className="mono">{m.fresh ? `${pct(m.fresh.ret)} · ${m.fresh.trades} tr` : "—"}</td>
                  <td className="mono" data-member-paper>
                    {farm.starterPaper?.[m.id]?.trades ? (
                      <span className={farm.starterPaper[m.id].ret >= 0 ? "up" : "down"}>
                        {pct(farm.starterPaper[m.id].ret, 1)} · {farm.starterPaper[m.id].trades} tr
                      </span>
                    ) : deployed.some((d) => d.name === m.name) ? (
                      "live"
                    ) : (
                      "waiting"
                    )}
                  </td>
                  <td className={`l ${STAGE_TONE[m.stage] ?? ""}`}>{LADDER.find((l) => l.id === m.stage)?.name ?? m.stage}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {a.ready ? (
            <div className="farm-army-go">
              {left.length ? (
                <>
                  <button className="btn bb2-primary" disabled={working || busy} data-army-deploy onClick={() => void deploy("tested")}>
                    ⚔️ Deploy the army · trade as tested
                  </button>
                  <button className="btn" disabled={working || busy} onClick={() => void deploy("council")}>
                    Deploy · council decides
                  </button>
                  <span className="muted">
                    up to {Math.min(8, a.members.length)} positions at once, each risking {pct(2 / Math.max(2, Math.min(8, a.members.length)), 0)} of the usual — the account's risk stays what it was
                  </span>
                </>
              ) : (
                <span className="up">✓ The whole army is deployed — it trades when the swarm runs.</span>
              )}
            </div>
          ) : (
            <div className="lab-line muted">
              <StarterLine a={a} paper={farm.starterPaper} />
              Forming: {a.members.length < 3 ? `${a.members.length} of 3 members needed` : `Sharpe together ${num(a.sharpe)} (needs 1.5)`}
              {a.members.some((m) => !m.card?.fit?.fits) ? " · a member does not fit the account yet" : ""} — it is offered on your phone (/army) the moment it is ready.
            </div>
          )}
        </>
      ) : (
        <div className="lab-line muted farm-none">
          No proven scalping strategy yet.{" "}
          {focused ? "The edge finder is breeding scalpers only — leave it running." : "Press ⚡ Scalping focus to point the whole edge finder at scalping."}
        </div>
      )}
      {recruits.length > 0 && (
        <div className="farm-army-recruits" data-army-recruits>
          <small className="muted">ON THEIR WAY</small>
          {recruits.slice(0, 5).map((r) => (
            <div key={r.id} className="lab-line" onClick={() => onSel(r.id)}>
              <b>{r.name.split(" · ")[0]}</b> <span className="muted">· {paceOf(r.style)} · {LADDER.find((l) => l.id === r.stage)?.name ?? r.stage}{Number.isFinite(r.winRate) ? ` · wins ${pct(r.winRate!, 0)}` : ""}</span>
              <div className="muted">needs: {r.missing.join("; ") || "time on fresh data"}</div>
              {r.eta !== undefined && (
                <div className="muted" data-recruit-eta title="At the pace it trades — on fresh data or live paper, whichever is faster (its test pace before it has any). Only a guide: the trades still have to come in, in profit and steady.">
                  ⏱ {etaWords(r.eta)}
                </div>
              )}
              {r.shadow && r.shadow.trades > 0 ? (
                <div className="muted" data-recruit-paper>
                  live paper: {r.shadow.trades} trade{r.shadow.trades === 1 ? "" : "s"} · <span className={r.shadow.ret >= 0 ? "up" : "down"}>{pct(r.shadow.ret, 1)}</span> · wins {pct(r.shadow.winRate, 0)}
                </div>
              ) : (
                <div className="muted" data-recruit-paper>live paper: waiting for its first signal (paper-traded live, swarm running or not)</div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** the starter army: the proven members so far, paper-traded together until the full army is ready */
function StarterLine({ a, paper }: { a: NonNullable<FarmView["army"]>; paper?: FarmView["starterPaper"] }) {
  const recs = a.members.map((m) => paper?.[m.id]).filter((r): r is NonNullable<typeof r> => !!r && r.trades > 0);
  const trades = recs.reduce((n, r) => n + r.trades, 0);
  const wins = recs.reduce((n, r) => n + r.winRate * r.trades, 0);
  const ret = recs.length ? recs.reduce((n, r) => n + r.ret, 0) / a.members.length : 0;
  return (
    <div data-army-starter>
      <b>🪖 STARTER ARMY (paper)</b> — the {a.members.length} proven member{a.members.length === 1 ? "" : "s"} so far, paper-traded live together on {a.members.length === 1 ? "its" : "their"} own coins:{" "}
      {trades ? (
        <>
          {trades} trade{trades === 1 ? "" : "s"} · <span className={ret >= 0 ? "up" : "down"}>{pct(ret, 1)}</span> at equal shares · wins {pct(wins / trades, 0)}
        </>
      ) : (
        "waiting for the first signal"
      )}
      . Live deploy waits for the full army.
    </div>
  );
}

function TeamPoolView({
  teams,
  explain,
  onSel,
  onMsg,
}: {
  teams: Team[];
  explain: boolean;
  onSel: (id: string) => void;
  onMsg: (m: string) => void;
}) {
  const [key, setKey] = useState<string>(teams[0]?.key ?? "");
  const team = teams.find((t) => t.key === key) ?? teams[0];
  return (
    <div data-team-pool>
      <div className="farm-chips farm-team-picks">
        {teams.map((t, i) => (
          <button key={t.key} className={`chip${t.key === team.key ? " active" : ""}`} onClick={() => setKey(t.key)} data-team-pick={i}>
            Team {i + 1} · Sharpe {num(t.sharpe)} · {pct(t.ret, 0)} a year{t.ready ? " · ✓ ready" : ""}
          </button>
        ))}
      </div>
      <TeamCard key={team.key} team={team} explain={explain} onSel={onSel} onMsg={onMsg} />
    </div>
  );
}

/** a team: survivors that fit together as one portfolio */
function TeamCard({
  team,
  explain,
  onSel,
  onMsg,
}: {
  team: Team;
  explain: boolean;
  onSel: (id: string) => void;
  onMsg: (m: string) => void;
}) {
  const [authority, setAuthority] = useState<Authority>("council");
  const [busy, setBusy] = useState(false);
  const deployed = useLab((s) => s.status?.deployed ?? []);
  const live = (name: string) => deployed.some((d) => d.name === name);
  const left = team.members.filter((m) => !live(m.name));
  const deployAll = async () => {
    if (!desktop?.lab || !left.length) return;
    if (
      !confirm(
        `Deploy these ${left.length} strategies to the crypto swarm?\n\n${left.map((m) => `• ${m.name}`).join("\n")}\n\nEach trades on its own; the swarm’s risk rules size every trade. You can switch any of them off under DEPL.`,
      )
    )
      return;
    setBusy(true);
    try {
      for (const m of left) {
        const built = buildSpec(m.flow);
        await desktop.lab.deploy(
          {
            spec: withRegimes({ ...built.spec, name: m.name }, m.regimes),
            tfH: m.tfH,
            stats: {
              sharpe: m.oos.sharpe,
              t: m.oos.t,
              dsr: m.dsr,
              trades: m.oos.trades,
              ...testedStats(m.oos, m.tfH),
              verdict: `edge finder · team · ${m.stage}`,
            },
            authority,
          },
          { crypto: true, meme: false },
          m.coins,
        );
      }
      onMsg(
        `Deployed the team (${left.length} strateg${left.length === 1 ? "y" : "ies"}) to the crypto swarm. The edge finder watches each on fresh data in “The live fleet”.`,
      );
    } catch (e) {
      onMsg(String((e as Error)?.message ?? e));
    }
    setBusy(false);
  };
  const lift = team.solo.sharpe > 0 ? team.sharpe / team.solo.sharpe - 1 : NaN;
  return (
    <div className="farm-team" data-team>
      {team.ready && (
        <div className="lab-line up" data-ready>
          ✓ Every member is a proven edge — significant on the unseen data and proven on fresh data — and the team is strong together. With Telegram linked, it is offered on your phone with Deploy buttons.
        </div>
      )}
      <div className="farm-team-stats">
        <div>
          <small>TOGETHER · SHARPE</small>
          <b className="mono up">{num(team.sharpe)}</b>
          <span className="muted">
            best member alone {num(team.solo.sharpe)}
            {Number.isFinite(lift) ? ` (${lift >= 0 ? "+" : ""}${pct(lift, 0)})` : ""}
          </span>
        </div>
        <div>
          <small>WORST DROP</small>
          <b className="mono down">{pct(-team.maxDD)}</b>
          <span className="muted">best member alone {pct(-team.solo.maxDD)}</span>
        </div>
        <div>
          <small>A YEAR · SIZED UP</small>
          <b className={`mono ${team.ret >= 0 ? "up" : "down"}`}>{pct(sizedUp(team.ret, team.maxDD).ret, 0)}</b>
          <span className="muted">
            {pct(team.ret, 0)} at 1× · {num(sizedUp(team.ret, team.maxDD).lev, 1)}× for a {pct(-sizedUp(team.ret, team.maxDD).maxDD, 0)} worst drop
          </span>
        </div>
        <div>
          <small>MOVE TOGETHER</small>
          <b className="mono">{num(team.corr)}</b>
          <span className="muted">average correlation · {int(team.days)} days</span>
        </div>
      </div>
      <table className="pro-table compact farm-team-table">
        <thead>
          <tr>
            <th className="l">MEMBER</th>
            <th className="l">PACE</th>
            <th title="Its share of the team’s risk: inverse volatility, so each member carries the same risk">
              SHARE OF RISK
            </th>
            <th title="Its Sharpe ratio alone, on the team’s days">ALONE</th>
            <th title="Share of its trades on the unseen data that made money, after costs">WIN RATE</th>
            <th title="Its record on fresh data: the vault and the candles since it was found">FRESH DATA</th>
            <th className="l">STAGE</th>
            <th className="l" />
          </tr>
        </thead>
        <tbody>
          {team.members.map((m) => (
            <tr key={m.id} onClick={() => onSel(m.id)} data-member={m.id}>
              <td className="l b farm-name" title={m.name}>
                {m.name.split(" · ").slice(0, 2).join(" · ")}
              </td>
              <td className="l muted">{m.pace ? m.pace[0].toUpperCase() + m.pace.slice(1) : paceOf(m.flow.style)}</td>
              <td className="mono">
                <span className="farm-share">
                  <i style={{ width: `${m.weight * 100}%` }} />
                </span>{" "}
                {pct(m.weight, 0)}
              </td>
              <td className="mono">{num(m.sharpe)}</td>
              <td className="mono">{Number.isFinite(m.oos?.winRate) ? `${pct(m.oos.winRate!, 0)} · ${m.oos.trades} tr` : "—"}</td>
              <td className="mono">{m.fresh ? `${pct(m.fresh.ret)} · ${m.fresh.trades} trades` : "—"}</td>
              <td className={`l ${STAGE_TONE[m.stage] ?? ""}`}>
                {LADDER.find((l) => l.id === m.stage)?.name ?? m.stage}
                {m.sig ? " · significant" : ""}
              </td>
              <td className="l">
                {live(m.name) ? (
                  <span className="up">✓ deployed</span>
                ) : (
                  <button
                    className="btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      sendToBot({ block: "flow", id: "flow", from: "the edge finder", flow: m.flow, name: m.name });
                      onMsg(`Opened “${m.name}” in the bot builder (BOT).`);
                    }}
                  >
                    Open
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="farm-actions">
        <span className="muted">Who decides their trades:</span>
        <button className={`chip${authority === "council" ? " active" : ""}`} onClick={() => setAuthority("council")}>
          Council decides
        </button>
        <button className={`chip${authority === "tested" ? " active" : ""}`} onClick={() => setAuthority("tested")}>
          Trade as tested
        </button>
        <button className="btn bb2-primary farm-team-deploy" disabled={busy || !left.length} onClick={() => void deployAll()}>
          {!left.length ? "✓ The team is deployed" : `⇢ Deploy the team (${left.length})`}
        </button>
      </div>
      {explain && (
        <div className="lab-line muted">
          Strategies that make money at different times smooth each other out:
          together they earn more for the same risk than the best of them alone.
          Each team is one scalping, one intraday and one swing strategy, read
          on the days all three have results on data they were not trained on
          (the unseen stretch, the vault and the candles since). Every member
          must be in profit on those days and no two may move as one; each
          member’s share is set so all carry the same risk. The best five make
          the pool, and a team in it keeps its place unless a new one is clearly
          better — the pool is saved, so it survives restarts and reloads.
          Deploying a team is your call.
        </div>
      )}
    </div>
  );
}

function FleetView({
  fleet,
  top,
  onMsg,
}: {
  fleet: FleetItem[];
  top: Survivor[];
  onMsg: (m: string) => void;
}) {
  const replace = (f: FleetItem) => {
    const s = top.find((t) => t.id === f.replace);
    if (!s || !desktop?.lab) return;
    if (
      !confirm(
        `Replace “${f.name}” with “${s.name}” in the crypto swarm? An open trade it took stays open and is managed by the default rules.`,
      )
    )
      return;
    const built = buildSpec(s.flow);
    void desktop.lab
      .undeploy(f.id)
      .then(() =>
        desktop!.lab.deploy(
          {
            spec: withRegimes({ ...built.spec, name: s.name }, s.regimes),
            tfH: s.tfH,
            stats: {
              sharpe: s.oos.sharpe,
              t: s.oos.t,
              dsr: s.dsr,
              trades: s.oos.trades,
              ...testedStats(s.oos, s.tfH),
              verdict: `edge finder · ${s.stage}`,
            },
            authority: "council",
          },
          { crypto: true, meme: false },
          s.coins,
        ),
      )
      .then(() => onMsg(`Replaced “${f.name}” with “${s.name}”.`))
      .catch((e) => onMsg(String(e?.message ?? e)));
  };
  return (
    <div className="farm-wide">
      <table className="pro-table farm-fleet">
        <thead>
          <tr>
            <th className="l">DEPLOYED</th>
            <th className="l">PACE</th>
            <th className="l">STATUS</th>
            <th>FRESH DATA</th>
            <th className="l">READING</th>
            <th className="l" />
          </tr>
        </thead>
        <tbody>
          {fleet.map((f) => (
            <tr key={f.id} data-fleet={f.status}>
              <td className="l b" title={f.name}>
                {f.name.split(" · ").slice(0, 2).join(" · ")}
              </td>
              <td className="l muted">
                {f.tfH < 1
                  ? `${Math.round(f.tfH * 60)}m`
                  : f.tfH === 24
                    ? "1d"
                    : `${f.tfH}h`}
              </td>
              <td
                className={`l b ${f.status === "healthy" ? "up" : f.status === "fading" ? "down" : f.status === "slipping" ? "warn" : "muted"}`}
              >
                {f.status}
              </td>
              <td
                className={`mono ${f.forward && f.forward.ret >= 0 ? "up" : "down"}`}
              >
                {f.forward && f.forward.trades
                  ? `${pct(f.forward.ret)} · ${f.forward.trades} tr`
                  : "—"}
              </td>
              <td className="l muted">{f.text}</td>
              <td className="l">
                {f.replace &&
                  (f.status === "fading" || f.status === "slipping") && (
                    <button className="btn" onClick={() => replace(f)}>
                      Replace with #
                      {top.findIndex((t) => t.id === f.replace) + 1}
                    </button>
                  )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The account the strategies will trade: typed in rand (or dollars). The returns do not depend
 * on it (they are percentages); Hyperliquid's $10 smallest order does — a strategy whose stops
 * are too wide for the account has trades that can never be placed.
 */
function AccountBox({ farm, busy, onSet }: { farm: FarmView; busy: boolean; onSet: (usd: number, zar: number | null) => void }) {
  const rate = useZarRate();
  const usd0 = farm.cfg.accountUsd ?? DEFAULT_ACCOUNT_USD;
  const zar0 = farm.cfg.accountZar ?? null;
  const [cur, setCur] = useState<"zar" | "usd">(zar0 || !farm.cfg.accountUsd ? "zar" : "usd");
  const [text, setText] = useState(String(zar0 ?? (Number.isFinite(rate) ? Math.round(usd0 * rate) : 1000)));
  useEffect(() => {
    setText(String(cur === "zar" ? (zar0 ?? (Number.isFinite(rate) ? Math.round(usd0 * rate) : 1000)) : usd0));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usd0, zar0, cur]);
  const v = Number(text.replace(/[^0-9.]/g, ""));
  const usd = cur === "zar" ? (Number.isFinite(rate) ? v / rate : NaN) : v;
  const ok = Number.isFinite(usd) && usd >= 1;
  return (
    <Popover label={`💰 ${accountWords(usd0, zar0)}`} title="The account the strategies will trade (Hyperliquid's $10 smallest order decides which fit)" align="right">
      <div className="farm-settings farm-account" data-account>
        <label>
          <span>Your account on Hyperliquid</span>
          <span className="farm-account-row">
            <button className={`chip${cur === "zar" ? " active" : ""}`} onClick={() => setCur("zar")}>Rand</button>
            <button className={`chip${cur === "usd" ? " active" : ""}`} onClick={() => setCur("usd")}>Dollars</button>
            <input className="ctl mono" inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && ok && onSet(usd, cur === "zar" ? v : null)} style={{ width: 110 }} />
          </span>
        </label>
        <div className="muted">
          {cur === "zar"
            ? Number.isFinite(rate)
              ? `≈ $${usd.toFixed(2)} at R${rate.toFixed(2)} a dollar`
              : "Waiting for the rand rate…"
            : Number.isFinite(rate) && ok
              ? `≈ R${Math.round(usd * rate).toLocaleString("en-US")}`
              : ""}
        </div>
        <p className="muted">
          The returns shown are percentages: the same on R500 as on R5 million. What your account changes is which strategies can trade it. Hyperliquid takes no order under ${MIN_ORDER_USD}, so a small trade is rounded up to ${MIN_ORDER_USD} — but only while its loss at the stop stays within 2 % of the account. A strategy with wide stops (swing, position) on a small account has trades that can never be placed. Each strategy shows the share of its trades that fit; the phone only offers the ones where nine in ten do.
        </p>
        <button className="btn" disabled={busy || !ok} onClick={() => onSet(usd, cur === "zar" ? v : null)}>
          Judge strategies for this account
        </button>
      </div>
    </Popover>
  );
}

function Settings({
  farm,
  busy,
  onApply,
}: {
  farm: FarmView;
  busy: boolean;
  onApply: (patch: Partial<FarmView["cfg"]>) => void;
}) {
  const [coins, setCoins] = useState(farm.cfg.coins.join(" "));
  const [styles, setStyles] = useState<StyleId[]>(farm.cfg.styles);
  const [sides, setSides] = useState(farm.cfg.sides);
  const [pace, setPace] = useState(farm.cfg.pace);
  const [maxDD, setMaxDD] = useState(farm.cfg.maxDD);
  const [hl, setHl] = useState(farm.cfg.hl !== false);
  useEffect(() => {
    setCoins(farm.cfg.coins.join(" "));
    setStyles(farm.cfg.styles);
    setSides(farm.cfg.sides);
    setPace(farm.cfg.pace);
    setMaxDD(farm.cfg.maxDD);
    setHl(farm.cfg.hl !== false);
  }, [farm.cfg]);
  const toggle = (id: StyleId) =>
    setStyles((xs) =>
      xs.includes(id) ? xs.filter((x) => x !== id) : [...xs, id],
    );
  return (
    <Popover
      label="⚙ Settings"
      title="Coins, paces, sides and speed"
      align="right"
    >
      <div className="farm-settings">
        <label>
          <span>Coins (up to 8)</span>
          <input
            className="ctl mono"
            value={coins}
            onChange={(e) => setCoins(e.target.value.toUpperCase())}
          />
        </label>
        <div>
          <span>Paces to breed (each needs its own candles)</span>
          <div className="farm-chips">
            {STYLES.map((s) => (
              <button
                key={s.id}
                className={`chip${styles.includes(s.id) ? " active" : ""}`}
                onClick={() => toggle(s.id)}
                title={s.plain}
                data-style={s.id}
              >
                {s.name.split(" — ")[0]} · {s.timeframe}
              </button>
            ))}
          </div>
        </div>
        <div className="farm-chips">
          <span>Prices</span>
          <button
            className={`chip${hl ? " active" : ""}`}
            onClick={() => setHl(true)}
            title="The years of history from Binance, with Hyperliquid's own recent candles and funding joined on: the vault and fresh data — what decides proven — are the market the swarm trades"
          >
            Hyperliquid (what the swarm trades)
          </button>
          <button className={`chip${!hl ? " active" : ""}`} onClick={() => setHl(false)} title="Binance and the other exchanges only">
            Other exchanges only
          </button>
        </div>
        <div className="farm-chips">
          <span>Direction</span>
          <button
            className={`chip${sides === "both" ? " active" : ""}`}
            onClick={() => setSides("both")}
          >
            Long and short
          </button>
          <button
            className={`chip${sides === "long" ? " active" : ""}`}
            onClick={() => setSides("long")}
          >
            Long only
          </button>
        </div>
        <div className="farm-chips">
          <span>Speed</span>
          <button
            className={`chip${pace === "gentle" ? " active" : ""}`}
            onClick={() => setPace("gentle")}
            title="Uses about half of one processor core: the terminal stays smooth"
          >
            Gentle
          </button>
          <button
            className={`chip${pace === "balanced" ? " active" : ""}`}
            onClick={() => setPace("balanced")}
            title="One processor core plus up to two helper threads, leaving cores free: several times more bots an hour, the terminal stays smooth"
          >
            Balanced
          </button>
          <button
            className={`chip${pace === "full" ? " active" : ""}`}
            onClick={() => setPace("full")}
            title="Every spare processor core (helper threads, as many as your computer's cores and free memory allow): the most bots an hour. The tests are the same at every speed."
          >
            Full
          </button>
          {farm.running && (farm.threads ?? 1) > 1 && <span className="muted">breeding on {farm.threads} threads</span>}
        </div>
        <div className="farm-chips">
          <span>Shuffle drawdown limit</span>
          {[0.15, 0.2, 0.25, 0.3].map((v) => (
            <button
              key={v}
              className={`chip${maxDD === v ? " active" : ""}`}
              onClick={() => setMaxDD(v)}
            >
              {Math.round(v * 100)} %
            </button>
          ))}
        </div>
        <button
          className="btn bb2-primary"
          disabled={busy || !styles.length}
          onClick={() => {
            onApply({
              coins: coins.split(/[\s,]+/).filter(Boolean),
              styles,
              sides,
              pace,
              maxDD,
              hl,
            });
            // the settings box closes: the results are right under it
            document.body.dispatchEvent(
              new MouseEvent("mousedown", { bubbles: true }),
            );
          }}
        >
          Apply and run
        </button>
      </div>
    </Popover>
  );
}

/** the edge finder at a glance, for the research screen */
export function FarmStrip({ onOpen }: { onOpen: () => void }) {
  useEffect(() => startLabLink(), []);
  const farm = useLab((s) => s.farm);
  if (!farm || !desktop?.lab?.farm) return null;
  return (
    <div className="farm-strip" data-farm-strip>
      <span className={`farm-dot ${farm.running ? "on" : ""}`} />
      <b>Edge finder</b>
      <span className="muted">
        {farm.running
          ? `running · ${int(farm.tried)} bots tried`
          : `stopped · ${int(farm.tried)} tried`}{" "}
        ·{" "}
        {farm.top.length
          ? `top ${farm.top.length}: ${farm.top.map((s, i) => `#${i + 1} ${s.name.split(" · ")[0]} (${pct(s.oos.cagr, 0)} a year)`).join(" · ")}`
          : "no survivor yet"}
      </span>
      <span className="grow" />
      <button className="btn" onClick={onOpen}>
        Open FARM
      </button>
    </div>
  );
}
