// BOTS — the automated desks: the Bot Forge (ICT, SMC, CRT, Quarterly Theory and opening range bots,
// bred, proven and trained on paper on Hyperliquid) and the HFT desk (tick-by-tick strategies on the
// book and the tape). One panel, two desks; the panel id stays 'labfarm' so saved layouts keep it.
import { HftDesk } from "./HftDesk";
import { ForgeDesk } from "./ForgeDesk";
import type { PanelProps } from "../ui/controls";

export interface FarmConfig {
  explain: boolean;
  /** the Bot Forge (the default) or the HFT desk ('candles' from older layouts opens the Forge) */
  view?: "forge" | "hft" | "candles";
}
export const FARM_PANEL_DEFAULTS: FarmConfig = { explain: true };

const DESKS: { id: "forge" | "hft"; code: string; name: string; what: string }[] = [
  { id: "forge", code: "FRG", name: "Bot Forge", what: "ICT, SMC, CRT, Quarterly Theory and opening range bots — bred, proven, trained on paper on Hyperliquid" },
  { id: "hft", code: "HFT", name: "HFT desk", what: "Tick-by-tick strategies on the order book and the tape" },
];

export function FarmPanel({ config: c, setConfig }: PanelProps<FarmConfig>) {
  const view = c.view === "hft" ? "hft" : "forge";
  return (
    <div className="pro-panel farm" data-farm>
      <div className="farm-head">
        <div className="desk-tabs" role="tablist" data-view>
          {DESKS.map((d) => (
            <button key={d.id} role="tab" aria-selected={view === d.id} className={`desk-tab${view === d.id ? " on" : ""}`} onClick={() => setConfig({ view: d.id })} title={d.what} {...{ [`data-view-${d.id}`]: "" }}>
              <span className="desk-tab-code">{d.code}</span>
              <span className="desk-tab-name">{d.name}</span>
            </button>
          ))}
        </div>
        <span className="grow" />
        <label className="check">
          <input type="checkbox" checked={c.explain} onChange={(e) => setConfig({ explain: e.target.checked })} /> Explain
        </label>
      </div>
      <div className="pro-scroll">{view === "forge" ? <ForgeDesk explain={c.explain} /> : <HftDesk explain={c.explain} />}</div>
    </div>
  );
}
