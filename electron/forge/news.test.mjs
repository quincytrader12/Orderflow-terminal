import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseFF, parseFomc, NewsBook, Calendar, refreshCalendar, newsFromFile, currentNews, setNews, FF_URL, FOMC_URL, FF_EVERY, RETRY } from './news.mjs';
import { Engine } from './concepts.mjs';
import { Bot, describe as words } from './models.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;

// the shapes the two sources really serve (December 2026 week; the Fed page's markup)
const FF = [
  { title: 'BusinessNZ Services Index', country: 'NZD', date: '2026-12-13T16:30:00-05:00', impact: 'Low', forecast: '', previous: '51.7' },
  { title: 'Core PPI m/m', country: 'USD', date: '2026-12-15T08:30:00-05:00', impact: 'High', forecast: '0.2%', previous: '0.1%' },
  { title: 'PPI m/m', country: 'USD', date: '2026-12-15T08:30:00-05:00', impact: 'High', forecast: '0.2%', previous: '0.3%' },
  { title: 'German ifo Business Climate', country: 'EUR', date: '2026-12-16T04:00:00-05:00', impact: 'High', forecast: '88.1', previous: '87.9' },
  { title: 'CB Leading Index m/m', country: 'USD', date: '2026-12-17T10:00:00-05:00', impact: 'Medium', forecast: '-0.2%', previous: '-0.3%' },
  { title: 'RBA Gov Bullock Speaks', country: 'AUD', date: '2026-12-18T19:00:00-05:00', impact: 'High', forecast: '', previous: '' },
  { title: 'broken', country: 'USD', date: 'not a date', impact: 'High' },
];
const meeting = (month, date) => `
        <div class="row fomc-meeting" ">
            <div class="fomc-meeting__month col-xs-5 col-sm-3 col-md-2"><strong>${month}</strong></div>
            <div class="fomc-meeting__date col-xs-4 col-sm-9 col-md-10 col-lg-1">${date}</div>
        </div>`;
const FED = `<div class="panel-heading"><h4><a id="1">2026 FOMC Meetings</a></h4></div>
${meeting('January', '27-28')}${meeting('June', '16-17*')}${meeting('October/November', '31-1')}
<div class="panel-heading"><h4><a id="2">2025 FOMC Meetings</a></h4></div>
${meeting('August', '22 (notation vote)')}${meeting('Apr/May', '30-1')}`;

describe('the economic calendar sources', () => {
  it('reads the ForexFactory week: each release with its impact, forecast and previous; the week Sunday to Sunday in New York', () => {
    const { events, cover } = parseFF(FF);
    expect(events.length).toBe(6);
    expect(events[1]).toMatchObject({ t: Date.UTC(2026, 11, 15, 13, 30), ccy: 'USD', impact: 'High', title: 'Core PPI m/m', fc: '0.2%', prev: '0.1%', src: 'ff' });
    expect(cover).toEqual([Date.UTC(2026, 11, 13, 5), Date.UTC(2026, 11, 20, 5)]);
    expect(parseFF(null)).toEqual({ events: [], cover: null });
  });

  it('reads the Fed calendar: the statement at 14:00 New York on the last day, across daylight saving and split months', () => {
    const ev = parseFomc(FED);
    expect(ev.map((e) => e.t)).toEqual([
      Date.UTC(2026, 0, 28, 19), // EST
      Date.UTC(2026, 5, 17, 18), // EDT
      Date.UTC(2026, 10, 1, 19), // "October/November 31-1": 1 November, after the clocks changed
      Date.UTC(2025, 4, 1, 18), // "Apr/May 30-1"
    ]);
    expect(ev[1].title).toMatch(/projections/);
    expect(ev.every((e) => e.src === 'fed' && e.ccy === 'USD' && e.impact === 'High')).toBe(true);
  });
});

