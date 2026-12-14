// The memory gauge: how the computer's memory is shared between Novus Ordo's parts — the core (feeds,
// the database, the desks), the HFT breeder, the Bot Forge's breeder, the edge finder's farm and the
// windows — what is left free, and what the memory governor is doing about it.
import { useEffect, useState } from "react";
import { desktop, type MemState } from "../desktop/bridge";

const gb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${Math.round(b / 1e6)} MB`);
const NAMES: Record<string, string> = { core: "Core", hft: "HFT breeder", forge: "Forge breeder", farm: "Edge finder", windows: "Windows" };
const LEVEL_WORD: Record<string, string> = { plenty: "Plenty", tight: "Tight", low: "Low", critical: "Critical" };

export function useMem(every = 5000): MemState | null {
  const [m, setM] = useState<MemState | null>(null);
  useEffect(() => {
    const api = desktop?.mem;
    if (!api) return;
    let live = true;
    const pull = () => void api.state().then((v) => live && setM(v)).catch(() => undefined);
    pull();
    const t = setInterval(pull, every);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [every]);
  return m;
}

export function MemGauge({ compact = false }: { compact?: boolean }) {
  const m = useMem();
  if (!m) return null;
  const used = m.total - m.free;
  const ours = m.parts.reduce((a, p) => a + p.bytes, 0);
  const other = Math.max(0, used - ours);
  const segs = [...m.parts.filter((p) => p.bytes > 0), { id: "other", bytes: other }];
  const pct = (b: number) => `${Math.max(0, Math.min(100, (b / Math.max(1, m.total)) * 100))}%`;
  const states: [string, string][] = [
    ["HFT", m.hft.state],
    ["Forge", m.forge.state],
    ["Edge finder", m.farm.state],
  ];
  return (
    <div className={`mem-gauge ${m.level}${compact ? " compact" : ""}`} data-mem-gauge title={m.why}>
      <div className="mem-gauge-head">
        <span className="mem-gauge-k">Memory</span>
        <b className={`mem-level ${m.level}`}>{LEVEL_WORD[m.level] ?? m.level}</b>
        <span className="mono muted">
          {gb(m.free)} free of {gb(m.total)}
        </span>
        <span className="grow" />
        {!compact &&
          states.map(([k, v]) => (
            <span key={k} className={`mem-state ${v}`}>
              {k} <i>{v}</i>
            </span>
          ))}
      </div>
      <div className="mem-bar" role="img" aria-label={`memory: ${segs.map((s) => `${NAMES[s.id] ?? "other apps"} ${gb(s.bytes)}`).join(", ")}, ${gb(m.free)} free`}>
        {segs.map((s) => (
          <span key={s.id} className={`mem-seg seg-${s.id}`} style={{ width: pct(s.bytes) }} title={`${NAMES[s.id] ?? "Other apps"}: ${gb(s.bytes)}`} />
        ))}
        <span className="mem-seg seg-free" style={{ width: pct(m.free) }} title={`Free: ${gb(m.free)}`} />
      </div>
      {!compact && (
        <div className="mem-legend">
          {segs.map((s) => (
            <span key={s.id}>
              <i className={`mem-seg seg-${s.id}`} /> {NAMES[s.id] ?? "Other apps"} <b className="mono">{gb(s.bytes)}</b>
            </span>
          ))}
          <span>
            <i className="mem-seg seg-free" /> Free <b className="mono">{gb(m.free)}</b>
          </span>
        </div>
      )}
      {!compact && <div className="mem-why muted">{m.why}. Trading never waits: feeds, paper bots and live positions carry on whatever the breeders do.</div>}
    </div>
  );
}
