// Screenshots of the real app (not the mock):  node scripts/live.mjs http://localhost:8787 outDir
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const [base = 'http://localhost:8787', out = 'screenshots-live'] = process.argv.slice(2);
function findChromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const walk = (dir, depth) => {
    if (depth > 3 || !existsSync(dir)) return null;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isFile() && ['chrome-headless-shell', 'headless_shell', 'chrome'].includes(name)) return p;
      if (st.isDirectory()) { const r = walk(p, depth + 1); if (r) return r; }
    }
    return null;
  };
  return walk(join(homedir(), '.cache', 'ms-playwright'), 0);
}
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath: findChromium() });
const errors = [];
for (const [name, viewport] of [['desktop', { width: 1440, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
  const ctx = await browser.newContext({ viewport, colorScheme: 'dark' });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${name}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  for (const path of ['/', '/library', '/library/1', '/library/2', '/activity', '/calendar', '/settings']) {
    await page.goto(base + path, { waitUntil: 'networkidle' }).catch(() => {});
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(out, `${name}${path.replace(/\//g, '-') || '-home'}.png`) });
  }
  await ctx.close();
}
await browser.close();
console.log(errors.length ? errors.join('\n') : 'no console errors');
