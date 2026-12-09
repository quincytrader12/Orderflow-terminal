// Recording trades never waits long on the database, and never loses them to a busy one. The
// clean-up of old trades runs on the database thread; while it held the write lock, every live
// batch the windows sent waited up to two seconds on the app's main thread (every window stalled
// with it) and was then thrown away with "database is locked". Now a batch that meets a busy
// database is held in memory and written a moment later, in order; past a limit the oldest held
// trades are let go (said in the log).

const isBusy = (e) => /locked|busy/i.test(String(e?.message ?? e));

/**
 * write(venue, symbol, rows) writes one batch (and throws when the database is busy).
 * Returns { add(venue, symbol, rows) → number, flush() → boolean (all written), held }.
 */
export function makeRecordQueue(write, { max = 300_000, retryMs = 2000, log = () => {}, now = Date.now, schedule = (f, ms) => setTimeout(f, ms) } = {}) {
  /** batches waiting, oldest first: { venue, symbol, rows } */
  const held = [];
  let count = 0;
  let since = 0;
  let timer = null;
  let dropped = 0;
  const later = () => {
    if (timer) return;
    timer = schedule(() => {
      timer = null;
      if (!flush()) later();
    }, retryMs);
    timer?.unref?.();
  };
  function flush() {
    while (held.length) {
      const b = held[0];
      try {
        write(b.venue, b.symbol, b.rows);
      } catch (e) {
        if (isBusy(e)) return false;
        // anything else (a closed database): this batch cannot be written, the rest may
        log('warn', `recording held trades failed: ${e?.message ?? e}`);
      }
      held.shift();
      count -= b.rows.length;
    }
    if (since) {
      log('info', `the database was busy: the trades held meanwhile are written (${Math.round((now() - since) / 1000)} s later)${dropped ? ` — ${dropped} of the oldest had to be let go` : ''}`);
      since = 0;
      dropped = 0;
    }
    return true;
  }
  return {
    add(venue, symbol, rows) {
      if (!rows?.length) return 0;
      // in order: nothing jumps the queue while older trades wait
      if (!held.length) {
        try {
          return write(venue, symbol, rows);
        } catch (e) {
          if (!isBusy(e)) throw e;
        }
      }
      if (!since) {
        since = now();
        log('info', 'the database is busy — new trades are held for a moment');
      }
      held.push({ venue, symbol, rows });
      count += rows.length;
      while (count > max && held.length > 1) {
        const old = held.shift();
        count -= old.rows.length;
        dropped += old.rows.length;
      }
      later();
      return rows.length;
    },
    flush,
    get held() {
      return count;
    },
  };
}
