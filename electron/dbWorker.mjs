// The database's heavy work, on a thread of its own so the app's main process
// never stalls on it: deleting old recorded trades (in small chunks), reading
// a market's history for the charts (as typed columns, a page at a time), and
// keeping the write-ahead log small. It opens its own connections; the main
// process keeps one for the small, quick reads and writes.
import { parentPort } from 'node:worker_threads';
import { openConnection, pruneChunked, pruneFlowChunked, readColumns, readColumnsFromFile, recordChunked } from './db.mjs';
import { flowFromTrades, joinFlow } from './cswarm/flowBars.mjs';

/**
 * A coin's 10-second order-flow candles since `from`, packed seven numbers a candle (time, open,
 * high, low, close, volume, buy volume): those the swarm saved, joined with any built from the
 * trades the terminal recorded for its charts (Hyperliquid's, the swarm's exchange).
 */
async function flowOf(file, coin, from) {
  const sql = openConnection(file, true);
  try {
    const saved = sql
      .prepare('SELECT t, o, h, l, c, v, bv FROM flow_bars WHERE coin = ? AND t >= ? ORDER BY t')
      .all(coin, from)
      .map((r) => ({ time: r.t, open: r.o, high: r.h, low: r.l, close: r.c, volume: r.v, buyVol: r.bv }));
    const cols = await readColumns(sql, 'hyperliquid', coin, from, Date.now(), 6_000_000, 100_000);
    const bars = joinFlow(flowFromTrades(cols), saved);
    const packed = new Float64Array(bars.length * 7);
    for (let i = 0, k = 0; i < bars.length; i++, k += 7) {
      const b = bars[i];
      packed[k] = b.time;
      packed[k + 1] = b.open;
      packed[k + 2] = b.high;
      packed[k + 3] = b.low;
      packed[k + 4] = b.close;
      packed[k + 5] = b.volume;
      packed[k + 6] = b.buyVol;
    }
    return packed;
  } finally {
    sql.close();
  }
}

/** typed arrays in shared memory, copied into plain buffers that can be handed over (and sent on to a window) */
function plain(cols) {
  const out = {};
  const transfer = [];
  for (const k of ['t', 'p', 'q', 's']) {
    const a = new cols[k].constructor(cols[k].length);
    a.set(cols[k]);
    out[k] = a;
    transfer.push(a.buffer);
  }
  return { out, transfer };
}

parentPort.on('message', async (m) => {
  try {
    if (m.type === 'columns') {
      const cols = await readColumnsFromFile(m.file, m.venue, m.symbol, m.from, m.to, m.limit);
      const { out, transfer } = plain(cols);
      parentPort.postMessage({ id: m.id, cols: out }, transfer);
      return;
    }
    if (m.type === 'prune') {
      const sql = openConnection(m.file);
      try {
        const deleted = await pruneChunked(sql, m.olderThan, { skip: m.skip ?? [] });
        // fold the log back into the database and shrink it, without waiting on readers
        sql.exec('PRAGMA wal_checkpoint(PASSIVE);');
        parentPort.postMessage({ id: m.id, deleted });
      } finally {
        sql.close();
      }
      return;
    }
    if (m.type === 'record') {
      const sql = openConnection(m.file);
      try {
        parentPort.postMessage({ id: m.id, n: await recordChunked(sql, m.venue, m.symbol, m.rows) });
      } finally {
        sql.close();
      }
      return;
    }
    if (m.type === 'flow') {
      const packed = await flowOf(m.file, m.coin, m.from);
      parentPort.postMessage({ id: m.id, packed }, [packed.buffer]);
      return;
    }
    if (m.type === 'flowPrune') {
      const sql = openConnection(m.file);
      try {
        const deleted = await pruneFlowChunked(sql, m.olderThan);
        parentPort.postMessage({ id: m.id, deleted });
      } finally {
        sql.close();
      }
      return;
    }
    if (m.type === 'checkpoint') {
      const sql = openConnection(m.file);
      try {
        sql.exec('PRAGMA wal_checkpoint(PASSIVE);');
      } finally {
        sql.close();
      }
      parentPort.postMessage({ id: m.id, ok: true });
      return;
    }
    parentPort.postMessage({ id: m.id, error: `unknown task ${m.type}` });
  } catch (e) {
    parentPort.postMessage({ id: m.id, error: String(e?.message ?? e) });
  }
});
