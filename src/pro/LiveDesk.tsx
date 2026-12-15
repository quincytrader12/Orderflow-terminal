// The Live desk: only what trades with real money — the Bot Forge's and the HFT desk's bots set live —
// with their numbers, their charts and the account they trade on; and the connectors and tools
// (accounts, keys, Telegram, wallets, the order ticket, the journal) underneath.
import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import { desktop, type AccountSnapshot, type ForgeBot, type ForgeView, type HftChart, type HftDeployed, type HftView, type JournalRow, type SecretRecord } from "../desktop/bridge";
import { PANEL_MAP } from "../panels/registry";
import type { PanelProps } from "../ui/controls";
import { takePendingDrawer } from "../command/drawer";
import { openSwarmWindow } from "../command/SwarmWindow";
import { useForge } from "./ForgeDesk";
import { useHft } from "./HftDesk";
import { StrategyCharts, type ChartSource } from "./HftCharts";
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

/** one live bot, from either desk */
interface LiveBot {
  src: "forge" | "hft";
  id: string;
  name: string;
  coins: string[];
  on: boolean;
  trial: string;
  trades: number;
  winRate: number;
  pf: number;
  sumR: number | null;
  netBps: number | null;
  usd: number | null;
  position: string;
}

function forgeBots(s: ForgeView | null): LiveBot[] {
  return (s?.deployed ?? [])
    .filter((d) => d.mode === "live")
    .map((d: ForgeBot) => ({
      src: "forge",
      id: d.id,
      name: d.name,
      coins: d.coins,
      on: d.on,
      trial: d.trial ? (d.trial.state === "trial" ? `trial ${d.trial.n}` : d.trial.state === "paused" ? "paused" : "full size") : "—",
      trades: d.live?.trades ?? 0,
      winRate: d.live?.winRate ?? NaN,
      pf: d.live?.pf ?? NaN,
      sumR: d.live?.sumR ?? 0,
      netBps: null,
      usd: d.live?.usd ?? 0,
      position: d.openOn.length ? d.openOn.map((o) => `${o.dir > 0 ? "long" : "short"} ${o.coin}`).join(", ") : d.resting.length ? `resting ${d.resting.join(", ")}` : "flat",
    }));
}

function hftBots(s: HftView | null, usdOf: Map<string, number>): LiveBot[] {
  return (s?.deployed ?? [])
    .filter((d) => d.mode === "live")
    .map((d: HftDeployed) => {
      const pos = s?.livePos?.[d.coin];
      return {
        src: "hft",
        id: d.id,
        name: d.name,
        coins: [d.coin],
        on: d.on,
        trial: d.trial ? (d.trial.paused ? "paused" : d.trial.done ? "full size" : `trial ${d.trial.live.trades}`) : "—",
        trades: d.trial?.live.trades ?? 0,
        winRate: d.trial?.live.winRate ?? NaN,
        pf: d.trial?.live.pf ?? NaN,
        sumR: null,
        netBps: d.trial?.live.sumNet ?? 0,
        usd: usdOf.get(`hft:${d.id}`) ?? 0,
        position: pos && pos.qty ? `${pos.qty > 0 ? "long" : "short"} ${d.coin} $${Math.abs(pos.usd).toFixed(0)}` : d.resting > 0 ? `${d.resting} resting` : "flat",
      };
    });
}

