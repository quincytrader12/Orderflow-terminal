// Opening Novus Ordo always ends with its window on screen — the cases that used to leave nothing:
//   A. several quick clicks with nothing open: one copy starts and shows its window; the others leave
//   B. the open copy is frozen (paused, as a hard freeze is): a click closes it by itself and a fresh
//      copy shows its window — no question asked
//   C. the open copy's window is "visible" but not being drawn: a click notices (a snapshot of the
//      window), rebuilds the window, and when that is not drawn either, restarts without the
//      graphics card — the window ends up on screen
//
//   npm run build && npm run build:main && xvfb-run -a node e2e/launch2.mjs
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedDesktopLedger } from './unlock.mjs';

const require = createRequire(import.meta.url);
const exe = require('electron');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true;
let failedHere = false;
const expect = (cond, msg) => {
  if (!cond) {
    ok = false;
    failedHere = true;
  }
  console.error(`  ${cond ? '✓' : '✗'} ${msg}`);
};
/** when a case fails, the lines of its log that say what happened */
const explain = (f) => {
  if (!failedHere) return;
  console.error(f.readLog().split('\n').filter((l) => /second launch|another|copy|window shown|starting Novus|relaunch|frozen|drawn|rebuild|asking|safe mode|start-up: |STALL|singleton|lock/i.test(l)).slice(-60).join('\n'));
  failedHere = false;
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const procs = new Set();
/** yellow pixels (the starting window's step text) in the middle of the screen: is that window up? */
const yellowAtCentre = () => {
  const out = execFileSync('import', ['-display', process.env.DISPLAY || ':99', '-window', 'root', '-crop', '460x170+730+455', '-depth', '8', 'rgb:-'], { maxBuffer: 1 << 24 });
  let n = 0;
  for (let i = 0; i + 2 < out.length; i += 3) if (out[i] > 200 && out[i + 1] > 150 && out[i + 1] < 215 && out[i + 2] < 70) n++;
  return n;
};

async function fresh() {
  const userData = mkdtempSync(join(tmpdir(), 'novus-launch2-'));
  await seedDesktopLedger(userData);
  const logFile = join(userData, 'logs', 'novus.log');
  const readLog = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '');
  const env = { ...process.env, NOVUS_USER_DATA: userData };
  /** a click on Novus Ordo.exe: { proc, done: Promise<{ code, ms }> } */
  const click = (extra = {}) => {
    const t0 = Date.now();
    const proc = spawn(exe, ['.', '--no-sandbox'], { env: { ...env, ...extra }, stdio: 'ignore' });
    procs.add(proc.pid);
    const done = new Promise((r) => proc.on('exit', (code) => r({ code, ms: Date.now() - t0 })));
    return { proc, done };
  };
  const count = (re) => (readLog().match(re) ?? []).length;
  const until = async (fn, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return true;
      await sleep(250);
    }
    return fn();
  };
  const heartbeat = () => {
    try {
      return JSON.parse(readFileSync(join(userData, 'alive.json'), 'utf8'));
    } catch {
      return null;
    }
  };
  return { userData, readLog, click, count, until, heartbeat };
}

