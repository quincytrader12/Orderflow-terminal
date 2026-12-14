// Economic calendar: the scheduled releases behind the Bot Forge's news filter.
//
//   Upcoming / This week / History   every release with its impact, currency, forecast and previous value,
//                                     grouped by day, with the countdown to the next high-impact US release
//                                     and the filter levels each one counts at
//   Sources & data                    where the calendar lives on disk, how much it holds, which weeks are
//                                     recorded, and each source with its address, pace and last read
//
// The calendar itself is kept by the desktop app (electron/forge/news.mjs): ForexFactory's weekly feed
// every four hours, the Federal Reserve's FOMC calendar daily.
import { Fragment, useEffect, useMemo, useState } from 'react';
import { desktop, DesktopOnlyError, type CalendarEvent, type CalendarView } from '../desktop/bridge';
import { Empty, Select, Spacer, Toolbar, useTicker, type PanelProps } from '../ui/controls';

export type EcoView = 'upcoming' | 'week' | 'history' | 'data';
export type EcoCcy = 'all' | 'usd' | 'majors';
export type EcoTz = 'local' | 'ny' | 'utc';
export interface EcoCalConfig {
  view: EcoView;
  high: boolean;
  medium: boolean;
  low: boolean;
  ccy: EcoCcy;
  tz: EcoTz;
}
export const ECOCAL_DEFAULTS: EcoCalConfig = { view: 'upcoming', high: true, medium: true, low: false, ccy: 'majors', tz: 'local' };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MAJORS = new Set(['USD', 'EUR', 'GBP', 'JPY', 'CNY', 'All']);
const TZ: Record<EcoTz, string | undefined> = { local: undefined, ny: 'America/New_York', utc: 'UTC' };
const TZ_WORD: Record<EcoTz, string> = { local: 'Local time', ny: 'New York', utc: 'UTC' };
const LEVEL_WORD: Record<string, string> = { fomc: 'FOMC', high: 'US HIGH', major: 'MAJORS' };
const LEVEL_TITLE: Record<string, string> = {
  fomc: 'Counts for bots filtering FOMC decisions',
  high: 'Counts for bots filtering high-impact US news',
  major: 'Counts for bots filtering high-impact news in USD, EUR, GBP, JPY and CNY',
};

const fmtBytes = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(2)} MB` : `${Math.max(0, n / 1e3).toFixed(1)} KB`);
const span = (ms: number) => {
  const a = Math.abs(ms);
  if (a < MIN) return `${Math.round(a / 1000)}s`;
  if (a < HOUR) return `${Math.floor(a / MIN)}m`;
  if (a < DAY) return `${Math.floor(a / HOUR)}h ${Math.floor((a % HOUR) / MIN)}m`;
  return `${Math.floor(a / DAY)}d ${Math.floor((a % DAY) / HOUR)}h`;
};
const clock = (ms: number) => {
  const a = Math.max(0, ms);
  const d = Math.floor(a / DAY);
  const h = Math.floor((a % DAY) / HOUR);
  const m = Math.floor((a % HOUR) / MIN);
  const s = Math.floor((a % MIN) / 1000);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d ? `${d}d ` : ''}${p(h)}:${p(m)}:${p(s)}`;
};

function fmt(tz: EcoTz) {
  const zone = TZ[tz];
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const dayWord = new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const full = new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const nyTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return {
    time: (t: number) => time.format(t),
    day: (t: number) => dayKey.format(t),
    dayWord: (t: number) => dayWord.format(t),
    full: (t: number) => full.format(t),
    ny: (t: number) => nyTime.format(t),
  };
}

function Impact({ level }: { level: string }) {
  const n = level === 'High' ? 3 : level === 'Medium' ? 2 : level === 'Low' ? 1 : 0;
  const cls = level === 'High' ? 'hi' : level === 'Medium' ? 'md' : 'lo';
  return (
    <span className={`eco-impact ${cls}`} title={`${level || 'No'} impact`}>
      {[0, 1, 2].map((i) => (
        <i key={i} className={i < n ? 'on' : ''} />
      ))}
      <b>{level === 'High' ? 'HIGH' : level === 'Medium' ? 'MED' : level === 'Low' ? 'LOW' : level ? level.toUpperCase().slice(0, 4) : '—'}</b>
    </span>
  );
}