/** the live journal: the closed live trades of both desks */
function useLiveTrades(): JournalRow[] {
  const [rows, setRows] = useState<JournalRow[]>([]);
  useEffect(() => {
    const api = desktop?.journal;
    if (!api) return;
    let live = true;
    const pull = () =>
      void api
        .list({ mode: "live", limit: 400 })
        .then((r) => live && setRows(r.filter((x) => /^(forge|hft):/.test(x.strategy_id ?? ""))))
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

/** the live account: the key both desks trade with, and its balance and positions */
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
  useEffect(() => {
    if (!key || !desktop?.ccxt) return setAcct(null);
    let live = true;
    const pull = () =>
      void desktop!.ccxt
        .account(key)
        .then((a) => {
          if (!live) return;
          setAcct(a);
          setErr("");
        })
        .catch((e) => live && setErr(String(e?.message ?? e)));
    pull();
    const t = setInterval(pull, 20_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [key]);
  const choose = (id: string | null) =>
    desktop?.live
      ?.setKey(id)
      .then((k) => setKey(k))
      .catch((e) => setErr(String(e?.message ?? e)));
  return { key, keys, acct, err, choose, reload };
}

export function LiveDesk({ inWindow = false }: { inWindow?: boolean } = {}) {
  const forge = useForge();
  const hft = useHft();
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
    pull();
    const t = setInterval(pull, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);

  const usdOf = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of trades) if (r.strategy_id) m.set(r.strategy_id, (m.get(r.strategy_id) ?? 0) + (r.pnl ?? 0));
    return m;
  }, [trades]);
  const bots = useMemo(() => [...forgeBots(forge), ...hftBots(hft, usdOf)], [forge, hft, usdOf]);
  const forgeSrc = useCallback<ChartSource>((id, m, coin) => desktop!.forge!.chart(id, m, coin) as Promise<HftChart>, []);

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

  const nForge = bots.filter((b) => b.src === "forge").length;
  const nHft = bots.length - nForge;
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
  const armedH = !!hft?.armed;
  const killed = hft?.gate.killed;

  const arm = (which: "forge" | "hft") => {
    const names = bots.filter((b) => b.src === which).map((b) => b.name);
    if (!acct.key) return setMsg("Choose the live account first.");
    if (!names.length) return setMsg(`No ${which === "forge" ? "Forge" : "HFT"} bot is set live.`);
    if (!window.confirm(`Arm the ${which === "forge" ? "Bot Forge" : "HFT desk"}?\n\nReal orders on Hyperliquid for: ${names.join(", ")}.\n\nEach goes through its desk's risk gate; a bot new to live starts on a smaller trial and pauses itself if live does clearly worse.`)) return;
    act(which === "forge" ? dk.forge?.arm(true) : dk.hft?.arm(true), "Armed.");
  };
  const kill = () => {
    if (!window.confirm("Kill switch: cancel every Forge and HFT order, close every position they hold at market, and disarm both desks?")) return;
    act(Promise.all([dk.forge?.kill(), dk.hft?.kill()]), "Kill switch: all closed, both desks disarmed.");
  };
  const toPaper = (b: LiveBot) => act(b.src === "forge" ? dk.forge?.mode(b.id, "paper") : dk.hft?.mode(b.id, "paper"), `${b.name} back on paper.`);

  return (
    <div className={`hft live-desk${inWindow ? " in-window" : ""}`} data-live-desk>
      <div className="hft-bar">
        <span className={`farm-dot ${armedF || armedH ? "on" : ""}`} />
        <div className="farm-title">
          <b className="desk-name">LIVE DESK</b>
          <span className="muted">
            {bots.length ? `${bots.length} live · ${nForge} Forge · ${nHft} HFT` : "Nothing live"} · Forge {armedF ? "armed" : "disarmed"} · HFT {killed ? "killed" : armedH ? "armed" : "disarmed"}
          </span>
        </div>
        <span className="grow" />
        <label className="live-acct" title="The Hyperliquid API wallet both desks trade live with (never the main wallet key)">
          <span className="muted">Account</span>
          <select className="ctl" value={acct.key ?? ""} disabled={busy || armedF || armedH} onFocus={acct.reload} onChange={(e) => void acct.choose(e.target.value || null)} data-live-key>
            <option value="">{acct.keys.length ? "— choose —" : "no Hyperliquid key"}</option>
            {acct.keys.map((k) => (
              <option key={k.id} value={k.id}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
        {armedF ? (
          <button className="btn hft-armed" disabled={busy} onClick={() => act(dk.forge?.arm(false), "Forge disarmed.")} title="Click to disarm the Forge">
            ● FORGE ARMED
          </button>
        ) : (
          <button className="btn" disabled={busy || !dk.forge} onClick={() => arm("forge")} data-live-arm-forge>
            Arm Forge
          </button>
        )}
        {armedH ? (
          <button className="btn hft-armed" disabled={busy} onClick={() => act(dk.hft?.arm(false), "HFT disarmed.")} title="Click to disarm the HFT desk">
            ● HFT ARMED
          </button>
        ) : (
          <button className="btn" disabled={busy || !dk.hft} onClick={() => arm("hft")} data-live-arm-hft>
            Arm HFT
          </button>
        )}
        {!inWindow && dk.screens && (
          <button className="btn cc-own-window" onClick={() => void openSwarmWindow().then((ok) => ok && switchUi("pro"))} title="The Live desk in its own window, the terminal here">
            ⧉ Own window
          </button>
        )}
        <button className="btn danger hft-kill" disabled={busy} onClick={kill} title="Every Forge and HFT order cancelled, every position closed, both desks disarmed" data-live-kill>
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
          <Stat k="Account equity" v={usd(equity, false)} />
          <Stat k="Open P&L" v={usd(upnl)} cls={tone(upnl)} />
          <Stat k="Today" v={usd(dayUsd)} cls={tone(dayUsd)} sub={`${dayRows.length} trades`} />
          <Stat k="Net since live" v={usd(allUsd)} cls={tone(allUsd)} sub={`${trades.length} trades`} />
          <Stat k="Net R" v={withR.length ? sR(sumR, 1) : "—"} cls={tone(sumR)} sub={withR.length ? `${sR(sumR / withR.length)} a trade` : ""} />
          <Stat k="Win rate" v={trades.length ? pc(wins / trades.length) : "—"} />
          <Stat k="Bots live" v={String(bots.length)} sub={`${nForge} Forge · ${nHft} HFT`} />
          <Stat k="Positions" v={String(openPos.length)} sub={openPos.map((p) => p.symbol.split("/")[0]).join(" ")} />
        </div>
      </div>

      <h4 className="hft-h">Live bots</h4>
      {bots.length ? (
        <table className="pro-table compact live-bots" data-live-bots>
          <thead>
            <tr>
              <th>Desk</th>
              <th>Bot</th>
              <th>Coins</th>
              <th>Stage</th>
              <th className="num">Trades</th>
              <th className="num">Win</th>
              <th className="num">PF</th>
              <th className="num">R / bps</th>
              <th className="num">P&L</th>
              <th>Position</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {bots.map((b) => (
              <tr key={`${b.src}:${b.id}`} className={b.on ? "" : "off"}>
                <td>
                  <span className={`hft-tag ${b.src === "forge" ? "ready" : "paper"}`}>{b.src === "forge" ? "FORGE" : "HFT"}</span>
                </td>
                <td>{b.name}</td>
                <td className="muted">{b.coins.join(" ")}</td>
                <td className="muted">{b.on ? b.trial : "off"}</td>
                <td className="num">{b.trades}</td>
                <td className="num">{pc(b.winRate)}</td>
                <td className="num">{pf(b.pf)}</td>
                <td className={`num ${tone(b.sumR ?? b.netBps)}`}>{b.sumR !== null ? sR(b.sumR, 1) : `${(b.netBps ?? 0).toFixed(1)} bps`}</td>
                <td className={`num ${tone(b.usd)}`}>{usd(b.usd)}</td>
                <td>{b.position}</td>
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
        <div className="pro-empty live-empty">Nothing live. Set bots live on the Bot Forge or the HFT desk.</div>
      )}

      {bots.length > 0 && (
        <div className="hft-deployed" data-live-charts>
          {bots.map((b) => (
            <div key={`${b.src}:${b.id}`} className={`hft-win ${b.src === "forge" ? "forge-win" : ""} live ${b.on ? "" : "off"}`}>
              <div className="hft-win-title">
                <span className="hft-win-coin">{b.src === "forge" ? "FORGE" : b.coins[0]}</span>
                <span className="hft-win-name">{b.name}</span>
                <span className={`hft-tag ${(b.src === "forge" ? armedF : armedH) ? "live" : "wait"}`}>{(b.src === "forge" ? armedF : armedH) ? "LIVE" : "DISARMED"}</span>
              </div>
              {b.src === "forge" ? <StrategyCharts id={b.id} source={forgeSrc} windows={[5, 15, 30, 60, 240, 720, 1440]} start={60} coins={b.coins} /> : <StrategyCharts id={b.id} />}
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