try {
  // A — several quick clicks, nothing open yet
  {
    console.error('• four quick clicks with Novus Ordo closed');
    const f = await fresh();
    const clicks = [];
    for (let i = 0; i < 4; i++) {
      clicks.push(f.click());
      await sleep(150);
    }
    const shown = await f.until(() => f.count(/window shown/g) >= 1, 60_000);
    const others = await Promise.race([Promise.all(clicks.slice(1).map((c) => c.done)), sleep(45_000).then(() => null)]);
    await sleep(3000);
    const running = clicks.filter((c) => alive(c.proc.pid));
    expect(shown, 'the window came up');
    expect(running.length === 1, `exactly one copy is left running (${running.length})`);
    expect(f.count(/window shown/g) === 1, `one main window, not several (${f.count(/window shown/g)})`);
    expect(others && others.every((r) => r.code === 0), 'the other clicks left on their own');
    explain(f);
    for (const c of running) c.proc.kill();
    await sleep(1500);
  }

  // B — the open copy freezes (paused, as a hard freeze is)
  {
    console.error('• a click while the open copy is frozen');
    const f = await fresh();
    const a = f.click();
    expect(await f.until(() => f.count(/window shown/g) >= 1, 60_000), 'the first copy showed its window');
    await sleep(3000);
    const before = yellowAtCentre();
    process.kill(a.proc.pid, 'SIGSTOP');
    const t0 = Date.now();
    const b = f.click();
    // within a few seconds the click shows its "starting" window — before, it showed nothing for 20 s
    let seen = 0;
    const seenBy = Date.now() + 5000;
    while (Date.now() < seenBy && seen < 20) {
      await sleep(500);
      seen = yellowAtCentre();
    }
    expect(before < 5 && seen >= 20, `the click's "starting" window is on screen within ${Math.round((Date.now() - t0) / 1000)} s of the click (yellow pixels ${before} → ${seen})`);
    const back = await f.until(() => f.count(/window shown/g) >= 2 && f.heartbeat()?.pid !== a.proc.pid && f.heartbeat()?.shown, 90_000);
    const hb = f.heartbeat();
    expect(!alive(a.proc.pid), 'the frozen copy is gone');
    expect(back && hb && hb.pid !== a.proc.pid && alive(hb.pid) && hb.shown, `a fresh copy shows its window (${Math.round((Date.now() - t0) / 1000)} s after the click)`);
    expect(!/asking what to do/.test(f.readLog()), 'nothing was asked');
    explain(f);
    if (hb?.pid && alive(hb.pid)) process.kill(hb.pid);
    for (const p of [a.proc.pid, b.proc.pid]) if (alive(p)) process.kill(p, 'SIGKILL');
    await sleep(1500);
  }

  // B2 — the open copy has gone quiet (its heartbeat stopped, it hears no clicks), but Windows still
  // passes the click on to it: Novus Ordo's own check closes it and starts again
  {
    console.error('• a click while the open copy has gone quiet');
    const f = await fresh();
    const a = f.click({ NOVUS_TEST_STALL_HEARTBEAT: '1' });
    expect(await f.until(() => f.count(/window shown/g) >= 1 && f.heartbeat()?.shown, 60_000), 'the first copy showed its window');
    await sleep(4000);
    const t0 = Date.now();
    const b = f.click();
    const r = await Promise.race([b.done, sleep(90_000).then(() => null)]);
    const back = await f.until(() => f.count(/window shown/g) >= 2 && f.heartbeat()?.pid !== a.proc.pid && f.heartbeat()?.shown, 60_000);
    const hb = f.heartbeat();
    const log = f.readLog();
    expect(/second launch: wait/.test(log), 'the click waited, saying what it was waiting for');
    expect(/(is frozen|is not answering) — closing it/.test(log) && /the frozen copy is closed/.test(log), 'it closed the quiet copy by itself');
    expect(r && r.code === 0 && !alive(a.proc.pid), `and left once it had started a fresh copy (${r ? Math.round(r.ms / 1000) : '—'} s)`);
    expect(back && hb && hb.pid !== a.proc.pid && alive(hb.pid) && hb.shown, `the fresh copy shows its window (${Math.round((Date.now() - t0) / 1000)} s after the click)`);
    expect(!/asking what to do/.test(log), 'nothing was asked');
    explain(f);
    if (hb?.pid && alive(hb.pid)) process.kill(hb.pid);
    await sleep(1500);
  }

  // C — visible, but not being drawn
  {
    console.error('• a click while the open window is not being drawn');
    const f = await fresh();
    const a = f.click({ NOVUS_TEST_UNDRAWN: '1' });
    expect(await f.until(() => f.count(/window shown/g) >= 1, 60_000), 'the first copy says its window is shown');
    await sleep(2000);
    const t0 = Date.now();
    const b = f.click({ NOVUS_TEST_UNDRAWN: '1' });
    const r = await Promise.race([b.done, sleep(120_000).then(() => null)]);
    const log = f.readLog();
    const hb = f.heartbeat();
    expect(/not being drawn/.test(log), 'the snapshot found the window was not being drawn');
    expect(/rebuilding the main window/.test(log), 'it rebuilt the window first');
    expect(/relaunching in safe mode: the window would not draw/.test(log), 'then restarted without the graphics card');
    expect(r && r.code === 0, `the click waited for all of that, then left (${r ? Math.round(r.ms / 1000) : '—'} s)`);
    expect(hb && hb.pid !== a.proc.pid && hb.safe && hb.shown && alive(hb.pid), 'the restarted copy (no graphics card) has its window on screen');
    expect(!/asking what to do/.test(log), 'nothing was asked');
    console.error(`    (${Math.round((Date.now() - t0) / 1000)} s from the click to a drawn window)`);
    if (hb?.pid && alive(hb.pid)) process.kill(hb.pid);
  }
} finally {
  for (const pid of procs) if (alive(pid)) process.kill(pid, 'SIGKILL');
}
if (!ok) process.exit(1);
console.error('Launch (part 2) check passed.');
