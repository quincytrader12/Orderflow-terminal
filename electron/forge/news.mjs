// The economic calendar behind the Forge's news filter.
//
//   ForexFactory's weekly feed (nfs.faireconomy.media)   every event of the current week, each with its
//                                                       impact — CPI, the jobs report, PPI, retail sales,
//                                                       GDP, PCE, the rate decisions … It serves only the
//                                                       current week, so the desk keeps every week it sees:
//                                                       the calendar's history grows from the first run.
//   the Federal Reserve's FOMC calendar                 every scheduled rate decision since 2021 and the
//                                                       ones already set: the statement at 14:00 New York
//                                                       on the meeting's last day. The FOMC history is
//                                                       complete for any test; the rest is known only for
//                                                       the weeks the desk has recorded.
//
// The calendar file is shared: the desk (paper and live) and the breeder thread read the same events,
// so a bot is tested on the news it will trade around.
import { readFileSync, writeFileSync, renameSync, statSync, existsSync } from 'node:fs';
import { ny, nyAt } from './time.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const FF_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
export const FOMC_URL = 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm';
/** the feed asks for restraint: one read every four hours is plenty for a week that rarely changes */
export const FF_EVERY = 4 * HOUR;
export const FOMC_EVERY = DAY;
/** after a failed read */
export const RETRY = 30 * MIN;
/** releases older than this leave the file (the breeder reads sixty days); the FOMC list is kept whole */
const KEEP = 400 * DAY;

/** the filter's choices: which events stop new entries */
export const NEWS_LEVELS = ['off', 'fomc', 'high', 'major'];
export const MAJORS = new Set(['USD', 'EUR', 'GBP', 'JPY', 'CNY']);
export const NEWS_WORD = {
  fomc: 'no entries near FOMC decisions',
  high: 'no entries near high-impact US news',
  major: 'no entries near high-impact news (USD, EUR, GBP, JPY, CNY)',
};

const FOMC_TITLE = /FOMC Statement|Federal Funds Rate|FOMC Press Conference/i;
const isFomc = (e) => e.src === 'fed' || (e.ccy === 'USD' && FOMC_TITLE.test(e.title));

/** does an event count at a level */
export function counts(e, level) {
  if (level === 'fomc') return isFomc(e);
  if (e.impact !== 'High') return false;
  if (level === 'high') return e.ccy === 'USD';
  if (level === 'major') return MAJORS.has(e.ccy) || e.ccy === 'All';
  return false;
}

// ----- the sources

