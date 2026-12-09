// Start-up you can see: the watchdog notices a frozen main thread and says which step it is
// stuck on; a start that never showed its window is noticed by the next one.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extrasFailedBefore, failedBefore, lastStart, lowMemory, makeExitGuard, makeStallWatch, pidAlive, splashHtml, startStartup } from './startup.mjs';

describe('start-up', () => {
  it('the watchdog writes when the main thread stops answering, names the step, repeats, and says when it is back', () => {
    let beat = 0;
    let t = 0;
    const lines = [];
    const w = makeStallWatch(() => beat, () => 'database', (l) => lines.push(l), { now: () => t });
    for (let i = 0; i < 5; i++) {
      t += 1000;
      beat++;
      w.tick();
    }
    expect(lines).toEqual([]);
    for (let i = 0; i < 15; i++) {
      t += 1000;
      w.tick();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/STALL — the app's main thread has not answered for 15 s, during: database/);
    t += 30_000;
    w.tick();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/for 45 s/);
    beat++;
    t += 1000;
    w.tick();
    expect(lines[2]).toMatch(/answers again after 46 s/);
  });

  it('the watchdog’s decision runs on its own (it is copied into its thread as text)', () => {
    const f = new Function(`return (${makeStallWatch.toString()})`)();
    let t = 0;
    const lines = [];
    const w = f(() => 0, () => 'page', (l) => lines.push(l), { now: () => t });
    t = 16_000;
    w.tick();
    expect(lines[0]).toMatch(/during: page/);
  });

  it('records each step, and the next start knows whether the window was ever shown', () => {
    const dir = mkdtempSync(join(tmpdir(), 'novus-start-'));
    const logs = [];
    const b = startStartup(dir, join(dir, 'novus.log'), (_l, m) => logs.push(m));
    b.step('database');
    b.step('main window');
    expect(lastStart(dir).step).toBe('main window');
    // a start stopped here (its process gone): the next one notices
    const gone = () => false;
    expect(failedBefore(lastStart(dir), process.pid + 1, gone)).toBe(true);
    // …but a copy still running is only still starting (a second click on the way is not a failed start)
    expect(failedBefore(lastStart(dir), process.pid + 1)).toBe(false);
    b.shown();
    expect(lastStart(dir).shown).toBe(true);
    expect(failedBefore(lastStart(dir), process.pid + 1, gone)).toBe(false);
    expect(logs.some((m) => /start-up: database took .* → main window/.test(m))).toBe(true);
    expect(logs.some((m) => /window on screen .* after launch/.test(m))).toBe(true);
    b.stop();
    // nothing recorded yet: nothing to worry about
    expect(failedBefore(null)).toBe(false);
  });

  it('the starting window shows the step, escaped, and why it runs without the graphics card', () => {
    const h = splashHtml('opening <your> data', true);
    expect(h).toContain('opening &lt;your&gt; data');
    expect(h).toContain('without the graphics card');
    expect(h).toContain("default-src 'none'");
    expect(splashHtml('x', false)).not.toContain('without the graphics card');
  });
});

describe('start-up extras', () => {
  it('a start that froze while starting the extras makes the next one leave them off', async () => {
    const gone = () => false;
    expect(extrasFailedBefore({ pid: 1, step: 'extras', shown: true }, 2, gone)).toBe(true);
    expect(extrasFailedBefore({ pid: 1, step: 'running', shown: true }, 2, gone)).toBe(false);
    expect(extrasFailedBefore({ pid: 2, step: 'extras', shown: true }, 2, gone)).toBe(false);
    expect(extrasFailedBefore(null, 2, gone)).toBe(false);
    // the copy before is still running (a second click while it started its extras): not a freeze
    expect(extrasFailedBefore({ pid: 1, step: 'extras', shown: true }, 2, () => true)).toBe(false);
  });

  it('knows a running process from a gone one', () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(0)).toBe(false);
    expect(pidAlive(2 ** 22 + 12345)).toBe(false);
  });
});

describe('closing always ends', () => {
  it('the guard ends the process once closing has taken too long — not before, and only once', () => {
    let flag = 0;
    let t = 0;
    let kills = 0;
    const lines = [];
    const g = makeExitGuard(() => flag, () => kills++, (l) => lines.push(l), { ms: 10_000, now: () => t });
    t = 60_000;
    expect(g.tick()).toBe(false); // not closing: nothing to do however long it runs
    flag = 1;
    g.tick();
    t += 9_000;
    expect(g.tick()).toBe(false);
    t += 1_000;
    expect(g.tick()).toBe(true);
    expect(kills).toBe(1);
    expect(lines[0]).toMatch(/closing had not finished 10 s after it began — the process is ended now/);
    t += 10_000;
    expect(g.tick()).toBe(false);
    expect(kills).toBe(1);
  });

  it('the guard runs on its own (it is copied into the watchdog thread as text)', () => {
    const f = new Function(`return (${makeExitGuard.toString()})`)();
    let t = 0;
    let killed = false;
    const g = f(() => 1, () => (killed = true), () => {}, { ms: 5, now: () => t });
    g.tick();
    t = 10;
    g.tick();
    expect(killed).toBe(true);
  });

  it('a real watchdog thread ends a process whose closing hangs', async () => {
    const { spawnSync } = await import('node:child_process');
    const dir = mkdtempSync(join(tmpdir(), 'novus-exit-'));
    const script = `
      import { startStartup } from ${JSON.stringify(new URL('./startup.mjs', import.meta.url).href)};
      const b = startStartup(${JSON.stringify(dir)}, ${JSON.stringify(join(dir, 'novus.log'))}, () => {});
      setTimeout(() => { b.closing(); const end = Date.now() + 30000; while (Date.now() < end) {} }, 300);
    `;
    const { readFileSync, writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'hang.mjs'), script);
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [join(dir, 'hang.mjs')], { env: { ...process.env, NOVUS_EXIT_GUARD_MS: '1500' }, timeout: 25_000 });
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(r.signal).toBe('SIGKILL');
    expect(readFileSync(join(dir, 'novus.log'), 'utf8')).toMatch(/closing had not finished/);
  }, 30_000);
});

describe('short of memory', () => {
  it('under 400 MB or a tenth of the memory free is short', () => {
    expect(lowMemory(288e6, 3.9e9)).toBe(true);
    expect(lowMemory(390e6, 3.9e9)).toBe(true);
    expect(lowMemory(1.2e9, 3.9e9)).toBe(false);
    expect(lowMemory(1.2e9, 16e9)).toBe(true);
    expect(lowMemory(4e9, 16e9)).toBe(false);
  });
});
