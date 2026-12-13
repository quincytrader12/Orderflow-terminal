// HFT desk e2e: the real app with a recorded tape seeded in its folder (a leader that moves
// 600 ms before our market). The desk starts, its breeder finds strategies on the tape and puts
// them through the gauntlet, the HFT tab in the edge finder shows them with their numbers, and one
// deploys on paper from the screen. No real order is possible: the desk is never armed here.
//   npm run build && npm run build:main && xvfb-run -a node e2e/hft.mjs
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright-core';
import { seedDesktopLedger, unlock, terminalWindow } from './unlock.mjs';
import { TapeWriter, BOOK, LEAD, TRADE } from '../electron/hft/tape.mjs';

const require = createRequire(import.meta.url);
const OUT = process.env.E2E_OUT ?? 'e2e/screenshots/';
mkdirSync(OUT, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'novus-hft-'));
await seedDesktopLedger(userData);

let failed = 0;
const expect = (ok, what) => {
  console.log(`  ${ok ? '✓' : '✗'} ${what}`);
  if (!ok) failed++;
};
const step = (s) => console.log(`• ${s}`);

// four hours of ETH tape ending a minute ago: Binance leads, Hyperliquid follows 600 ms later
{
  const dir = join(userData, 'hft');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'desk.json'), JSON.stringify({ v: 1, cfg: { coins: ['ETH'], pace: 'full' } }));
  const hours = 4;
  const T0 = Date.now() - hours * 3_600_000 - 60_000;
  const w = new TapeWriter({ dir: join(dir, 'tape'), now: () => Date.now() });
  let seed = 7;
  const r = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const g = () => Math.sqrt(-2 * Math.log(Math.max(1e-12, r()))) * Math.cos(2 * Math.PI * r());
  const n = hours * 36_000;
  const L = [];
  let x = 2000;
  for (let i = 0; i < n; i++) {
    x *= Math.exp((0.4 * g()) / 1e4 + (r() < 100 / 40_000 ? ((r() < 0.5 ? -1 : 1) * 14) / 1e4 : 0));
    L.push(x);
  }
  let last = NaN;
  for (let i = 0; i < n; i++) {
    const t = T0 + i * 100;
    const mid = L[Math.max(0, i - 6)];
    const h = (mid * 0.25) / 1e4;
    w.push('ETH', LEAD, t, L[i] - h, L[i] + h, 5, 5, 0, 0);
    if (i % 2 === 0) w.push('ETH', BOOK, t + 1, mid - h, mid + h, 3 + r() * 4, 3 + r() * 4, 20, 20);
    if (mid !== last && r() < 0.6) w.push('ETH', TRADE, t + 2, mid, 0.5, mid > last ? 1 : -1, 0, 0);
    last = mid;
  }
  await w.close();
}