/** ForexFactory's weekly JSON → events, and the week it covers */
export function parseFF(json) {
  const list = Array.isArray(json) ? json : [];
  const events = [];
  for (const x of list) {
    const t = Date.parse(x?.date);
    if (!Number.isFinite(t) || typeof x.title !== 'string') continue;
    events.push({ t, ccy: String(x.country ?? ''), impact: String(x.impact ?? ''), title: x.title.slice(0, 80), src: 'ff', fc: String(x.forecast ?? '').slice(0, 16), prev: String(x.previous ?? '').slice(0, 16) });
  }
  if (!events.length) return { events, cover: null };
  // the feed's week runs Sunday to Saturday on the New York clock
  const first = Math.min(...events.map((e) => e.t));
  const last = Math.max(...events.map((e) => e.t));
  let from = nyAt(first, 0);
  for (let i = 0; i < 7 && ny(from).dow !== 0; i++) from = nyAt(from - 12 * HOUR, 0);
  const to = Math.max(last + MIN, from + 7 * DAY);
  return { events, cover: [from, to] };
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MON3 = MONTHS.map((m) => m.slice(0, 3));
const monthOf = (s) => {
  const k = s.trim().toLowerCase();
  const i = MONTHS.indexOf(k);
  return i >= 0 ? i : MON3.indexOf(k.slice(0, 3));
};

/**
 * The Fed's FOMC calendar page → the scheduled decisions: the statement at 14:00 New York on the
 * meeting's last day. Notation votes and unscheduled meetings carry no scheduled statement and are left out.
 */
export function parseFomc(html) {
  const out = [];
  const re = /(\d{4}) FOMC Meetings|fomc-meeting__month[^>]*>\s*<strong>([^<]*)<\/strong>|fomc-meeting__date[^>]*>([^<]*)</g;
  let year = 0;
  let month = '';
  for (let m; (m = re.exec(String(html ?? ''))); ) {
    if (m[1]) year = Number(m[1]);
    else if (m[2] !== undefined) month = m[2];
    else {
      const d = /^\s*(\d{1,2})-(\d{1,2})\*?\s*$/.exec(m[3]);
      if (!d || !year) continue;
      // "Apr/May 30-1": the last day falls in the second month
      const parts = month.split('/');
      const mi = monthOf(parts[parts.length - 1]);
      const day = Number(d[2]);
      if (mi < 0 || day < 1 || day > 31) continue;
      const noonUtc = Date.UTC(year, mi, day, 16);
      out.push({ t: nyAt(noonUtc, 14), ccy: 'USD', impact: 'High', title: d[0].includes('*') ? 'FOMC statement (with projections)' : 'FOMC statement', src: 'fed', fc: '', prev: '' });
    }
  }
  return out;
}

// ----- the stored calendar

const keyOf = (e) => `${e.t}|${e.ccy}|${e.title}`;

export class Calendar {
  constructor(file) {
    this.file = file;
    this.events = [];
    this.cover = [];
    this.ffAt = 0;
    this.fomcAt = 0;
    this.tryAt = 0;
    this.error = '';
    this.load();
  }

  load() {
    try {
      if (!this.file || !existsSync(this.file)) return;
      const s = JSON.parse(readFileSync(this.file, 'utf8'));
      this.events = (s.events ?? []).map(([t, ccy, impact, title, src, fc = '', prev = '']) => ({ t, ccy, impact, title, src, fc, prev }));
      this.cover = s.cover ?? [];
      this.ffAt = s.ffAt ?? 0;
      this.fomcAt = s.fomcAt ?? 0;
    } catch {
      this.events = [];
    }
  }

  save() {
    if (!this.file) return;
    const s = { v: 1, ffAt: this.ffAt, fomcAt: this.fomcAt, cover: this.cover, events: this.events.map((e) => [e.t, e.ccy, e.impact, e.title, e.src, e.fc ?? '', e.prev ?? '']) };
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(s));
    renameSync(tmp, this.file);
  }

  /** merge events (a source's newer reading of the same span replaces its older one) */
  add(events, { cover = null, src = null, now = Date.now() } = {}) {
    let keep = this.events;
    if (cover && src) keep = keep.filter((e) => e.src !== src || e.t < cover[0] || e.t >= cover[1]);
    else if (src === 'fed') keep = keep.filter((e) => e.src !== 'fed');
    const seen = new Set(keep.map(keyOf));
    for (const e of events) if (!seen.has(keyOf(e))) {
      seen.add(keyOf(e));
      keep.push(e);
    }
    this.events = keep.filter((e) => e.src === 'fed' || e.t >= now - KEEP).sort((a, b) => a.t - b.t);
    if (cover) this.cover = mergeSpans([...this.cover, cover]).filter(([, b]) => b >= now - KEEP);
  }

  book() {
    return new NewsBook(this.events);
  }

  /** everything the calendar panel shows: the events (each with the filter levels it counts at), the file, the sources */
  view(now = Date.now()) {
    let size = 0;
    try {
      size = this.file && existsSync(this.file) ? statSync(this.file).size : 0;
    } catch {
      size = 0;
    }
    return {
      now,
      file: this.file,
      size,
      status: this.status(now),
      cover: this.cover,
      sources: [
        { id: 'ff', name: 'ForexFactory weekly calendar', url: FF_URL, every: FF_EVERY, at: this.ffAt || null, events: this.events.filter((e) => e.src === 'ff').length, what: 'Every scheduled release of the current week with its impact, forecast and previous value. Only the current week is served: the history here grows from the first run.' },
        { id: 'fed', name: 'Federal Reserve FOMC calendar', url: FOMC_URL, every: FOMC_EVERY, at: this.fomcAt || null, events: this.events.filter((e) => e.src === 'fed').length, what: 'Every scheduled rate decision since 2021 and the ones already set: the statement at 14:00 New York on the meeting’s last day.' },
      ],
      events: this.events.map((e) => ({ ...e, levels: NEWS_LEVELS.slice(1).filter((l) => counts(e, l)) })),
    };
  }

  /** what the desk shows */
  status(now = Date.now()) {
    const ff = this.events.filter((e) => e.src === 'ff');
    const next = this.events.find((e) => e.t >= now && counts(e, 'high'));
    return {
      events: this.events.length,
      fomc: this.events.filter((e) => e.src === 'fed').length,
      since: this.cover.length ? this.cover[0][0] : null,
      weeks: Math.round(this.cover.reduce((a, [x, y]) => a + (y - x), 0) / (7 * DAY)),
      ffEvents: ff.length,
      next: next ? { t: next.t, title: next.title, ccy: next.ccy } : null,
      ffAt: this.ffAt || null,
      fomcAt: this.fomcAt || null,
      error: this.error || null,
    };
  }
}