describe('the news filter', () => {
  const { events } = parseFF(FF);
  const book = new NewsBook([...events, ...parseFomc(FED)]);
  const ppi = Date.UTC(2026, 11, 15, 13, 30);
  const ifo = Date.UTC(2026, 11, 16, 9);

  it('sorts events into levels: FOMC only, high-impact US, high-impact in the major currencies', () => {
    expect(book.at.fomc.length).toBe(4);
    // the two PPI prints share a minute: one time
    expect(book.at.high.length).toBe(4 + 1);
    // the ifo counts for the majors, the RBA (AUD) and the medium US print never do
    expect(book.at.major.length).toBe(4 + 2);
    expect(book.blocks(ifo, 'high', 60)).toBe(false);
    expect(book.blocks(ifo, 'major', 1)).toBe(true);
  });

  it('blocks only within the window either side', () => {
    expect(book.blocks(ppi - 15 * MIN, 'high', 15)).toBe(true);
    expect(book.blocks(ppi - 16 * MIN, 'high', 15)).toBe(false);
    expect(book.blocks(ppi + 30 * MIN, 'high', 30)).toBe(true);
    expect(book.blocks(ppi + 31 * MIN, 'high', 30)).toBe(false);
    expect(book.blocks(ppi, 'fomc', 60)).toBe(false);
    expect(book.blocks(ppi, 'off', 60)).toBe(false);
    expect(new NewsBook().blocks(ppi, 'high', 60)).toBe(false);
  });
});