export function EconomicCalendar({ config: c, setConfig }: PanelProps<EcoCalConfig>) {
  const [v, setV] = useState<CalendarView | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');
  useTicker(1000);

  const load = () => {
    if (!desktop) return;
    desktop.calendar
      .view()
      .then((x) => {
        setV(x);
        setMsg('');
      })
      .catch((e) => setMsg(String((e as Error).message ?? e)));
  };
  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    const off = desktop?.calendar.onChanged(() => load());
    return () => {
      clearInterval(t);
      off?.();
    };
  }, []);

  const f = useMemo(() => fmt(c.tz), [c.tz]);
  const now = Date.now();

  const rows = useMemo(() => {
    if (!v) return [] as CalendarEvent[];
    const needle = q.trim().toLowerCase();
    const from = c.view === 'upcoming' ? now - 2 * HOUR : c.view === 'week' ? weekFrom(now, c.tz) : 0;
    const to = c.view === 'upcoming' ? now + 14 * DAY : c.view === 'week' ? weekFrom(now, c.tz) + 7 * DAY : now;
    const list = v.events.filter((e) => {
      if (e.t < from || e.t >= to) return false;
      const imp = e.impact === 'High' ? c.high : e.impact === 'Medium' ? c.medium : c.low;
      if (!imp) return false;
      if (c.ccy === 'usd' && e.ccy !== 'USD') return false;
      if (c.ccy === 'majors' && !MAJORS.has(e.ccy)) return false;
      if (needle && !`${e.title} ${e.ccy}`.toLowerCase().includes(needle)) return false;
      return true;
    });
    return c.view === 'history' ? list.reverse().slice(0, 2500) : list;
  }, [v, c.view, c.high, c.medium, c.low, c.ccy, c.tz, q, Math.floor(now / MIN)]);

  if (!desktop)
    return (
      <div className="panel">
        <Empty>{new DesktopOnlyError('The economic calendar').message}</Empty>
      </div>
    );

  const refresh = async () => {
    setBusy(true);
    setMsg('Reading ForexFactory and the Federal Reserve…');
    try {
      const x = await desktop!.calendar.refresh();
      setV(x);
      setMsg(x.status.error ? x.status.error : `Read at ${f.full(Date.now())}`);
    } catch (e) {
      setMsg(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  };
  const openFolder = () =>
    desktop!.calendar
      .openFolder()
      .then((err) => err && setMsg(err))
      .catch((e) => setMsg(String((e as Error).message ?? e)));

  const st = v?.status;
  const next = v?.events.find((e) => e.t >= now && e.levels.includes('high')) ?? null;
  const nextFomc = v?.events.find((e) => e.t >= now && e.levels.includes('fomc')) ?? null;
  // the default filter window (±30 minutes) around a high-impact US release
  const hot = v?.events.find((e) => Math.abs(e.t - now) <= 30 * MIN && e.levels.includes('high')) ?? null;
  const nextIdx = rows.findIndex((e) => e.t >= now);

  return (
    <div className="panel eco" data-ecocal>
      <Toolbar>
        {(
          [
            ['upcoming', 'Upcoming'],
            ['week', 'This week'],
            ['history', 'History'],
            ['data', 'Sources & data'],
          ] as [EcoView, string][]
        ).map(([id, word]) => (
          <button key={id} className={`chip ${c.view === id ? 'active' : ''}`} onClick={() => setConfig({ view: id })}>
            {word}
          </button>
        ))}
        {c.view !== 'data' && (
          <>
            <span className="eco-sep" />
            <button className={`chip eco-imp hi ${c.high ? 'active' : ''}`} onClick={() => setConfig({ high: !c.high })} title="High impact">
              High
            </button>
            <button className={`chip eco-imp md ${c.medium ? 'active' : ''}`} onClick={() => setConfig({ medium: !c.medium })} title="Medium impact">
              Medium
            </button>
            <button className={`chip eco-imp lo ${c.low ? 'active' : ''}`} onClick={() => setConfig({ low: !c.low })} title="Low impact and holidays">
              Low
            </button>
            <Select<EcoCcy>
              value={c.ccy}
              options={[
                { value: 'majors', label: 'USD EUR GBP JPY CNY' },
                { value: 'usd', label: 'USD only' },
                { value: 'all', label: 'All currencies' },
              ]}
              onChange={(ccy) => setConfig({ ccy })}
              title="Currencies"
            />
            <input className="ctl eco-search" placeholder="Search events" value={q} onChange={(e) => setQ(e.target.value)} />
          </>
        )}
        <Spacer />
        <Select<EcoTz>
          value={c.tz}
          options={[
            { value: 'local', label: 'Local time' },
            { value: 'ny', label: 'New York' },
            { value: 'utc', label: 'UTC' },
          ]}
          onChange={(tz) => setConfig({ tz })}
          title="Time zone"
        />
        <button className="chip" disabled={busy} onClick={() => void refresh()} title="Read the sources now (each at most once every five minutes)">
          {busy ? 'Reading…' : 'Refresh'}
        </button>
        <button className="chip" onClick={() => void openFolder()} title={v?.file ?? ''}>
          Open folder
        </button>
      </Toolbar>

      <div className="eco-head">
        <div className={`eco-card next ${next && next.t - now < 2 * HOUR ? 'soon' : ''}`}>
          <div className="k">Next high-impact US release</div>
          {next ? (
            <>
              <div className="v">{next.title}</div>
              <div className="s">
                {f.full(next.t)}
                {c.tz !== 'ny' && <span className="muted"> · {f.ny(next.t)} NY</span>}
              </div>
              <div className="eco-count">{clock(next.t - now)}</div>
            </>
          ) : (
            <div className="s muted">{st?.events ? 'None scheduled in the recorded weeks' : 'Not read yet'}</div>
          )}
        </div>
        <div className="eco-card">
          <div className="k">Next FOMC decision</div>
          {nextFomc ? (
            <>
              <div className="v">{nextFomc.title.replace('FOMC statement', 'Statement')}</div>
              <div className="s">{f.full(nextFomc.t)}</div>
              <div className="eco-count small">in {span(nextFomc.t - now)}</div>
            </>
          ) : (
            <div className="s muted">—</div>
          )}
        </div>
        <div className={`eco-card ${hot ? 'alert' : 'clear'}`}>
          <div className="k">Forge news filter (±30 min, US high impact)</div>
          <div className="v">{hot ? 'IN WINDOW' : 'CLEAR'}</div>
          <div className="s">{hot ? `${hot.title} ${hot.t > now ? `in ${span(hot.t - now)}` : `${span(now - hot.t)} ago`}: bots with this filter take no new entries` : 'Bots with the news filter may enter'}</div>
        </div>
        <div className="eco-card">
          <div className="k">Calendar</div>
          <div className="v">{st ? `${st.events.toLocaleString()} events` : '—'}</div>
          <div className="s">
            {st ? `${st.fomc} FOMC · ${st.weeks} week${st.weeks === 1 ? '' : 's'} of releases recorded` : ''}
            {st?.ffAt ? ` · read ${span(now - st.ffAt)} ago` : ''}
          </div>
        </div>
      </div>
      {(msg || st?.error) && <div className={`eco-msg ${st?.error ? 'warn' : ''}`}>{msg || st?.error}</div>}

      <div className="scroll">
        {!v ? (
          <Empty>Loading the calendar…</Empty>
        ) : c.view === 'data' ? (
          <DataView v={v} f={f} now={now} />
        ) : !rows.length ? (
          <Empty>
            {v.events.length
              ? 'No release matches these filters.'
              : 'The calendar has not been read yet. It loads a few seconds after the app starts — or press Refresh.'}
            {c.view === 'history' && v.status.since ? ` Releases are recorded from ${f.dayWord(v.status.since)}; FOMC decisions go back to 2021.` : ''}
          </Empty>
        ) : (
          <table className="grid eco-table">
            <thead>
              <tr>
                <th>Time</th>
                <th className="l">Ccy</th>
                <th className="l">Impact</th>
                <th className="l">Event</th>
                <th>Forecast</th>
                <th>Previous</th>
                <th className="l">News filter</th>
                <th>{c.view === 'history' ? 'Released' : 'Countdown'}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e, i) => {
                const head = i === 0 || f.day(rows[i - 1].t) !== f.day(e.t);
                const past = e.t < now;
                // the NOW line sits above the next release (above its day when that is a later day)
                const nowRow = c.view !== 'history' && i === nextIdx;
                const nowLine = (
                  <tr className="eco-now">
                    <td colSpan={8}>
                      <span>NOW · {f.full(now)}</span>
                    </td>
                  </tr>
                );
                return (
                  <Fragment key={`${e.t}|${e.ccy}|${e.title}`}>
                    {nowRow && f.day(e.t) !== f.day(now) && nowLine}
                    {head && (
                      <tr className="eco-day">
                        <td colSpan={8}>
                          {f.dayWord(e.t)}
                          {f.day(e.t) === f.day(now) && <span className="eco-today">TODAY</span>}
                        </td>
                      </tr>
                    )}
                    {nowRow && f.day(e.t) === f.day(now) && nowLine}
                    <tr className={`${past ? 'eco-past' : ''} ${i === nextIdx ? 'eco-next' : ''} ${e.impact === 'High' ? 'eco-hi' : ''}`}>
                      <td title={c.tz !== 'ny' ? `${f.ny(e.t)} New York` : undefined}>{f.time(e.t)}</td>
                      <td className="l">
                        <span className="eco-ccy">{e.ccy}</span>
                      </td>
                      <td className="l">
                        <Impact level={e.impact} />
                      </td>
                      <td className="l eco-title" title={e.src === 'fed' ? 'Federal Reserve FOMC calendar' : 'ForexFactory weekly calendar'}>
                        {e.title}
                      </td>
                      <td>{e.fc || <span className="faint">—</span>}</td>
                      <td>{e.prev || <span className="faint">—</span>}</td>
                      <td className="l">
                        {e.levels.map((l) => (
                          <span key={l} className={`eco-tag ${l}`} title={LEVEL_TITLE[l]}>
                            {LEVEL_WORD[l]}
                          </span>
                        ))}
                      </td>
                      <td className={past ? 'muted' : e.t - now < HOUR ? 'eco-soon' : ''}>{past ? `${span(now - e.t)} ago` : `in ${span(e.t - now)}`}</td>
                    </tr>
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      <div className="eco-foot">
        <span>{TZ_WORD[c.tz]}</span>
        <span>Sources: ForexFactory weekly calendar · Federal Reserve FOMC calendar</span>
        <span>Actual figures are not in the free feed</span>
      </div>
    </div>
  );
}

/** the start of the current week (Monday 00:00) in the chosen zone */
function weekFrom(now: number, tz: EcoTz) {
  const zone = TZ[tz];
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const wd = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.find((p) => p.type === 'weekday')?.value ?? 'Mon');
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return now - Math.max(0, wd) * DAY - h * HOUR - m * MIN - (now % MIN);
}

function DataView({ v, f, now }: { v: CalendarView; f: ReturnType<typeof fmt>; now: number }) {
  const st = v.status;
  const folder = v.file.replace(/[\\/][^\\/]+$/, '');
  const name = v.file.slice(folder.length + 1);
  const byCcy = useMemo(() => {
    const m = new Map<string, { n: number; high: number }>();
    for (const e of v.events) {
      const x = m.get(e.ccy) ?? { n: 0, high: 0 };
      x.n++;
      if (e.impact === 'High') x.high++;
      m.set(e.ccy, x);
    }
    return [...m.entries()].sort((a, b) => b[1].n - a[1].n);
  }, [v]);
  const fomc = v.events.filter((e) => e.src === 'fed');
  const years = [...new Set(fomc.map((e) => new Date(e.t).getUTCFullYear()))].sort((a, b) => b - a);
  return (
    <div className="eco-data">
      <div className="stat-grid" style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}>
        <div className="stat">
          <div className="k">Events stored</div>
          <div className="v">{st.events.toLocaleString()}</div>
          <div className="s">{st.ffEvents.toLocaleString()} releases · {st.fomc} FOMC</div>
        </div>
        <div className="stat">
          <div className="k">Releases recorded</div>
          <div className="v">
            {st.weeks} week{st.weeks === 1 ? '' : 's'}
          </div>
          <div className="s">{st.since ? `since ${f.dayWord(st.since)}` : 'none yet'}</div>
        </div>
        <div className="stat">
          <div className="k">FOMC history</div>
          <div className="v">{years.length ? `${years[years.length - 1]}–${years[0]}` : '—'}</div>
          <div className="s">{fomc.length} scheduled decisions</div>
        </div>
        <div className="stat">
          <div className="k">File size</div>
          <div className="v">{fmtBytes(v.size)}</div>
          <div className="s">JSON · releases kept 400 days</div>
        </div>
      </div>

      <h4 className="eco-h">Storage</h4>
      <table className="grid eco-kv">
        <tbody>
          <tr>
            <td className="l k">Folder</td>
            <td className="l eco-path" title={folder}>
              {folder}
            </td>
          </tr>
          <tr>
            <td className="l k">File</td>
            <td className="l eco-path">{name}</td>
          </tr>
          <tr>
            <td className="l k">Format</td>
            <td className="l">JSON: one row per event — time (UTC ms), currency, impact, title, source, forecast, previous — plus the recorded weeks and the last read of each source</td>
          </tr>
          <tr>
            <td className="l k">Read by</td>
            <td className="l">This panel, the Bot Forge's paper and live bots, and the Forge breeder (the same file, so a bot is tested on the news it trades around)</td>
          </tr>
        </tbody>
      </table>

      <h4 className="eco-h">Sources</h4>
      <table className="grid eco-src">
        <thead>
          <tr>
            <th>Source</th>
            <th className="l">Address</th>
            <th>Read every</th>
            <th>Last read</th>
            <th>Events</th>
          </tr>
        </thead>
        <tbody>
          {v.sources.map((s) => (
            <tr key={s.id}>
              <td className="l" title={s.what}>
                <b>{s.name}</b>
                <div className="eco-what">{s.what}</div>
              </td>
              <td className="l eco-path">{s.url}</td>
              <td>{span(s.every)}</td>
              <td>{s.at ? `${f.full(s.at)} (${span(now - s.at)} ago)` : <span className="faint">never</span>}</td>
              <td>{s.events.toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="eco-cols">
        <div>
          <h4 className="eco-h">Recorded weeks</h4>
          {v.cover.length ? (
            <table className="grid">
              <thead>
                <tr>
                  <th>From</th>
                  <th className="l">To</th>
                  <th>Length</th>
                </tr>
              </thead>
              <tbody>
                {[...v.cover].reverse().map(([a, b]) => (
                  <tr key={a}>
                    <td>{f.full(a)}</td>
                    <td className="l muted">{f.full(b)}</td>
                    <td>{span(b - a)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="eco-note">No week recorded yet.</div>
          )}
          <div className="eco-note">
            ForexFactory serves one week at a time, so earlier weeks cannot be downloaded: the history grows while the app runs. Before the first recorded week the news filter knows the FOMC decisions only.
          </div>
        </div>
        <div>
          <h4 className="eco-h">By currency</h4>
          <table className="grid">
            <thead>
              <tr>
                <th>Currency</th>
                <th>Events</th>
                <th>High impact</th>
              </tr>
            </thead>
            <tbody>
              {byCcy.map(([ccy, x]) => (
                <tr key={ccy}>
                  <td>
                    <span className="eco-ccy">{ccy}</span>
                  </td>
                  <td>{x.n.toLocaleString()}</td>
                  <td>{x.high.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div>
          <h4 className="eco-h">FOMC decisions</h4>
          <table className="grid">
            <thead>
              <tr>
                <th>Statement</th>
                <th className="l">Meeting</th>
              </tr>
            </thead>
            <tbody>
              {[...fomc].reverse().map((e) => (
                <tr key={e.t} className={e.t < now ? 'eco-past' : ''}>
                  <td>{f.full(e.t)}</td>
                  <td className="l">{e.title.includes('projections') ? 'with projections' : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
