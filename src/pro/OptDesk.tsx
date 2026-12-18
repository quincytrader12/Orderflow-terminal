// The Optimisation desk: the Bot Forge's last check before live. What is being optimised now and what is
// in line, what each optimisation changed, and every bot that passed — its backtest and paper equity in
// one chart, its numbers in R and dollars, its grade and test sheet from the optimisation pipeline
// (optimise.mjs: purged walk-forward, lockbox, robustness, PBO, deflated Sharpe) — with Go live and Reject.
// Nothing goes live from anywhere else without passing its latest optimisation (forge.mjs setMode).
import { useEffect, useId, useState } from "react";
import { desktop, type ForgeOpt, type ForgeOptReady, type ForgeOptRun, type ForgeOptReport, type ForgeOptSide, type ForgeFinal } from "../desktop/bridge";
import { useForge } from "./ForgeDesk";

const f = (x: number | null | undefined, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : x.toFixed(d));
const pc = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${Math.round(x * 100)}%`);
const sR = (x: number | null | undefined, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(d)}`);
const pf = (x: number | null | undefined) => (x === Infinity ? "∞" : f(x, 2));
const usd = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${x > 0 ? "+" : x < 0 ? "−" : ""}$${Math.abs(x).toFixed(2)}`);
const tone = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "" : x > 0 ? "up" : x < 0 ? "down" : "");
const clock = (t: number) => new Date(t).toLocaleString("en-GB", { hour12: false, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
const dur = (ms: number | null | undefined) => (ms === null || ms === undefined || !Number.isFinite(ms) ? "—" : ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);
const ago = (t: number, now: number) => (t ? `${dur(now - t)} ago` : "never");

/** the steps of a re-fit, as the breeder thread reports them (breed.mjs retune → optimise.mjs) */
const STEPS: [string, string][] = [
  ["scan", "Pattern scan"],
  ["walk", "Purged walk-forward · 4 folds"],
  ["cpcv", "CPCV · 15 splits · unseen coins"],
  ["fit", "Fit · plateau centres · trust region"],
  ["assess", "Robustness · PBO · deflated Sharpe"],
  ["decide", "Champion vs challenger · lockbox"],
  ["backtest", "Confirm in the real backtest"],
];

/** the side of the comparison a run settled on */
const sideOf = (r: ForgeOptReport | null | undefined, changed?: boolean): ForgeOptSide | null => (r ? ((changed ? r.challenger : r.champion) ?? r.champion ?? null) : null);
const GRADE_WORD: Record<string, string> = { A: "A · LIVE-READY", B: "B · PAPER ONLY", F: "F · FAILED" };
/** grade A is live-ready only once the final check before live passed for its settings */
const gradeWord = (g: string, fin?: ForgeFinal) => (g === "A" && fin?.state !== "passed" ? "A · FINAL CHECK" : GRADE_WORD[g]);
const FINAL_PHASE: Record<string, string> = { base: "scan", delay: "entry delay", jitter: "jitter", noise: "noise", perm: "permutation", queued: "queued" };
/** the final check in a few words */
const finalWord = (fin?: ForgeFinal) =>
  !fin || fin.state === "none" ? "not run" : fin.state === "passed" ? `passed${fin.result?.p != null ? ` · p ${fin.result.p}` : ""}` : fin.state === "failed" ? "failed" : fin.state === "running" ? `${FINAL_PHASE[fin.phase ?? ""] ?? "running"} ${fin.done ?? 0}/${fin.of ?? "?"}` : fin.state === "error" ? "stopped" : "queued";
const finalCls = (fin?: ForgeFinal) => (fin?.state === "passed" ? "up" : fin?.state === "failed" ? "down" : "");
const gradeCls = (g?: string) => (g === "A" ? "ready" : g === "B" ? "trial" : "faded");

export function OptDesk() {
  const s = useForge();
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [sheet, setSheet] = useState<string | null>(null);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const api = desktop?.forge;
  if (!api) return <div className="pro-empty">The Optimisation desk runs in the desktop app.</div>;
  if (!s?.opt) return <div className="pro-empty">The Bot Forge starts about two minutes after the app.</div>;
  const o: ForgeOpt = s.opt;
  const act = (p: Promise<unknown> | undefined, done?: string) => {
    if (!p) return;
    setBusy(true);
    setMsg("");
    p.then(() => done && setMsg(done))
      .catch((e) => setMsg(String(e?.message ?? e)))
      .finally(() => setBusy(false));
  };
  const goLive = (b: ForgeOptReady) => {
    if (b.final?.state !== "passed") {
      act(api.mode(b.id, "live"));
      return;
    }
    const side = sideOf(b.opt?.report, b.opt?.changed);
    const rep = b.opt?.report;
    const notLive = rep && !rep.live ? `\n\nPaper only: its deflated Sharpe is ${f(side?.dsr)} (live needs 0.95 after ${rep.nEff ?? "?"} effective tries) — the edge may still be luck.` : "";
    const warn = (b.confirmed ? "" : `\n\nNot confirmed on paper yet: ${b.gaps.slice(0, 2).join("; ")}.`) + notLive;
    if (!window.confirm(`Set ${b.name} live?${warn}\n\nIt starts on a live trial at a smaller risk beside its paper twin and pauses itself if live does clearly worse. Real orders only while the Forge is armed.`)) return;
    act(api.mode(b.id, "live"), `${b.name} is live (trial).`);
  };
  const reject = (b: ForgeOptReady) => {
    if (!window.confirm(`Reject ${b.name}? It leaves the desk and is not loaded again unless the breeder finds it again.`)) return;
    act(api.reject?.(b.id), `${b.name} rejected.`);
  };
  const confirmed = o.ready.filter((b) => b.confirmed).length;
  return (
    <div className="hft forge opt-desk" data-opt-desk>
      <div className="hft-bar">
        <span className={`farm-dot ${o.job ? "on" : ""}`} />
        <div className="farm-title">
          <b className="desk-name">OPTIMISATION DESK</b>
          <span className="muted">
            {o.job ? `optimising ${o.job.name}` : o.worker ? (o.paused ? `paused · ${o.paused}` : "idle") : "breeder off"} · {o.queue.length} in line · {o.ready.length} passed · {o.live} live
          </span>
        </div>
        <span className="grow" />
        <span className={`hft-tag ${s.armed ? "live" : "wait"}`}>{s.armed ? "FORGE ARMED" : "DISARMED"}</span>
      </div>
      {msg && (
        <div className="lab-note" onClick={() => setMsg("")}>
          {msg}
        </div>
      )}

      <div className="hft-gauntlet" data-opt-stats>
        <div className="hft-pipe">
          <Stat k="Optimising" v={o.job ? "1" : "0"} sub={o.job ? o.job.name : ""} />
          <Stat k="In line" v={String(o.queue.length)} sub={`${o.queue.filter((q) => q.urgent).length} urgent`} />
          <Stat k="Runs · 24 h" v={String(o.day.runs)} />
          <Stat k="Passed · 24 h" v={String(o.day.passed)} cls={o.day.passed ? "up" : ""} sub={`${o.day.changed} re-fitted`} />
          <Stat k="Failed · 24 h" v={String(o.day.failed)} cls={o.day.failed ? "down" : ""} sub={`${o.day.dropped} dropped`} />
          <Stat k="Ready for live" v={String(o.ready.length)} sub={`${confirmed} confirmed on paper`} />
          <Stat k="Live" v={String(o.live)} />
          <Stat k="Risk a trade" v={`$${o.riskUsd}`} sub="1 R" />
        </div>
      </div>

      <div className="opt-now-row">
        <div className="opt-now" data-opt-now>
          <h4 className="hft-h">Now optimising</h4>
          {o.job ? (
            <>
              <div className="opt-now-name">
                <b>{o.job.name}</b>
                <span className="muted">
                  {o.job.type === "learn" ? "lesson test" : o.job.type === "retest" ? "re-test" : "re-fit"} · {dur(now - o.job.at)}
                </span>
              </div>
              <div className="muted opt-why">{o.job.why}</div>
              {o.job.type === "retune" && (
                <div className="opt-steps">
                  {STEPS.map(([id, word], i) => {
                    const at = STEPS.findIndex(([x]) => x === o.job!.step);
                    const state = at > i ? "done" : at === i ? "on" : "";
                    return (
                      <div key={id} className={`opt-step ${state}`}>
                        <span className="opt-step-bar">
                          <span />
                        </span>
                        <span className="opt-step-k">{word}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          ) : (
            <div className="muted opt-idle">{o.worker ? (o.paused ? `Paused: ${o.paused}` : o.queue[0] ? `Next: ${o.queue[0].name} in ${dur(o.queue[0].dueIn)}` : "Nothing due.") : "The breeder thread is not running."}</div>
          )}
        </div>
        <div className="opt-queue" data-opt-queue>
          <h4 className="hft-h">In line · {o.queue.length}</h4>
          {o.queue.length ? (
            <table className="pro-table compact">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Bot</th>
                  <th>Why</th>
                  <th className="num">Due</th>
                </tr>
              </thead>
              <tbody>
                {o.queue.slice(0, 8).map((q, i) => (
                  <tr key={q.id}>
                    <td className="muted">{i + 1}</td>
                    <td>{q.name}</td>
                    <td className={q.urgent ? "warn" : "muted"}>{q.why}</td>
                    <td className="num muted">{q.urgent || q.dueIn <= 0 ? "now" : dur(q.dueIn)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="muted opt-idle">Empty.</div>
          )}
        </div>
      </div>

      <h4 className="hft-h">Passed optimisation · your decision · {o.ready.length}</h4>
      {o.ready.length ? (
        <div className="hft-deployed opt-ready" data-opt-ready>
          {o.ready.map((b) => (
            <ReadyCard key={b.id} b={b} riskUsd={o.riskUsd} now={now} busy={busy} open={sheet === b.id} onSheet={() => setSheet(sheet === b.id ? null : b.id)} onLive={() => goLive(b)} onReject={() => reject(b)} onReopt={() => act(api.reopt?.(b.id), `${b.name} is next in line.`)} />
          ))}
        </div>
      ) : (
        <div className="muted hft-empty">No bot has passed an optimisation yet.</div>
      )}
      {(() => {
        const b = o.ready.find((x) => x.id === sheet);
        const rep = b?.opt?.report;
        const side = sideOf(rep, b?.opt?.changed);
        if (!b || !rep || !side) return null;
        return (
          <>
            <h4 className="hft-h">
              Test sheet · {b.name} · {gradeWord(rep.grade, b.final)}
            </h4>
            <TestSheet rep={rep} side={side} fin={b.final} />
          </>
        );
      })()}

      <h4 className="hft-h">Optimisation log</h4>
      {o.log.length ? (
        <table className="pro-table compact opt-log" data-opt-log>
          <thead>
            <tr>
              <th>When</th>
              <th>Bot</th>
              <th>Why</th>
              <th>Result</th>
              <th className="num">R / trade · 3 wk</th>
              <th className="num">Trades</th>
              <th className="num">PF</th>
              <th className="num">t</th>
              <th>Changed</th>
              <th className="num">Took</th>
            </tr>
          </thead>
          <tbody>
            {o.log.slice(0, 40).map((e, i) => (
              <LogRow key={`${e.at}-${e.id}-${i}`} e={e} />
            ))}
          </tbody>
        </table>
      ) : (
        <div className="muted hft-empty">No optimisation has run yet.</div>
      )}
    </div>
  );
}

function LogRow({ e }: { e: ForgeOptRun }) {
  const bad = e.passes === false || e.outcome === "error";
  return (
    <tr>
      <td className="muted">{clock(e.at)}</td>
      <td>{e.name}</td>
      <td className="muted opt-cell">{e.why}</td>
      <td title={e.report?.decision ?? ""}>
        {e.report?.grade && <span className={`hft-tag ${gradeCls(e.report.grade)}`}>{e.report.grade}</span>} <span className={`hft-tag ${bad ? "faded" : e.changed ? "ready" : "paper"}`}>{e.outcome.toUpperCase()}</span>
      </td>
      <td className="num">
        <span className={tone(e.before?.rec)}>{sR(e.before?.rec)}</span>
        {e.after ? (
          <>
            {" → "}
            <span className={tone(e.after.rec)}>{sR(e.after.rec)}</span>
          </>
        ) : null}
      </td>
      <td className="num">{e.stats?.trades ?? "—"}</td>
      <td className="num">{pf(e.stats?.pf)}</td>
      <td className="num">{f(e.stats?.t, 1)}</td>
      <td className="muted opt-cell" title={e.changes || e.note || ""}>
        {e.changes || e.note || "—"}
      </td>
      <td className="num muted">{dur(e.ms)}</td>
    </tr>
  );
}

function ReadyCard({ b, riskUsd, now, busy, open, onSheet, onLive, onReject, onReopt }: { b: ForgeOptReady; riskUsd: number; now: number; busy: boolean; open: boolean; onSheet: () => void; onLive: () => void; onReject: () => void; onReopt: () => void }) {
  const bt = b.opt?.stats ?? b.test?.all ?? null;
  const held = b.opt?.held ?? b.test?.oos ?? null;
  const paperR = b.paper.sumR ?? 0;
  const rep = b.opt?.report ?? null;
  const side = sideOf(rep, b.opt?.changed);
  return (
    <div className={`hft-win forge-win ${b.confirmed ? "ready" : ""}`} data-opt-card>
      <div className="hft-win-title">
        <span className="hft-win-coin">{b.coins.slice(0, 2).join(" ")}</span>
        <span className="hft-win-name" title={b.words}>
          {b.name}
        </span>
        {rep?.grade && (
          <span className={`hft-tag ${rep.grade === "A" && b.final?.state !== "passed" ? "trial" : gradeCls(rep.grade)}`} title={rep.decision}>
            {gradeWord(rep.grade, b.final)}
          </span>
        )}
        <span className={`hft-tag ${b.confirmed ? "ready" : "trial"}`}>{b.confirmed ? "CONFIRMED" : "PROVING"}</span>
      </div>
      <div className="hft-win-body">
        <div className="hft-win-main">
          <EquityCurve back={b.opt?.curve ?? []} paper={b.paper.curve} split={b.opt?.window?.split ?? null} />
        </div>
        <div className="hft-side">
          <div className="hft-side-rows">
            <Row k="Backtest trades" v={String(bt?.trades ?? "—")} />
            <Row k="Win rate" v={pc(bt?.winRate)} />
            <Row k="Profit factor" v={pf(bt?.pf)} c={bt && Number.isFinite(bt.pf) ? (Number(bt.pf) >= 1 ? "up" : "down") : ""} />
            <Row k="Avg R" v={sR(bt?.avgR)} c={tone(bt?.avgR)} />
            <Row k="t-stat" v={f(bt?.t, 1)} />
            <Row k="Held-out avg R" v={sR(held?.avgR)} c={tone(held?.avgR)} />
            <Row k="Paper trades" v={String(b.paper.trades)} />
            <Row k="Paper R" v={sR(paperR, 1)} c={tone(paperR)} />
            <Row k="Paper $" v={usd(paperR * riskUsd)} c={tone(paperR)} />
          </div>
        </div>
      </div>
      <div className="opt-card-foot">
        <div className="opt-card-line" title={b.opt?.why ?? ""}>
          {b.opt ? (
            <>
              <span className={`hft-tag ${b.opt.changed ? "ready" : "paper"}`}>{b.opt.outcome.toUpperCase()}</span> {ago(b.opt.at, now)}
              {b.opt.changes ? <span className="muted"> · {b.opt.changes}</span> : null}
            </>
          ) : (
            <span className="muted">passed the breeder's optimisation · first re-fit due</span>
          )}
        </div>
        {!b.confirmed && b.gaps.length > 0 && <div className="muted opt-card-line">{b.gaps[0]}</div>}
        {rep && side && (
          <>
            <div className="opt-keys" data-opt-keys>
              <Key k="Tests" v={`${side.checks.filter((c) => c.ok).length}/${side.checks.filter((c) => !c.na).length}`} c={side.pass ? "up" : "down"} />
              <Key k="CPCV" v={rep.cpcv ? `${rep.cpcv.up}/${rep.cpcv.paths.length}` : "—"} c={rep.cpcv && rep.cpcv.paths.length && rep.cpcv.up >= Math.ceil(rep.cpcv.paths.length * 0.8) ? "up" : "down"} t="combinatorial purged cross-validation: paths in profit / paths" />
              <Key k="Haircut R" v={sR(side.haircut)} c={tone(side.haircut)} t="the edge a trade left after the multiple-testing haircut" />
              <Key k="PBO" v={f(rep.pbo)} c={rep.pbo != null && rep.pbo < 0.2 ? "up" : rep.pbo != null && rep.pbo >= 0.5 ? "down" : ""} t="probability of backtest overfitting (CSCV)" />
              <Key k="DSR" v={f(side.dsr)} c={side.dsr != null && side.dsr >= 0.95 ? "up" : side.dsr != null && side.dsr < 0.8 ? "down" : ""} t={`deflated Sharpe after ${rep.nEff ?? "?"} effective tries`} />
              <Key k="WFE" v={f(rep.wf?.wfe)} c={rep.wf?.wfe != null && rep.wf.wfe >= 0.5 ? "up" : "down"} t="walk-forward efficiency" />
              <Key k="Trades needed" v={`${side.minTRL ?? "∞"} / ${side.have}`} c={side.minTRL != null && side.minTRL <= side.have ? "up" : "down"} t="minimum track record length against the expected-best of its tries / trades it has" />
              <Key k="Final check" v={finalWord(b.final)} c={finalCls(b.final)} t="before live: entry a bar late, settings jittered, price noise, permutation test" />
              <button className={`hft-win-btn opt-sheet-btn ${open ? "on" : ""}`} onClick={onSheet} title="The test sheet" data-opt-sheet-btn>
                {open ? "−" : "+"}
              </button>
            </div>
          </>
        )}
        <div className="opt-card-btns">
          <button className="btn opt-live" disabled={busy} onClick={onLive} data-opt-live>
            Go live
          </button>
          <button className="btn ghost opt-reject" disabled={busy} onClick={onReject} data-opt-reject>
            Reject
          </button>
          <button className="btn ghost" disabled={busy} onClick={onReopt} title="Re-fit it next, on the newest data">
            Re-optimise
          </button>
        </div>
      </div>
    </div>
  );
}

function Key({ k, v, c = "", t }: { k: string; v: string; c?: string; t?: string }) {
  return (
    <span className="opt-key" title={t}>
      <i>{k}</i>
      <b className={c}>{v}</b>
    </span>
  );
}

/** the pipeline's test sheet for one bot: the walk-forward folds, every test, and the decision */
function TestSheet({ rep, side, fin }: { rep: ForgeOptReport; side: ForgeOptSide; fin?: ForgeFinal }) {
  const ft = fin?.state === "passed" || fin?.state === "failed" ? (fin.result?.tests ?? []) : [];
  return (
    <div className="opt-sheet" data-opt-sheet>
      {rep.wf && rep.wf.folds.length > 0 && <FoldChart wf={rep.wf} />}
      <table className="pro-table compact opt-checks">
        <tbody>
          {side.checks.map((c) => (
            <tr key={c.k} className={c.ok || c.na ? "" : "bad"}>
              <td className={c.na ? "muted" : c.ok ? "up" : "down"}>{c.na ? "–" : c.ok ? "✓" : "✗"}</td>
              <td>
                {c.label}
                {c.hard ? <span className="muted"> · must</span> : null}
              </td>
              <td className="num">{c.v}</td>
              <td className="num muted">{c.need}</td>
            </tr>
          ))}
          <tr className="opt-checks-h">
            <td />
            <td>Final check before live</td>
            <td className={`num ${finalCls(fin)}`}>{finalWord(fin)}</td>
            <td className="num muted">all four</td>
          </tr>
          {ft.map((c) => (
            <tr key={`f-${c.k}`} className={c.ok ? "" : "bad"}>
              <td className={c.ok ? "up" : "down"}>{c.ok ? "✓" : "✗"}</td>
              <td>
                {c.label}
                <span className="muted"> · must</span>
              </td>
              <td className="num">{c.v}</td>
              <td className="num muted">{c.need}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="muted opt-sheet-foot">
        {rep.decision}
        {rep.cpcv ? ` · CPCV ${rep.cpcv.fitted}/${rep.cpcv.splits} splits fitted, median path ${sR(rep.cpcv.median, 1)}R` : ""}
        {rep.unseen ? ` · unseen coins ${rep.unseen.up}/${rep.unseen.tested} up` : ""}
        {fin?.state === "failed" && fin.result?.why ? ` · final: ${fin.result.why}` : ""}
        {rep.held?.length ? ` · held near its settings: ${rep.held.join(", ")}` : ""} · {rep.tried ?? "?"} configurations · {rep.nEff ?? "?"} effective tries · embargo {rep.embargoMin ?? "?"} min
      </div>
    </div>
  );
}

/** the walk-forward: what each fold's fit made in training and then on the fold it never saw (R a trade) */
function FoldChart({ wf }: { wf: NonNullable<ForgeOptReport["wf"]> }) {
  const W = 420;
  const H = 74;
  const vals = wf.folds.flatMap((x) => [x.isAvg ?? 0, x.oosAvg ?? 0]);
  const m = Math.max(0.1, ...vals.map((v) => Math.abs(v)));
  const n = wf.folds.length;
  const bw = W / n;
  const mid = H / 2 - 4;
  const h = (v: number) => (Math.abs(v) / m) * (mid - 4);
  return (
    <div className="opt-folds">
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} preserveAspectRatio="none" role="img" aria-label="Walk-forward folds">
        <line x1={0} x2={W} y1={mid} y2={mid} className="hft-grid strong" />
        {wf.folds.map((x, i) => {
          const a = x.isAvg ?? 0;
          const b = x.oosAvg ?? 0;
          const x0 = i * bw + bw * 0.2;
          const w = bw * 0.28;
          return (
            <g key={i}>
              <rect x={x0} width={w} y={a >= 0 ? mid - h(a) : mid} height={h(a)} className="opt-fold-is" />
              <rect x={x0 + w + 2} width={w} y={b >= 0 ? mid - h(b) : mid} height={h(b)} className={b >= 0 ? "opt-fold-up" : "opt-fold-dn"} />
              <text x={i * bw + bw / 2} y={H - 2} className="hft-tick" textAnchor="middle">
                {x.fitted ? `${x.oosN} tr` : "no fit"}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="muted opt-folds-k">
        walk-forward · fit <i className="opt-fold-is-k" /> · unseen fold <i className="opt-fold-up-k" /> · {wf.up}/{wf.used} folds up · {sR(wf.oosSumR, 1)}R on {wf.oosTrades} unseen trades
      </div>
    </div>
  );
}

function Row({ k, v, c = "" }: { k: string; v: string; c?: string }) {
  return (
    <div>
      <span>{k}</span>
      <b className={c}>{v}</b>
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

/**
 * The one chart a bot gets here: its backtest equity in R (the settled version), then its paper record carrying
 * on from where the backtest ends; a dashed line where the held-out data starts and where paper starts.
 */
function EquityCurve({ back, paper, split }: { back: [number, number][]; paper: [number, number][]; split: number | null }) {
  const gid = `oq${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const W = 420;
  const H = 170;
  const R = 52;
  const PW = W - R;
  const end = back.length ? back[back.length - 1][1] : 0;
  // paper after the backtest: placed after it on the chart (its own clock), carrying on from the backtest's end
  const nB = back.length;
  const pts: [number, number, "b" | "p"][] = [...back.map(([, v], i) => [i, v, "b"] as [number, number, "b"]), ...paper.map(([, v], i) => [nB + i + (nB ? 1 : 0), end + v, "p"] as [number, number, "p"])];
  if (pts.length < 2)
    return (
      <div className="hft-chart-empty" style={{ height: H }}>
        The equity curve shows after its first re-fit or paper trades.
      </div>
    );
  const vals = [0, ...pts.map((p) => p[1])];
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const pad = (hi - lo) * 0.1 || 1;
  const y = (v: number) => 6 + (1 - (v - lo + pad) / (hi - lo + 2 * pad)) * (H - 22);
  const xMax = Math.max(1, pts[pts.length - 1][0]);
  const x = (i: number) => (i / xMax) * PW;
  const line = (sel: "b" | "p") => {
    const p = pts.filter((q) => q[2] === sel);
    if (!p.length) return "";
    const start = sel === "p" && nB ? [`M${x(nB - 1).toFixed(1)},${y(end).toFixed(1)}`] : [`M${x(p[0][0]).toFixed(1)},${y(sel === "b" ? 0 : end).toFixed(1)}`];
    return [...start, ...p.map(([i, v]) => `L${x(i).toFixed(1)},${y(v).toFixed(1)}`)].join("");
  };
  const lb = line("b");
  const lp = line("p");
  const last = pts[pts.length - 1][1];
  const cls = last >= 0 ? "eq" : "loss";
  const splitI = split && nB ? back.findIndex(([t]) => t >= split) : -1;
  const ticks = [lo, (lo + hi) / 2, hi];
  return (
    <div className="opt-eq">
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} preserveAspectRatio="none" role="img" aria-label="Equity curve in R">
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" className={`hft-stop-${cls}`} stopOpacity={0.28} />
            <stop offset="100%" className={`hft-stop-${cls}`} stopOpacity={0.02} />
          </linearGradient>
        </defs>
        {ticks.map((v, i) => (
          <g key={i}>
            <line x1={0} x2={PW} y1={y(v)} y2={y(v)} className="hft-grid" />
            <text x={PW + 4} y={y(v) + 3} className="hft-tick">
              {sR(v, 1)}
            </text>
          </g>
        ))}
        <line x1={0} x2={PW} y1={y(0)} y2={y(0)} className="hft-grid strong" />
        <line x1={PW} x2={PW} y1={0} y2={H - 16} className="hft-axis" />
        {lb && <path d={`${lb}L${x(nB - 1).toFixed(1)},${y(0).toFixed(1)}L0,${y(0).toFixed(1)}Z`} fill={`url(#${gid})`} />}
        {lb && <path d={lb} className="hft-eqline opt-back" />}
        {lp && <path d={lp} className={`hft-eqline hft-s-${cls}`} />}
        {splitI > 0 && <line x1={x(splitI)} x2={x(splitI)} y1={0} y2={H - 16} className="hft-grid strong" />}
        {nB > 0 && paper.length > 0 && <line x1={x(nB)} x2={x(nB)} y1={0} y2={H - 16} className="hft-grid strong" />}
        {nB > 0 && (
          <text x={4} y={H - 4} className="hft-tick">
            backtest{splitI > 0 ? " · held-out ┆" : ""}
          </text>
        )}
        {paper.length > 0 && (
          <text x={nB ? x(nB) + 4 : 4} y={H - 4} className={`hft-tick hft-f-${cls}`}>
            paper
          </text>
        )}
      </svg>
    </div>
  );
}
