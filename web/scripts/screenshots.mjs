// Takes screenshots of every screen (1440x900 and 390x844, dark and light) and
// exercises the main flows against the mock backend. Fails on console errors.
//
//   npm run build && npm run screenshots
//
// Starts its own mock API (port 8787) and `vite preview` (port 4173).
// Set CHROMIUM=/path/to/binary to override the cached headless Chromium.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'screenshots');
const BASE = 'http://localhost:4173';
const API = 'http://localhost:8787';
const only = process.argv[2]; // optional filter, e.g. "mobile-dark"

function findChromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const cache = join(homedir(), '.cache', 'ms-playwright');
  const walk = (dir, depth) => {
    if (depth > 3 || !existsSync(dir)) return null;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isFile() && ['chrome-headless-shell', 'headless_shell', 'chrome'].includes(name)) return p;
      if (st.isDirectory()) { const r = walk(p, depth + 1); if (r) return r; }
    }
    return null;
  };
  const found = walk(cache, 0);
  if (!found) throw new Error(`No Chromium found under ${cache}. Set CHROMIUM=/path/to/chrome.`);
  return found;
}

const procs = [];
function start(cmd, args, env = {}) {
  const p = spawn(cmd, args, { cwd: root, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stderr.on('data', (d) => process.stderr.write(`[${args[0]}] ${d}`));
  procs.push(p);
  return p;
}
async function waitFor(url, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(url); if (r.ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}
const cleanup = () => procs.forEach((p) => { try { p.kill(); } catch { /* gone */ } });
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(1));

const problems = [];
let mock;
async function restartMock() {
  if (mock) { mock.kill(); await new Promise((r) => setTimeout(r, 300)); }
  mock = start('node', ['mock/server.mjs']);
  await waitFor(`${API}/api/status`);
}

async function main() {
  if (!existsSync(join(root, 'dist', 'index.html'))) throw new Error('Run `npm run build` first.');
  if (!only) rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  await restartMock();
  start('node', ['node_modules/vite/bin/vite.js', 'preview', '--port', '4173', '--strictPort']); // direct child, so it is killed with us
  await waitFor(BASE);

  const browser = await chromium.launch({ executablePath: findChromium() });
  const viewports = { desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844 } };

  for (const [vpName, viewport] of Object.entries(viewports)) {
    for (const theme of ['dark', 'light']) {
      const tag = `${vpName}-${theme}`;
      if (only && only !== tag) continue;
      await restartMock(); // every run starts from the same data
      const context = await browser.newContext({ viewport, deviceScaleFactor: 1, colorScheme: theme, isMobile: vpName === 'mobile', hasTouch: vpName === 'mobile', locale: 'en-GB' });
      await context.addInitScript((t) => { try { localStorage.setItem('ultiarr.theme', t); } catch { /* ignore */ } }, theme);
      const page = await context.newPage();
      page.on('console', (m) => {
        if (m.type() !== 'error') return;
        const text = m.text();
        if (page.__expectErrors && /Failed to load resource/.test(text)) return;
        problems.push(`[${tag}] console: ${text}`);
      });
      page.on('pageerror', (e) => problems.push(`[${tag}] page error: ${e.message}`));

      const shot = async (name) => {
        await page.waitForTimeout(250);
        await page.screenshot({ path: join(outDir, `${tag}-${name}.png`) });
        // Nothing may be wider than the screen.
        const overflow = await page.evaluate(() => {
          const w = document.documentElement.clientWidth;
          const main = document.getElementById('main');
          const bad = [];
          if (document.documentElement.scrollWidth > w + 1) bad.push(`document ${document.documentElement.scrollWidth}px`);
          if (main && main.scrollWidth > main.clientWidth + 1) bad.push(`main ${main.scrollWidth}px > ${main.clientWidth}px`);
          return bad;
        });
        if (overflow.length) problems.push(`[${tag}] ${name}: horizontal overflow (${overflow.join(', ')})`);
        console.log(`  ${tag}-${name}.png`);
      };
      const go = async (path, waitSel) => {
        await page.goto(BASE + path, { waitUntil: 'domcontentloaded' });
        if (waitSel) await page.waitForSelector(waitSel, { timeout: 10000 });
        await page.waitForLoadState('networkidle').catch(() => {});
      };
      const scrollMain = (sel) => page.evaluate((s) => document.querySelector(s)?.scrollIntoView({ block: 'start' }), sel);
      const toast = (text) => page.waitForSelector(`.toast:has-text("${text}")`, { timeout: 15000 });

      console.log(tag);

      // ---- first run: setup checklist and chat without a model
      await fetch(`${API}/api/status?setup=1`);
      await go('/', '.setup');
      await shot('01-home-first-run');
      await fetch(`${API}/api/status?setup=0`);

      // ---- chat
      await go('/', '.chat-empty');
      await shot('02-chat-empty');
      await page.click('.status-btn >> visible=true');
      await page.waitForSelector('.status-pop');
      await shot('03-status-open');
      await page.keyboard.press('Escape');

      await page.fill('#chat-input', "What's downloading?");
      await page.keyboard.press('Enter');
      await page.waitForSelector('.thinking');
      await page.waitForSelector('.md table', { timeout: 20000 });
      await shot('04-chat-table-reply');

      // Multi-line paste, Shift+Enter, and a reply with live job cards.
      await page.fill('#chat-input', 'Download these movies:\nInterstellar\nInside Out 2');
      await page.keyboard.down('Shift');
      await page.keyboard.press('Enter');
      await page.keyboard.up('Shift');
      await page.keyboard.type('Dune');
      const lines = (await page.inputValue('#chat-input')).split('\n').length;
      if (lines !== 4) problems.push(`[${tag}] composer: expected 4 lines after Shift+Enter, got ${lines}`);
      await shot('05-chat-multiline-composer');
      await page.keyboard.press('Enter');
      await page.waitForSelector('.thinking span:not(.thinking-dots):not(:text-is("Thinking"))', { timeout: 10000 });
      await shot('06-chat-pending-step');
      await page.waitForSelector('.msg-jobs .job', { timeout: 20000 });
      await page.evaluate(() => { const el = document.querySelector('.chat-scroll'); if (el) el.scrollTop = el.scrollHeight; });
      await shot('07-chat-reply-with-jobs');

      // A failed reply shows an error with retry.
      page.__expectErrors = true;
      await page.fill('#chat-input', 'error test');
      await page.keyboard.press('Enter');
      await page.waitForSelector('.banner-err', { timeout: 10000 });
      await page.evaluate(() => { const el = document.querySelector('.chat-scroll'); if (el) el.scrollTop = el.scrollHeight; });
      await shot('08-chat-error');
      page.__expectErrors = false;

      // ---- library
      await go('/library', '.media-card');
      await shot('10-library');
      await page.fill('#lib-q', 'zzzz');
      await page.waitForSelector('.state');
      await shot('11-library-no-match');
      await page.fill('#lib-q', '');

      // Add dialog: search, pick, options, submit.
      await page.click('button:has-text("Add")');
      await page.waitForSelector('.dialog');
      await shot('12-add-empty');
      await page.fill('#add-q', 'arc');
      await page.waitForSelector('.result');
      await shot('13-add-results');
      await page.click('.result');
      await page.waitForSelector('.add-options');
      await page.click('.radio-card:has-text("Only some seasons")');
      await page.fill('#add-seasons', '1-2');
      await page.selectOption('.dialog .lang-picker select', 'ar');
      await shot('14-add-options');
      await page.click('.dialog-foot .btn-primary');
      await toast('Arcane');
      await page.waitForSelector('.dialog', { state: 'detached' });
      await page.waitForSelector('.media-card:has-text("Arcane")');
      await shot('15-library-after-add');

      // Loading, error and empty states.
      page.__expectErrors = true;
      await page.route('**/api/library', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The library database is busy. Try again in a moment.' }) }));
      await go('/library', '.state-error');
      await shot('16-library-error');
      await page.unroute('**/api/library');
      page.__expectErrors = false;
      await page.click('.state-error button');
      await page.waitForSelector('.media-card');
      await page.route('**/api/library', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"items":[]}' }));
      await go('/library', '.state');
      await shot('17-library-empty');
      await page.unroute('**/api/library');
      await page.route('**/api/library', () => {}); // never answers: skeletons
      await page.goto(`${BASE}/library`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.skeleton');
      await shot('18-library-loading');
      await page.unroute('**/api/library');

      // ---- media detail
      await go('/library/1', '.season');
      await shot('20-detail-show');
      await scrollMain('.season');
      await shot('21-detail-show-episodes');
      await go('/library/3', '.season');
      await scrollMain('.section');
      await shot('22-detail-anime-progress');
      await go('/library/2', '.movie-file');
      await shot('23-detail-movie');
      await go('/library/9', '.season');
      await page.click('.detail-actions .btn-primary'); // Get missing
      await toast('Looking for Andor');
      await page.click('button:has-text("Remove")');
      await page.waitForSelector('.dialog');
      await shot('24-detail-remove-confirm');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.dialog', { state: 'detached' });
      page.__expectErrors = true;
      await go('/library/99999', '.state-error');
      await shot('25-detail-not-found');
      page.__expectErrors = false;

      // ---- activity
      await go('/activity', '.job');
      await shot('30-activity');
      await page.click('.option >> nth=1');
      await shot('31-activity-option-selected');
      await page.click('button:has-text("Use this")');
      await toast('Got it');
      await scrollMain('#h-dl');
      await shot('32-activity-downloads');
      await page.click('.dl button[aria-label^="Pause"] >> nth=0');
      await page.waitForSelector('.dl .chip:has-text("Paused")');
      await scrollMain('#h-feed');
      await shot('33-activity-history');

      // ---- calendar
      await go('/calendar', '.cal-day');
      await shot('40-calendar');

      // ---- settings
      await go('/settings', '.settings-section');
      await shot('50-settings');
      for (const [i, id] of ['indexers', 'library', 'downloads', 'quality', 'subtitles', 'media-servers'].entries()) {
        await scrollMain(`#${id}`);
        await shot(`5${i + 1}-settings-${id}`);
      }
      // Test with unsaved values, good and bad.
      await scrollMain('#torrent-client');
      const torrent = page.locator('#torrent-client');
      await torrent.locator('input[type=text]').first().fill('http://bad-host:8080');
      await torrent.locator('button:has-text("Test connection")').click();
      await torrent.locator('.test-err').waitFor({ timeout: 10000 });
      await shot('57-settings-test-failed-dirty');
      await torrent.locator('input[type=text]').first().fill('http://qbittorrent:8080');
      await torrent.locator('button:has-text("Test connection")').click();
      await torrent.locator('.test-ok').waitFor({ timeout: 10000 });
      // Change something, save it, and confirm it stuck.
      await scrollMain('#downloads');
      const stalled = page.locator('#downloads .field:has-text("Replace a stuck download") input');
      await stalled.fill('45');
      await page.waitForSelector('.save-bar-on');
      await shot('58-settings-unsaved');
      // Leaving with unsaved edits must ask first.
      await page.click(vpName === 'mobile' ? '.tab-link:has-text("Library")' : '.side-link:has-text("Library")');
      await page.waitForSelector('.dialog:has-text("Leave without saving")');
      await shot('59-settings-leave-guard');
      await page.click('.dialog button:has-text("Stay here")');
      await page.click('.save-bar .btn-primary');
      await toast('Settings saved');
      const saved = await (await fetch(`${API}/api/settings`)).json();
      if (saved.values.stalledMinutes !== 45) problems.push(`[${tag}] settings: stalledMinutes was not saved (got ${saved.values.stalledMinutes})`);
      // AI model: switch provider, models reload, test.
      await scrollMain('#ai-model');
      const ai = page.locator('#ai-model');
      await ai.locator('select').first().selectOption('ollama');
      await ai.locator('.help:has-text("available")').waitFor({ timeout: 10000 });
      await ai.locator('button:has-text("Test the model")').click();
      await ai.locator('.test-ok').waitFor({ timeout: 10000 });
      await shot('60-settings-ai-local-tested');
      // Indexers: add two sites, one of which fails.
      await scrollMain('#indexers .idx-add');
      await page.click('.idx-option:has-text("EZTV")');
      await page.click('.idx-option:has-text("RuTracker")');
      await page.click('button:has-text("Add 2 sites")');
      await page.waitForSelector('.idx-prog-testing');
      await scrollMain('#indexers .idx-list');
      await shot('61-settings-indexers-adding');
      await page.waitForSelector('.idx-prog-failed', { timeout: 15000 });
      await shot('62-settings-indexers-results');
      // Discard the provider change so nothing is left unsaved.
      await page.click('.save-bar button:has-text("Discard")');
      await page.click('.dialog button:has-text("Discard changes")');
      await page.waitForSelector('.save-bar-on', { state: 'detached' }).catch(() => {});

      // ---- 404
      await go('/nope', '.state');
      await shot('70-not-found');

      await context.close();
    }
  }

  // ---- narrowest supported width
  if (!only) {
    await restartMock();
    const context = await browser.newContext({ viewport: { width: 360, height: 740 }, colorScheme: 'dark', isMobile: true, hasTouch: true });
    const page = await context.newPage();
    page.on('console', (m) => m.type() === 'error' && problems.push(`[360] console: ${m.text()}`));
    for (const [name, path, sel] of [['chat', '/', '.chat-empty'], ['library', '/library', '.media-card'], ['detail', '/library/1', '.season'], ['activity', '/activity', '.job'], ['calendar', '/calendar', '.cal-day'], ['settings', '/settings', '.settings-section']]) {
      await page.goto(BASE + path);
      await page.waitForSelector(sel);
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(outDir, `narrow-360-${name}.png`) });
      const over = await page.evaluate(() => { const m = document.getElementById('main'); return document.documentElement.scrollWidth > innerWidth + 1 || (m && m.scrollWidth > m.clientWidth + 1); });
      if (over) problems.push(`[360] ${name}: horizontal overflow`);
      console.log(`  narrow-360-${name}.png`);
    }
    await context.close();
  }

  await browser.close();
}

main()
  .then(() => {
    cleanup();
    if (problems.length) {
      console.error(`\n${problems.length} problem(s):\n${problems.map((p) => `  - ${p}`).join('\n')}`);
      process.exit(1);
    }
    console.log('\nAll screens captured, all flows passed, no console errors.');
    process.exit(0);
  })
  .catch((e) => {
    cleanup();
    console.error(e);
    if (problems.length) console.error(problems.join('\n'));
    process.exit(1);
  });