describe('the stored calendar', () => {
  it('keeps every week it saw; a newer reading of a week replaces it; the Fed list is replaced whole; it survives a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cal-'));
    try {
      const now = Date.UTC(2026, 11, 14);
      const file = join(dir, 'calendar.json');
      const cal = new Calendar(file);
      const week = parseFF(FF);
      cal.add(week.events, { cover: week.cover, src: 'ff', now });
      cal.add(parseFomc(FED), { src: 'fed', now });
      expect(cal.events.length).toBe(6 + 4);
      // the feed drops a release and moves another: the week is read again
      const again = parseFF(FF.filter((x) => x.title !== 'RBA Gov Bullock Speaks'));
      cal.add(again.events, { cover: again.cover, src: 'ff', now });
      expect(cal.events.some((e) => e.title === 'RBA Gov Bullock Speaks')).toBe(false);
      cal.add(parseFomc(FED).slice(0, 2), { src: 'fed', now });
      expect(cal.events.filter((e) => e.src === 'fed').length).toBe(2);
      // a later week extends the record
      const next = parseFF([{ title: 'CPI m/m', country: 'USD', date: '2027-01-13T08:30:00-05:00', impact: 'High', forecast: '0.3%', previous: '0.2%' }]);
      cal.add(next.events, { cover: next.cover, src: 'ff', now });
      expect(cal.cover.length).toBe(2);
      cal.save();
      const back = new Calendar(file);
      expect(back.events).toEqual(cal.events);
      expect(back.cover).toEqual(cal.cover);
      const st = back.status(Date.UTC(2026, 11, 15, 12));
      expect(st.next).toMatchObject({ title: 'Core PPI m/m', ccy: 'USD' });
      expect(st.weeks).toBe(2);
      const v = back.view(Date.UTC(2026, 11, 15, 12));
      expect(v.file).toBe(file);
      expect(v.size).toBeGreaterThan(100);
      expect(v.sources.map((s) => s.url)).toEqual([FF_URL, FOMC_URL]);
      expect(v.events.find((e) => e.title === 'Core PPI m/m').levels).toEqual(['high', 'major']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads each source at its pace; a failure waits thirty minutes and says why; a forced read keeps five minutes apart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cal-'));
    try {
      const cal = new Calendar(join(dir, 'calendar.json'));
      const calls = [];
      let fail = false;
      const fetchText = async (url) => {
        calls.push(url);
        if (fail) throw new Error('503 Service Unavailable');
        return url === FF_URL ? JSON.stringify(FF) : FED + FED.replaceAll('2026', '2024').replaceAll('2025', '2023');
      };
      const t0 = Date.UTC(2026, 11, 14);
      expect(await refreshCalendar(cal, fetchText, t0)).toBe(true);
      expect(calls).toEqual([FF_URL, FOMC_URL]);
      expect(await refreshCalendar(cal, fetchText, t0 + HOUR)).toBe(false);
      expect(calls.length).toBe(2);
      // four hours on: the week again, not the Fed
      fail = true;
      expect(await refreshCalendar(cal, fetchText, t0 + FF_EVERY)).toBe(false);
      expect(cal.error).toMatch(/ForexFactory: 503/);
      expect(await refreshCalendar(cal, fetchText, t0 + FF_EVERY + RETRY - MIN)).toBe(false);
      expect(calls.length).toBe(3);
      fail = false;
      expect(await refreshCalendar(cal, fetchText, t0 + FF_EVERY + RETRY)).toBe(true);
      expect(cal.error).toBe('');
      // the panel's button: both sources, but not twice within five minutes
      const n = calls.length;
      await refreshCalendar(cal, fetchText, t0 + FF_EVERY + RETRY + 6 * MIN, { force: true });
      expect(calls.length).toBe(n + 2);
      await refreshCalendar(cal, fetchText, t0 + FF_EVERY + RETRY + 8 * MIN, { force: true });
      expect(calls.length).toBe(n + 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the breeder thread picks up the desk file when it changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cal-'));
    try {
      const file = join(dir, 'calendar.json');
      const cal = new Calendar(file);
      cal.add(parseFomc(FED), { src: 'fed', now: Date.UTC(2026, 0, 1) });
      cal.save();
      expect(newsFromFile(file).at.fomc.length).toBe(4);
      cal.add(parseFF(FF).events, { cover: parseFF(FF).cover, src: 'ff', now: Date.UTC(2026, 0, 1) });
      cal.save();
      utimesSync(file, new Date(), new Date(Date.now() + 5000));
      expect(newsFromFile(file).at.high.length).toBe(5);
    } finally {
      setNews([]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a bot with the news filter', () => {
  // July 2026 (New York on UTC−4): the weekly Quarterly Theory case — Tuesday runs Monday's low and closes back in
  const nyT = (h, m = 0, day = 14) => Date.UTC(2026, 6, day, h + 4, m);
  const within = (t, a, b) => t >= a && t < b;
  const px = (t) => {
    if (t === nyT(3, 0, 13)) return [100, 101, 100, 100];
    if (t === nyT(5, 0, 13)) return [100, 100, 99, 100];
    if (within(t, nyT(2, 0), nyT(2, 5))) return [100, 100, 98.5, 98.8];
    if (within(t, nyT(2, 5), nyT(2, 10))) return [98.8, 99.6, 98.8, 99.5];
    if (t >= nyT(2, 10)) return [99.5, 99.55, 99.45, 99.5];
    return [100, 100.05, 99.95, 100];
  };
  const base = { tf: 5, htf: 60, anchor: 'ny17', k: 2, dispK: 1.2, kz: 'any', bias: 'none', tgt: 'rr', rr: 2, minRR: 1, pad: 0, be: 0, ttl: 4, minStop: 6, wknd: true, hold: 240, cycle: 'week', phase: 'q2', seq: 'any', trig: 'close', trueOpen: false, psp: false, qtgt: 'q1' };
  const cpi = { t: nyT(2, 30), ccy: 'USD', impact: 'High', title: 'CPI m/m', src: 'ff' };
  const run = (g, book) => {
    const e = new Engine({ tf: 5, htf: 60 });
    if (book) e.news = book;
    const bot = new Bot('qt', g);
    const out = [];
    for (let t = nyT(18, 0, 12); t < nyT(4); t += MIN) {
      const [o, h, l, c] = px(t);
      if (e.push(t, o, h, l, c, 1, null)) {
        const ord = bot.decide(e);
        if (ord) out.push(ord);
      }
    }
    return out;
  };

  it('takes no new entry within its window of a release of its level', () => {
    const book = new NewsBook([cpi]);
    // the signal closes at 02:10; the CPI is at 02:30
    expect(run({ ...base, news: 'off', nwin: 30 }, book).length).toBe(1);
    expect(run({ ...base, news: 'high', nwin: 30 }, book).length).toBe(0);
    expect(run({ ...base, news: 'high', nwin: 15 }, book).length).toBe(1);
    expect(run({ ...base, news: 'fomc', nwin: 60 }, book).length).toBe(1);
    // bots bred before the news genes trade as before
    expect(run({ ...base }, book).length).toBe(1);
  });

  it("reads the thread's calendar when its engine has none, and says so in its words", () => {
    setNews([cpi]);
    try {
      expect(currentNews().at.high.length).toBe(1);
      expect(run({ ...base, news: 'high', nwin: 30 }).length).toBe(0);
    } finally {
      setNews([]);
    }
    expect(words('qt', { ...base, news: 'high', nwin: 30 }).words).toMatch(/no entries near high-impact US news \(±30m\)/);
    expect(words('qt', { ...base, news: 'off', nwin: 30 }).words).not.toMatch(/news/);
  });
});