const app = await electron.launch({
  executablePath: require('electron'),
  args: ['.', '--no-sandbox'],
  env: { ...process.env, NOVUS_USER_DATA: userData, NOVUS_NO_FARM: '1', NOVUS_HFT_DELAY_MS: '2000' },
});
const errors = [];
try {
  const page = await terminalWindow(app);
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setViewportSize({ width: 1600, height: 950 }).catch(() => undefined);
  await unlock(page);
  await page.waitForSelector('.pro-cmd-input', { timeout: 60_000 });
  step('the HFT desk inside the edge finder');
  await page.click('.pro-cmd-input');
  await page.keyboard.type('FARM');
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-farm] [data-view]', { timeout: 15_000 });
  await page.click('[data-farm] [data-view] button:has-text("HFT desk")');
  await page.waitForSelector('[data-hft]', { timeout: 30_000 });
  expect(true, 'the ⚡ HFT desk tab opens');
  expect((await page.locator('[data-hft-machine]').count()) === 1, 'the machine: every coin read tick by tick');
  expect(/Never armed|Arm live/i.test(await page.locator('.hft-bar').innerText()), 'the desk starts disarmed (paper only)');
  // the desk runs without the edge finder: a switch for it right on the desk (HFT first on a small computer)
  const ef = (await page.locator('[data-edge-switch]').innerText().catch(() => '')).toLowerCase();
  expect(/edge finder (running|starting|stopped)/.test(ef) && /(stop|start)/.test(ef), `the edge finder can be stopped from the HFT desk (${ef.replace(/\s+/g, ' ')})`);
  // who gets the computer: HFT only by default (the edge finder's Start waits); HFT first lets it run
  await page.waitForFunction(() => document.querySelector('[data-hft-priority]')?.value === 'hftOnly', null, { timeout: 20_000 });
  await page.waitForFunction(() => document.querySelector('[data-edge-start]')?.disabled === true, null, { timeout: 10_000 });
  expect(true, 'the desk has the computer by default (HFT only): the edge finder waits');
  await page.selectOption('[data-hft-priority]', 'hft');
  await page.waitForFunction(() => document.querySelector('[data-edge-start]')?.disabled === false, null, { timeout: 10_000 });
  expect((await page.evaluate(() => window.novus.hft.state())).cfg.priority === 'hft', 'HFT first is saved on the desk');
  await page.selectOption('[data-hft-priority]', 'hftOnly');
  await page.waitForFunction(() => document.querySelector('[data-edge-start]')?.disabled === true, null, { timeout: 10_000 });
  console.log('  ok  priority: HFT only by default, HFT first lets the edge finder run');
  // the breeder works through the tape
  await page.waitForFunction(() => document.querySelectorAll('[data-hft-cands] tbody tr').length > 0, null, { timeout: 90_000 });
  const rows = await page.locator('[data-hft-cands] tbody tr').count();
  expect(rows > 0, `the breeder found ${rows} strategies on the tape`);
  // the edge planted in the test tape (the leader moves first) is among what it finds — with 15 families,
  // another (a reversal, a trend) may rank above it on this synthetic tape
  await page.waitForFunction(() => [...document.querySelectorAll('[data-hft-cands] tbody tr .hft-fam')].some((r) => /^Lead/.test(r.textContent)), null, { timeout: 120_000 }).catch(() => undefined);
  const leadRow = page.locator('[data-hft-cands] tbody tr', { has: page.locator('.hft-fam', { hasText: /^Lead/ }) }).first();
  const lead = (await leadRow.count()) ? await leadRow.innerText() : '';
  expect(/\bLead/.test(lead), `it finds the leader’s lead planted in the tape (${lead.replace(/\s+/g, ' ').slice(0, 120)})`);
  await page.screenshot({ path: `${OUT}hft-desk.png` });
  await leadRow.click();
  await page.waitForSelector('[data-hft-detail]', { timeout: 5000 });
  const detail = await page.locator('[data-hft-detail]').innerText();
  expect(/Win rate/i.test(detail) && /Sharpe/i.test(detail) && /drawdown/i.test(detail), 'its numbers like any other strategy: win rate, Sharpe, drawdown');
  expect(/Cont|Budish|Stoikov|Avellaneda|Kyle|Bacry|Gould|Makarov|Hasbrouck|Nagel|Bouchaud|Chordia|Brogaard|Cao|Cartea|Guéant|Easley|Brock|Huang/.test(detail), 'with the papers it is built on');
  await page.screenshot({ path: `${OUT}hft-detail.png` });
  // good strategies go on paper by themselves: nobody has to be there to deploy them
  await page.waitForSelector('[data-hft-dep]', { timeout: 60_000 });
  const dep = await page.locator('[data-hft-dep]').first().innerText();
  expect(/found by the desk/.test(dep) && /paper/i.test(dep), `the best one went on paper by itself (${dep.split('\n')[0].slice(0, 80)})`);
  expect(/Strategies that pass the gauntlet .* go on paper by themselves/.test(await page.locator('[data-hft-auto]').innerText()), 'the desk says what it puts on paper and when one is ready for live');
  // its charts: the price with its trades, and its record next to it
  await page.waitForSelector('[data-hft-dep] [data-hft-charts]', { timeout: 10_000 });
  const rec = await page.locator('[data-hft-dep] [data-hft-record]').first().innerText();
  expect(['profit factor', 'trades', 'win rate', 'won', 'lost'].every((w) => rec.toLowerCase().includes(w)), 'next to the price chart: profit factor, trades, win rate, wins and losses');
  expect(/Before it is ready for live/.test(dep), 'what it still needs before it is ready for live');
  await page.locator('[data-hft-dep]').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}hft-deployed.png` });
  // chart windows side by side, four across like a multi-chart screen (fewer only in a narrow panel)
  const cols = await page.locator('.hft-deployed').evaluate((el) => ({ n: getComputedStyle(el).gridTemplateColumns.split(' ').length, w: el.clientWidth }));
  expect(cols.n === (cols.w >= 4 * 250 + 30 ? 4 : Math.max(1, Math.floor((cols.w + 10) / 260))), `the strategies sit in horizontal rows of four chart windows (${cols.n} across in ${cols.w} px)`);
  // each a chart window: candles on a grid, an equity pane, a data panel
  const win = await page.locator('[data-hft-dep]').first().evaluate((el) => ({ title: !!el.querySelector('.hft-win-title'), status: !!el.querySelector('.hft-win-status'), side: !!el.querySelector('[data-hft-record]') }));
  expect(win.title && win.status && win.side, 'each strategy is a chart window: title bar, chart, data panel, status bar');
  // its colours are the theme's: a new theme accent repaints the window at once (and is put back)
  const repaint = await page.evaluate(() => {
    const root = document.documentElement;
    const was = root.style.getPropertyValue('--accent');
    const coin = document.querySelector('[data-hft-dep] .hft-win-coin');
    root.style.setProperty('--accent', 'rgb(1, 2, 3)');
    const now = getComputedStyle(coin).color;
    root.style.setProperty('--accent', was);
    return now;
  });
  expect(repaint === 'rgb(1, 2, 3)', `the windows follow the terminal's theme colours (${repaint})`);
  // the whole book in one strip, and the top 12 on paper at one click
  const book = (await page.locator('[data-hft-book]').innerText()).toLowerCase();
  expect(['strategies', 'trades', 'win rate', 'net', 'ready for live'].every((w) => book.includes(w)), 'one strip for the whole book: strategies, trades, win rate, net, ready for live');
  const before = (await page.evaluate(() => window.novus.hft.state())).deployed.length;
  await page.locator('[data-hft-top]').click();
  await page.waitForFunction((n) => window.novus.hft.state().then((s) => s.deployed.length >= n), Math.min(12, before + 1), { timeout: 10_000 }).catch(() => undefined);
  const after = await page.evaluate(() => window.novus.hft.state());
  const order = ['bred', 'trained', 'holdout', 'pace', 'steady', 'costs', 'random', 'nudge', 'proof'];
  const found = after.breeder.cands.filter((c) => order.indexOf(c.stage) >= order.indexOf(after.cfg.autoStage)).length;
  expect(after.deployed.length >= Math.min(12, found) && after.deployed.every((d) => d.mode === 'paper') && after.armed === false, `“Load top 12 on paper”: ${after.deployed.length} on paper (of ${found} proven), none live`);
  await page.waitForTimeout(3500);
  await page.locator('.hft-deployed').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}hft-deployed-grid.png` });
  const st = await page.evaluate(() => window.novus.hft.state());
  expect(st.armed === false && st.deployed.length >= 1 && st.deployed.every((d) => d.mode === 'paper' && d.auto), `on paper, not armed: no real order can go out (${st.deployed.length} on paper)`);
  // several at once: pick the top runners; setting them live asks first — cancelled, nothing changes
  await page.locator('[data-hft-pick-top="3"]').click();
  const picked = Number((await page.locator('[data-hft-picked]').innerText()).match(/\d+/)?.[0] ?? 0);
  let asked = '';
  page.once('dialog', (d) => {
    asked = d.message();
    void d.dismiss();
  });
  await page.locator('[data-hft-pick-live]').click();
  await page.waitForTimeout(300);
  const after2 = await page.evaluate(() => window.novus.hft.state());
  expect(picked >= 1 && /Set \d+ strateg/.test(asked) && after2.deployed.every((d) => d.mode === 'paper') && !after2.armed, `select the top runners and set them live together — you confirm first (${picked} picked; cancelled: none live)`);
  // the risk gate: the stacking limit, what HFT holds (orders on their way count), the delay measured to the exchange
  const gate = await page.locator('[data-hft-gate]').innerText();
  expect(/Stacking/.test(gate) && /HFT holds/.test(gate) && /Delay to Hyperliquid/.test(gate) && /assume/.test(gate), 'the risk gate shows the stacking limit, what HFT holds and the delay the tests assume');
  expect(st.latency && Number.isFinite(st.latency.used) && st.exposure && st.trialRules?.judge > 0 && st.gate.cfg.sameDir >= 0 && st.gate.cfg.perMin >= 300, `the desk reports its delay (${st.latency?.used} ms assumed), exposure and trial rules`);
  const ch = await page.evaluate((id) => window.novus.hft.chart(id, 15), st.deployed[0].id);
  expect(Array.isArray(ch.prices) && Array.isArray(ch.trades) && ch.life.trades === 0, 'the chart data comes from the desk (no live feed here: no prices yet)');
  step('back to the candle strategies');
  await page.click('[data-farm] [data-view] button:has-text("Candle strategies")');
  await page.waitForSelector('[data-stage]', { timeout: 10_000 });
  expect(true, 'the candle edge finder is still there');
  expect(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(' | ')}` : ''}`);
} catch (e) {
  console.log('  ✗', e?.message ?? e);
  failed++;
} finally {
  await app.close().catch(() => undefined);
  rmSync(userData, { recursive: true, force: true });
}
if (failed) {
  console.log(`HFT e2e: ${failed} failed.`);
  process.exit(1);
}
console.log('HFT e2e passed.');
