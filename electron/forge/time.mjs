// Time as the ICT, CRT and Quarterly Theory traders read it: New York time (daylight saving included),
// the trading day that opens at 18:00 New York, the killzones, the Silver Bullet hours, and Daye's
// quarters — every cycle split into four (A, M, D, X), its true open at the start of the second quarter.
//
//   day (18:00 → 18:00 NY)   Q1 Asia 18–00 · Q2 London 00–06 · Q3 New York AM 06–12 · Q4 New York PM 12–18
//                            true open 00:00 (ICT's midnight open)
//   session (6 h)            four 90-minute quarters; true open at +90 min (Asia 19:30, London 01:30, NY 07:30, PM 13:30)
//   90 minutes               four 22.5-minute quarters; true open at +22.5 min
//   week (Mon 18:00 Sun …)   Q1 Monday, Q2 Tuesday, Q3 Wednesday, Q4 Thursday, X Friday; true open Monday 18:00
//
// Pure functions of a time in ms. Crypto never closes, so the weekend is its own cycle (flagged).

const H = 3_600_000;
const M = 60_000;

/** the n-th Sunday of a month (0-based month) at a UTC hour */
function nthSunday(y, mo, n, hourUtc) {
  const first = new Date(Date.UTC(y, mo, 1));
  const day = 1 + ((7 - first.getUTCDay()) % 7) + (n - 1) * 7;
  return Date.UTC(y, mo, day, hourUtc);
}

const dstCache = new Map();
/** New York's offset from UTC in ms at time t: −4 h in daylight saving, −5 h otherwise (US rules since 2007) */
let offHour = NaN;
let offVal = 0;
export function nyOffset(t) {
  // the offset changes only on the hour: one calculation an hour
  const hb = Math.floor(t / H);
  if (hb === offHour) return offVal;
  offHour = hb;
  offVal = nyOffsetOf(t);
  return offVal;
}
function nyOffsetOf(t) {
  const y = new Date(t).getUTCFullYear();
  let r = dstCache.get(y);
  if (!r) {
    // starts the 2nd Sunday of March at 02:00 EST (07:00 UTC), ends the 1st Sunday of November at 02:00 EDT (06:00 UTC)
    r = [nthSunday(y, 2, 2, 7), nthSunday(y, 10, 1, 6)];
    dstCache.set(y, r);
  }
  return t >= r[0] && t < r[1] ? -4 * H : -5 * H;
}

/** New York wall-clock parts at t */
export function ny(t) {
  const local = t + nyOffset(t);
  const d = new Date(local);
  const min = d.getUTCHours() * 60 + d.getUTCMinutes();
  return { local, hour: d.getUTCHours(), minute: d.getUTCMinutes(), min, dow: d.getUTCDay(), date: d.getUTCDate() };
}

const DAY = 24 * H;
/** a New York wall-clock time (ms on the NY clock) to UTC */
const fromLocal = (local, near) => local - nyOffset(local - nyOffset(near));

/** the UTC time of a New York wall-clock time on the same NY calendar day as t */
export function nyAt(t, hour, minute = 0) {
  const p = ny(t);
  const midnight = p.local - (((p.local % DAY) + DAY) % DAY);
  return fromLocal(midnight + hour * H + minute * M, t);
}

/** the trading day's start (18:00 NY) at or before t */
export function dayStart(t) {
  const p = ny(t);
  const midnight = p.local - (((p.local % DAY) + DAY) % DAY);
  const start = p.hour >= 18 ? midnight + 18 * H : midnight - 6 * H;
  return fromLocal(start, t);
}

/** the trading week's start (Sunday 18:00 NY) at or before t */
export function weekStart(t) {
  let s = dayStart(t);
  for (let i = 0; i < 7 && ny(s + 6 * H).dow !== 1; i++) s = dayStart(s - H);
  return s;
}

/**
 * Where t sits in Daye's quarters and ICT's windows.
 * q: the day quarter 0–3 (Asia, London, NY AM, NY PM); q90: the 90-minute quarter in the session 0–3;
 * q22: the 22.5-minute quarter in the 90 minutes 0–3; wq: the week quarter 0–4 (Mon … Fri), 5–6 weekend.
 */
let qHour = NaN;
let qDay = null;
export function quarters(t) {
  // the day, its weekday and the week start change only on the hour: worked out once an hour
  const hb = Math.floor(t / H);
  if (hb !== qHour) {
    qHour = hb;
    const ds0 = dayStart(t);
    const dow0 = ny(ds0 + 6 * H + 1).dow;
    qDay = { ds: ds0, dow: dow0, wk: weekStart(t) };
  }
  const ds = qDay.ds;
  const into = t - ds;
  const q = Math.min(3, Math.floor(into / (6 * H)));
  const sess = ds + q * 6 * H;
  const q90 = Math.min(3, Math.floor((t - sess) / (90 * M)));
  const s90 = sess + q90 * 90 * M;
  const q22 = Math.min(3, Math.floor((t - s90) / (22.5 * M)));
  // the trading day's weekday is the calendar day it ends on (Sunday 18:00 opens Monday's day)
  const dow = qDay.dow;
  const wq = dow === 0 ? 6 : dow - 1;
  return {
    dayStart: ds,
    q,
    sessStart: sess,
    q90,
    start90: s90,
    q22,
    wq,
    weekend: dow === 0 || dow === 6,
    /** the true opens: the open of each cycle's second quarter */
    dayTrue: ds + 6 * H,
    sessTrue: sess + 90 * M,
    true90: s90 + 22.5 * M,
    weekTrue: qDay.wk + 24 * H,
  };
}

/** ICT's killzones and the Silver Bullet hours (New York time) */
export const KILLZONES = {
  asia: [20 * 60, 24 * 60],
  london: [2 * 60, 5 * 60],
  ny: [7 * 60, 10 * 60],
  londonClose: [10 * 60, 12 * 60],
  pm: [13 * 60 + 30, 16 * 60],
};
export const SILVER_BULLET = [
  [3 * 60, 4 * 60],
  [10 * 60, 11 * 60],
  [14 * 60, 15 * 60],
];
export const KZ_IDS = ['any', 'london', 'ny', 'londonNy', 'pm', 'all'];

/** is t inside the killzone set `id` ('any' always; 'all' any of London, NY AM, London close, NY PM) */
export function inKillzone(t, id) {
  if (id === 'any') return true;
  const m = ny(t).min;
  const inz = (z) => m >= z[0] && m < z[1];
  switch (id) {
    case 'london':
      return inz(KILLZONES.london);
    case 'ny':
      return inz(KILLZONES.ny);
    case 'londonNy':
      return inz(KILLZONES.london) || inz(KILLZONES.ny);
    case 'pm':
      return inz(KILLZONES.pm);
    case 'all':
      return inz(KILLZONES.london) || inz(KILLZONES.ny) || inz(KILLZONES.londonClose) || inz(KILLZONES.pm);
    default:
      return true;
  }
}

export function inSilverBullet(t) {
  const m = ny(t).min;
  return SILVER_BULLET.some((z) => m >= z[0] && m < z[1]);
}

export const KZ_WORD = { any: 'any time', london: 'the London killzone', ny: 'the New York killzone', londonNy: 'the London and New York killzones', pm: 'the New York PM session', all: 'the killzones' };
