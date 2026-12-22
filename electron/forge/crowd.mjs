// The crowd: how one-sided the accounts on Binance's perpetuals are, a coin at a time.
//
// A trade is skipped when the crowd already leans its way more than it usually does (the log of the accounts'
// long/short ratio, against its own thirty-day average). On seven half-years of six coins, trades taken with
// the larger trend while the crowd leaned the other way lost about 0.04 R less each than those taken with it
// (six of the seven half-years). It is a public page and needs no key. Without an answer, or with an old one,
// nothing is skipped: the filter can only ever hold a trade back on fresh numbers.
const HOUR = 3_600_000;
const URL_OF = (coin) => `https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=${encodeURIComponent(coin)}USDT&period=2h&limit=360`;

export const CROWD = { everyMs: HOUR, staleMs: 5 * HOUR, minRows: 60 };

/** the lean now against its own average: above 0, more long than usual; null when the numbers do not allow it */
export function leanOf(rows) {
  const xs = (Array.isArray(rows) ? rows : [])
    .map((x) => ({ t: Number(x?.timestamp), v: Number(x?.longShortRatio) }))
    .filter((x) => x.t > 0 && x.v > 0)
    .sort((a, b) => a.t - b.t);
  if (xs.length < CROWD.minRows) return null;
  const last = xs[xs.length - 1];
  const mean = xs.reduce((a, x) => a + Math.log(x.v), 0) / xs.length;
  return { t: last.t, ratio: last.v, lean: Math.log(last.v) - mean };
}

export class Crowd {
  constructor({ fetchText = null, now = Date.now } = {}) {
    this.fetchText = fetchText;
    this.now = now;
    this.by = new Map();
    this.error = '';
    this.at = 0;
    this.busy = false;
  }

  /** the coins read again when an hour has passed (one request at a time) */
  async refresh(coins, { force = false } = {}) {
    if (!this.fetchText || this.busy || (!force && this.now() - this.at < CROWD.everyMs)) return false;
    this.busy = true;
    this.at = this.now();
    let got = 0;
    try {
      for (const c of coins) {
        try {
          const L = leanOf(JSON.parse(await this.fetchText(URL_OF(c))));
          if (!L) continue;
          this.by.set(c, L);
          got++;
          this.error = '';
        } catch (err) {
          this.error = String(err?.message ?? err);
          // the site cannot be reached from here: the other coins would only fail the same way
          if (!got) break;
        }
      }
    } finally {
      this.busy = false;
    }
    return got > 0;
  }

  lean(coin) {
    const L = this.by.get(coin);
    return L && this.now() - L.t < CROWD.staleMs ? L : null;
  }

  /** the crowd leans this way more than usual: the trade is skipped */
  against(coin, dir) {
    const L = this.lean(coin);
    return !!L && L.lean * dir > 0;
  }

  status() {
    const coins = {};
    for (const c of this.by.keys()) {
      const L = this.lean(c);
      if (L) coins[c] = { ratio: L.ratio, lean: L.lean };
    }
    return { on: Object.keys(coins).length > 0, coins, error: this.error };
  }
}