function mergeSpans(spans) {
  const s = spans.filter((x) => Array.isArray(x) && x[1] > x[0]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * Read the sources that are due. `fetchText(url)` resolves to the body or throws.
 * @returns true when the calendar changed
 */
export const FORCE_GAP = 5 * MIN;
export async function refreshCalendar(cal, fetchText, now = Date.now(), { force = false } = {}) {
  if (!force && now < cal.tryAt) return false;
  let changed = false;
  const errors = [];
  const due = (at, every) => now - at >= (force ? FORCE_GAP : every);
  if (due(cal.ffAt, FF_EVERY)) {
    try {
      const { events, cover } = parseFF(JSON.parse(await fetchText(FF_URL)));
      if (!events.length) throw new Error('the weekly feed was empty');
      cal.add(events, { cover, src: 'ff', now });
      cal.ffAt = now;
      changed = true;
    } catch (err) {
      errors.push(`ForexFactory: ${err?.message ?? err}`);
    }
  }
  if (due(cal.fomcAt, FOMC_EVERY)) {
    try {
      const events = parseFomc(await fetchText(FOMC_URL));
      if (events.length < 8) throw new Error('the FOMC page did not list its meetings');
      cal.add(events, { src: 'fed', now });
      cal.fomcAt = now;
      changed = true;
    } catch (err) {
      errors.push(`FOMC calendar: ${err?.message ?? err}`);
    }
  }
  cal.error = errors.join(' · ');
  cal.tryAt = errors.length ? now + RETRY : 0;
  if (changed) cal.save();
  return changed;
}

// ----- the filter

/** sorted event times per level: is a time within a window of one */
export class NewsBook {
  constructor(events = []) {
    this.at = {};
    for (const level of NEWS_LEVELS.slice(1)) {
      const ts = [...new Set(events.filter((e) => counts(e, level)).map((e) => e.t))].sort((a, b) => a - b);
      this.at[level] = Float64Array.from(ts);
    }
  }

  /** the first event time ≥ t at a level, or NaN */
  next(t, level) {
    const a = this.at[level];
    if (!a || !a.length) return NaN;
    let lo = 0;
    let hi = a.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (a[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    return lo < a.length ? a[lo] : NaN;
  }

  /** an event within `win` minutes either side of t */
  blocks(t, level, win = 30) {
    if (!level || level === 'off') return false;
    const n = this.next(t - win * MIN, level);
    return Number.isFinite(n) && n <= t + win * MIN;
  }
}

// ----- the book a thread uses (the desk sets it; the breeder reads the file)

let current = new NewsBook();
let fileSig = '';

export const currentNews = () => current;
export function setNews(book) {
  current = book instanceof NewsBook ? book : new NewsBook(book ?? []);
}

/** re-read the calendar file when it changed (cheap to call often) */
export function newsFromFile(file) {
  try {
    if (!file || !existsSync(file)) return current;
    const st = statSync(file);
    const sig = `${st.mtimeMs}:${st.size}`;
    if (sig !== fileSig) {
      fileSig = sig;
      setNews(new Calendar(file).book());
    }
  } catch {
    // keep the book we have
  }
  return current;
}
