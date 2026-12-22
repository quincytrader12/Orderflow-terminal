// The Live desk: only what trades with real money — the Bot Forge's bots set live —
// with their numbers, their charts and the account they trade on; and the connectors and tools
// (accounts, keys, Telegram, wallets, the order ticket, the journal) underneath.
import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import { desktop, type AccountSnapshot, type ForgeBot, type ForgeView, type HftChart, type JournalRow, type SecretRecord } from "../desktop/bridge";
import { PANEL_MAP } from "../panels/registry";
import type { PanelProps } from "../ui/controls";
import { takePendingDrawer } from "../command/drawer";
import { openSwarmWindow } from "../command/SwarmWindow";
import { useForge } from "./ForgeDesk";
import { StrategyCharts, CHART_TFS, type ChartSource } from "./HftCharts";
import { switchUi } from "./ProBar";
import { canPopOut, popOut } from "./Screens";

const usd = (x: number | null | undefined, sign = true) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${sign && x > 0 ? "+" : x < 0 ? "−" : ""}$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const sR = (x: number | null | undefined, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(d)} R`);
const pc = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${Math.round(x * 100)}%`);
const pf = (x: number | null | undefined) => (x === Infinity ? "∞" : x === null || x === undefined || !Number.isFinite(x) ? "—" : x.toFixed(2));
const tone = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "" : x > 0 ? "up" : x < 0 ? "down" : "");
const clock = (t: number) => new Date(t).toLocaleString("en-GB", { hour12: false, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

/** the tools under the desk: the connectors and the trading tools (panel ids) */
const TOOLS: { id: string; label: string }[] = [
  { id: "accounts", label: "Accounts & keys" },
  { id: "telegram", label: "Telegram" },
  { id: "wallet", label: "Wallet" },
  { id: "luno", label: "Luno" },
  { id: "ticket", label: "Order ticket" },
  { id: "tradebook", label: "Trade journal" },
  { id: "alerts", label: "Alerts" },
  { id: "calculator", label: "Calculator" },
  { id: "amt", label: "AMT bots" },
  { id: "journal", label: "Notes" },
  { id: "database", label: "Database" },
];
const toolOf = (t: string | null) => (t && TOOLS.some((x) => x.id === t) ? t : t ? "accounts" : null);

/** one live bot */
interface LiveBot {
  src: "forge";
  id: string;
  name: string;
  coins: string[];
  tf: number | null;
  on: boolean;
  armed: boolean;
  trial: string;
  trades: number;
  winRate: number;
  pf: number;
  sumR: number | null;
  usd: number | null;
  position: string;
  risk: number | null;
  cost: ForgeBot["cost"];
}

function forgeBots(s: ForgeView | null): LiveBot[] {
  return (s?.deployed ?? [])
    .filter((d) => d.mode === "live")
    .map((d: ForgeBot) => ({
      src: "forge",
      id: d.id,
      tf: d.tf ?? null,
      name: d.name,
      coins: d.coins,
      on: d.on,
      armed: !!d.armed,
      trial: d.trial ? (d.trial.state === "trial" ? `trial ${d.trial.n}` : d.trial.state === "paused" ? "paused" : "past trial") : "—",
      trades: d.live?.trades ?? 0,
      winRate: d.live?.winRate ?? NaN,
      pf: d.live?.pf ?? NaN,
      sumR: d.live?.sumR ?? 0,
      usd: d.live?.usd ?? 0,
      risk: d.riskUsd ?? null,
      cost: d.cost ?? null,
      position: d.openOn.length ? d.openOn.map((o) => `${o.dir > 0 ? "long" : "short"} ${o.coin}`).join(", ") : d.resting.length ? `resting ${d.resting.join(", ")}` : "flat",
    }));
}

/** the real cost of a bot's live trades beside the one its test charged */
function CostCell({ c }: { c: LiveBot["cost"] }) {
  const filled = c && c.sent > 0 ? `${c.sent - c.missed} of ${c.sent} entries filled` : "no live entries yet";
  if (!c?.n || c.real === null || c.assumed === null)
    return (
      <td className="num muted" title={`Measured from the exchange's own fills once trades close · ${filled}`}>
        —
      </td>
    );
  return (
    <td className={`num ${c.real > c.assumed + 1 ? "down" : ""}`} title={`Real cost against the test's, over ${c.n} trades · ${filled} · paused by itself when the gap is too large`}>
      {c.real.toFixed(1)} / {c.assumed.toFixed(1)}
    </td>
  );
}

/** the live journal: the Forge's closed live trades */
function useLiveTrades(): JournalRow[] {
  const [rows, setRows] = useState<JournalRow[]>([]);
  useEffect(() => {
    const api = desktop?.journal;
    if (!api) return;
    let live = true;
    const pull = () =>
      void api
        .list({ mode: "live", limit: 400 })
        .then((r) => live && setRows(r.filter((x) => /^forge:/.test(x.strategy_id ?? ""))))
        .catch(() => undefined);
    pull();
    const t = setInterval(pull, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  return rows;
}

/** the live account: the key the Forge trades with, and its balance and positions */
function useLiveAccount() {
  const [key, setKey] = useState<string | null>(null);
  const [keys, setKeys] = useState<SecretRecord[]>([]);
  const [acct, setAcct] = useState<AccountSnapshot | null>(null);
  const [err, setErr] = useState("");
  const reload = useCallback(() => {
    void desktop?.live?.key().then(setKey).catch(() => undefined);
    void desktop?.vault
      .list()
      .then((r) => setKeys(r.filter((x) => x.kind === "exchange" && x.exchange === "hyperliquid")))
      .catch(() => undefined);
  }, []);
  useEffect(reload, [reload]);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!key || !desktop?.ccxt) return setAcct(null);
    let live = true;
    let fails = 0;
    let got = false;
    let t: ReturnType<typeof setTimeout> | undefined;
    const show = (a: AccountSnapshot) => {
      got = true;
      setAcct(a);
    };
    // the last good read is on screen at once; the exchange's answer replaces it when it comes
    void desktop.ccxt.accountNow?.(key).then((a) => live && a && !got && show(a)).catch(() => undefined);
    setLoading(true);
    const pull = () => {
      if (typeof document !== "undefined" && document.hidden) return void (t = setTimeout(pull, 5000));
      desktop!.ccxt
        .account(key)
        .then((a) => {
          if (!live) return;
          fails = 0;
          show(a);
          setErr(Object.values(a.errors ?? {})[0] ?? "");
        })
        .catch((e) => {
          if (!live) return;
          // a slow line is tried again quietly; said only when it goes on, or when the exchange refused the key
          fails++;
          const m = String(e?.message ?? e);
          if (fails >= 4 || !/timed? ?out|did not answer|fetch failed|network|socket|ECONN|ENOTFOUND/i.test(m)) setErr(m);
        })
        .finally(() => {
          if (!live) return;
          setLoading(fails > 0 && fails < 4 && !got);
          t = setTimeout(pull, fails ? Math.min(20_000, 2000 * fails) : 20_000);
        });
    };
    pull();
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [key]);
  const choose = (id: string | null) =>
    desktop?.live
      ?.setKey(id)
      .then((k) => setKey(k))
      .catch((e) => setErr(String(e?.message ?? e)));
  return { key, keys, acct, err, loading, choose, reload };
}

export function LiveDesk({ inWindow = false }: { inWindow?: boolean } = {}) {
  const forge = useForge();
  const trades = useLiveTrades();
  const acct = useLiveAccount();
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [tool, setTool] = useState<string | null>(() => toolOf(takePendingDrawer()));
  const [oldSwarm, setOldSwarm] = useState(false);
  useEffect(() => {
    const open = (e: Event) => {
      takePendingDrawer();
      setTool(toolOf((e as CustomEvent<string>).detail));
      setTimeout(() => document.querySelector("[data-live-tools]")?.scrollIntoView({ block: "start", behavior: "smooth" }), 50);
    };
    window.addEventListener("novus:drawer", open);
    return () => window.removeEventListener("novus:drawer", open);
  }, []);
  // the old crypto swarm keeps running if it was running: it is shown here so it can be stopped
  useEffect(() => {
    const api = desktop?.cswarm;
    if (!api) return;
    let live = true;
    const pull = () => void api.state().then((s) => live && setOldSwarm(!!s?.running)).catch(() => undefined);
    // (its whole state is read for one word: once after the desk is up, then seldom)
    const first = setTimeout(pull, 2500);
    const t = setInterval(pull, 60_000);
    return () => {
      live = false;
      clearTimeout(first);
      clearInterval(t);
    };
  }, []);

  const bots = useMemo(() => forgeBots(forge), [forge]);
  const forgeSrc = useCallback<ChartSource>((id, m, coin, tf) => desktop!.forge!.chart(id, m, coin, tf) as Promise<HftChart>, []);

  const act = (p: Promise<unknown> | undefined, done?: string) => {
    if (!p) return;
    setBusy(true);
    setMsg("");
    p.then(() => done && setMsg(done))
      .catch((e) => setMsg(String(e?.message ?? e)))
      .finally(() => setBusy(false));
  };

  if (!desktop) return <div className="pro-empty">The Live desk runs in the desktop app.</div>;
  const dk = desktop;

  const today = new Date().toISOString().slice(0, 10);
  const dayRows = trades.filter((r) => new Date(r.closed).toISOString().slice(0, 10) === today);
  const dayUsd = dayRows.reduce((a, r) => a + (r.pnl ?? 0), 0);
  const allUsd = trades.reduce((a, r) => a + (r.pnl ?? 0), 0);
  const wins = trades.filter((r) => (r.pnl ?? 0) > 0).length;
  const withR = trades.filter((r) => r.r !== null && Number.isFinite(r.r));
  const sumR = withR.reduce((a, r) => a + (r.r ?? 0), 0);
  const equity = acct.acct?.balances.find((b) => /^USDC?$/.test(b.currency))?.total ?? null;
  const upnl = acct.acct?.positions.reduce((a, p) => a + (p.unrealizedPnl ?? 0), 0) ?? null;
  const openPos = acct.acct?.positions.filter((p) => p.contracts) ?? [];
  const armedF = !!forge?.armed;

  const arm = () => {
    const names = bots.map((b) => b.name);
    if (!acct.key) return setMsg("Choose the live account first.");
    if (!names.length) return setMsg("No Forge bot is set live.");
    if (!window.confirm(`Arm every live bot?\n\nReal orders on Hyperliquid for: ${names.join(", ")}.\n\nEach goes through the risk gate; a bot new to live starts on a smaller trial and pauses itself if live does clearly worse.`)) return;
    act(dk.forge?.arm(true), "All live bots armed.");
  };
  /** arm or disarm one live bot */
  const armOne = (b: LiveBot, on: boolean) => {
    if (on) {
      if (!acct.key) return setMsg("Choose the live account first.");
      if (!window.confirm(`Arm ${b.name}?\n\nIt sends real orders on Hyperliquid (${b.coins.join(" ")}) through the risk gate, starting on a smaller trial.`)) return;
    }
    act(dk.forge?.armBot?.(b.id, on), on ? `${b.name} armed.` : `${b.name} disarmed.`);
  };
  const armedN = bots.filter((b) => b.armed).length;
  const kill = () => {
    if (!window.confirm("Kill switch: cancel every Forge order, close every position it holds at market, and disarm?")) return;
    act(dk.forge?.kill(), "Kill switch: all closed, disarmed.");
  };
  const toPaper = (b: LiveBot) => act(dk.forge?.mode(b.id, "paper"), `${b.name} back on paper.`);

  return (
    <div className={`hft live-desk${inWindow ? " in-window" : ""}`} data-live-desk>
      <div className="hft-bar">
        <span className={`farm-dot ${armedF ? "on" : ""}`} />
        <div className="farm-title">
          <b className="desk-name">LIVE DESK</b>
          <span className="muted">
            {bots.length ? `${bots.length} live` : "Nothing live"} · {armedF ? "armed" : "disarmed"}
          </span>
        </div>
        <span className="grow" />
        <label className="live-acct" title="The Hyperliquid API wallet the Forge trades live with (never the main wallet key)">
          <span className="muted">Account</span>
          <select className="ctl" value={acct.key ?? ""} disabled={busy || armedF} onFocus={acct.reload} onChange={(e) => void acct.choose(e.target.value || null)} data-live-key>
            <option value="">{acct.keys.length ? "— choose —" : "no Hyperliquid key"}</option>
            {acct.keys.map((k) => (
              <option key={k.id} value={k.id}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
        {armedF ? (
          <button className="btn hft-armed" disabled={busy} onClick={() => act(dk.forge?.arm(false), "Every live bot disarmed.")} title="Click to disarm every live bot">
            ● {armedN}/{bots.length} ARMED · DISARM ALL
          </button>
        ) : (
          <button className="btn" disabled={busy || !dk.forge || !bots.length} onClick={arm} data-live-arm-forge>
            Arm all
          </button>
        )}
        {!inWindow && dk.screens && (
          <button className="btn cc-own-window" onClick={() => void openSwarmWindow().then((ok) => ok && switchUi("pro"))} title="The Live desk in its own window, the terminal here">
            ⧉ Own window
          </button>
        )}
        <button className="btn danger hft-kill" disabled={busy} onClick={kill} title="Every Forge order cancelled, every position closed, disarmed" data-live-kill>
          ■ KILL SWITCH
        </button>
      </div>
      {msg && (
        <div className="lab-note" onClick={() => setMsg("")}>
          {msg}
        </div>
      )}
      {acct.err && <div className="lab-note warn">Account: {acct.err}</div>}
      {oldSwarm && (
        <div className="lab-note warn live-old">
          The old crypto swarm is still running.
          <button className="btn ghost" disabled={busy} onClick={() => act(dk.cswarm.stop(false), "Old swarm stopped.")}>
            Stop it
          </button>
        </div>
      )}

      <div className="hft-gauntlet" data-live-stats>
        <div className="hft-pipe">
          <Stat k="Account equity" v={usd(equity, false)} sub={acct.acct?.stale ? `as of ${clock(acct.acct.stale)}` : acct.loading ? "loading…" : undefined} />
          <Stat k="Open P&L" v={usd(upnl)} cls={tone(upnl)} />
          <Stat k="Today" v={usd(dayUsd)} cls={tone(dayUsd)} sub={`${dayRows.length} trades`} />
          <Stat k="Net since live" v={usd(allUsd)} cls={tone(allUsd)} sub={`${trades.length} trades`} />
          <Stat k="Net R" v={withR.length ? sR(sumR, 1) : "—"} cls={tone(sumR)} sub={withR.length ? `${sR(sumR / withR.length)} a trade` : ""} />
          <Stat k="Win rate" v={trades.length ? pc(wins / trades.length) : "—"} />
          <Stat k="Bots live" v={String(bots.length)} />
          <Stat k="Positions" v={String(openPos.length)} sub={openPos.map((p) => p.symbol.split("/")[0]).join(" ")} />
        </div>
      </div>

      <h4 className="hft-h">Live bots</h4>
      {bots.length ? (
        <table className="pro-table compact live-bots" data-live-bots>
          <thead>
            <tr>
              <th>Bot</th>
              <th>Coins</th>
              <th>Stage</th>
              <th className="num">Trades</th>
              <th className="num">Win</th>
              <th className="num">PF</th>
              <th className="num">R</th>
              <th className="num">P&L</th>
              <th className="num" title="What it may risk on a trade: it grows with its record, up to your setting">Risk</th>
              <th className="num" title="Fees and slippage a round trip, bps: real / tested">Cost</th>
              <th>Position</th>
              <th>Real orders</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {bots.map((b) => (
              <tr key={`${b.src}:${b.id}`} className={b.on ? "" : "off"}>
                <td>{b.name}</td>
                <td className="muted">{b.coins.join(" ")}</td>
                <td className="muted">{b.on ? b.trial : "off"}</td>
                <td className="num">{b.trades}</td>
                <td className="num">{pc(b.winRate)}</td>
                <td className="num">{pf(b.pf)}</td>
                <td className={`num ${tone(b.sumR)}`}>{sR(b.sumR, 1)}</td>
                <td className={`num ${tone(b.usd)}`}>{usd(b.usd)}</td>
                <td className="num">{b.risk ? `$${b.risk.toFixed(2)}` : "—"}</td>
                <CostCell c={b.cost} />
                <td>{b.position}</td>
                <td>
                  {b.armed ? (
                    <button className="btn hft-armed live-arm" disabled={busy} onClick={() => armOne(b, false)} title="Click to disarm: no new real orders (an open position keeps its stop and target)" data-live-arm-bot>
                      ● ARMED
                    </button>
                  ) : (
                    <button className="btn live-arm" disabled={busy} onClick={() => armOne(b, true)} title="Arm: this bot sends real orders" data-live-arm-bot>
                      Arm
                    </button>
                  )}
                </td>
                <td>
                  <button className="btn ghost" disabled={busy} onClick={() => toPaper(b)} title="Stop trading it live: back on paper">
                    To paper
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="pro-empty live-empty">Nothing live. Bots go live from the Optimisation desk.</div>
      )}

      {bots.length > 0 && (
        <div className="hft-deployed" data-live-charts>
          {bots.map((b) => (
            <div key={`${b.src}:${b.id}`} className={`hft-win forge-win live ${b.on ? "" : "off"}`}>
              <div className="hft-win-title">
                <span className="hft-win-coin">FORGE</span>
                <span className="hft-win-name">{b.name}</span>
                <span className={`hft-tag ${armedF && b.armed ? "live" : "wait"}`}>{armedF && b.armed ? "ARMED · LIVE" : "DISARMED"}</span>
              </div>
              <StrategyCharts id={b.id} source={forgeSrc} tfs={CHART_TFS} tf0={b.tf} coins={b.coins} equity={false} />
              <div className="hft-win-status">
                <span className={`hft-dot ${b.on ? "live" : ""}`} />
                <span className="hft-win-state">
                  {b.position} · {b.trades} trades · <span className={tone(b.usd)}>{usd(b.usd)}</span>
                </span>
              </div>
            </div>
          ))}
        </div>
      )}

      <h4 className="hft-h">Live trades</h4>
      {trades.length ? (
        <table className="pro-table compact" data-live-trades>
          <thead>
            <tr>
              <th>Closed</th>
              <th>Bot</th>
              <th>Coin</th>
              <th>Side</th>
              <th className="num">Entry</th>
              <th className="num">Exit</th>
              <th className="num">R</th>
              <th className="num">P&L</th>
              <th>Why</th>
            </tr>
          </thead>
          <tbody>
            {trades.slice(0, 30).map((r) => (
              <tr key={r.id}>
                <td className="muted">{clock(r.closed)}</td>
                <td>{r.who}</td>
                <td>{r.coin}</td>
                <td className={r.side === "buy" ? "up" : "down"}>{r.side === "buy" ? "long" : "short"}</td>
                <td className="num">{r.entry ?? "—"}</td>
                <td className="num">{r.exit ?? "—"}</td>
                <td className={`num ${tone(r.r)}`}>{r.r !== null ? sR(r.r) : "—"}</td>
                <td className={`num ${tone(r.pnl)}`}>{usd(r.pnl)}</td>
                <td className="muted">{r.reason ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="muted live-empty">No live trades yet.</div>
      )}

      <Tools tool={tool} onTool={setTool} />
    </div>
  );
}

function Stat({ k, v, sub, cls = "" }: { k: string; v: string; sub?: string; cls?: string }) {
  return (
    <div className="hft-pipe-step on live-stat">
      <span className="hft-pipe-k">{k}</span>
      <b className={cls}>{v}</b>
      {sub ? <span className="muted live-stat-sub">{sub}</span> : null}
    </div>
  );
}

/** the connectors and tools, one at a time under the desk */
function Tools({ tool, onTool }: { tool: string | null; onTool: (t: string | null) => void }) {
  const [cfgs, setCfgs] = useState<Record<string, Record<string, unknown>>>({});
  const def = tool ? PANEL_MAP[tool] : null;
  const Comp = def?.component as ((p: PanelProps<Record<string, unknown>>) => ReactElement) | undefined;
  return (
    <div className="hft-found live-tools" data-live-tools>
      <div className="hft-found-bar">
        <b className="desk-name">CONNECTIONS & TOOLS</b>
        <span className="grow" />
        <div className="hft-seg live-tool-tabs">
          {TOOLS.map((t) => (
            <button key={t.id} className={tool === t.id ? "on" : ""} onClick={() => onTool(tool === t.id ? null : t.id)} data-tool={t.id}>
              {t.label}
            </button>
          ))}
        </div>
        {def && tool && canPopOut(tool) && (
          <button className="btn ghost" onClick={() => void popOut(tool, def.title, { ...(def.defaults as Record<string, unknown>), ...(cfgs[tool] ?? {}) })} title="Open this tool in its own window">
            ⧉ Window
          </button>
        )}
      </div>
      {def && Comp && tool && (
        <div className="live-tool-body">
          <Comp key={tool} config={{ ...(def.defaults as Record<string, unknown>), ...(cfgs[tool] ?? {}) }} setConfig={(p) => setCfgs((c) => ({ ...c, [tool]: { ...(c[tool] ?? {}), ...p } }))} nodeId={`live-${tool}`} />
        </div>
      )}
    </div>
  );
}
