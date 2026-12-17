// BOTS — the Bot Forge (ICT, SMC, CRT, Quarterly Theory and opening range bots, bred, proven and trained on
// paper on Hyperliquid) and its Optimisation desk (what is being optimised, the results, go live or reject).
// One panel, two pages; the panel id stays 'labfarm' so saved layouts keep it. The Optimisation desk also
// opens as a panel of its own (OPTD).
import { ForgeDesk } from "./ForgeDesk";
import { OptDesk } from "./OptDesk";
import type { PanelProps } from "../ui/controls";

export interface FarmConfig {
  /** kept for saved layouts; the desks no longer show explanations */
  explain?: boolean;
  /** the Bot Forge (the default) or the Optimisation desk ('candles' and 'hft' from older layouts open the Forge) */
  view?: "forge" | "opt" | "hft" | "candles";
}
export const FARM_PANEL_DEFAULTS: FarmConfig = {};

const DESKS: { id: "forge" | "opt"; code: string; name: string; what: string }[] = [
  { id: "forge", code: "FRG", name: "Bot Forge", what: "ICT, SMC, CRT, Quarterly Theory and opening range bots — bred, proven, trained on paper on Hyperliquid" },
  { id: "opt", code: "OPT", name: "Optimisation desk", what: "Bots being optimised, the results and equity curves — go live or reject" },
];

export function FarmPanel({ config: c, setConfig }: PanelProps<FarmConfig>) {
  const view = c.view === "opt" ? "opt" : "forge";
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
      </div>
      <div className="pro-scroll">{view === "forge" ? <ForgeDesk /> : <OptDesk />}</div>
    </div>
  );
}

/** the Optimisation desk as a panel of its own */
export function OptPanel() {
  return (
    <div className="pro-panel farm" data-opt-panel>
      <div className="pro-scroll">
        <OptDesk />
      </div>
    </div>
  );
}
