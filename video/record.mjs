// Records the live app with Playwright, one scene per narration line, each held at
// least as long as its voice clip. node record.mjs -> raw/*.webm + marks.json
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire('/Users/swapnajitpatra/Documents/Experiment/shadowplay/');
const { chromium } = require('playwright');
const W = 1440, H = 900;
const dur = JSON.parse(fs.readFileSync('vo/durations.json', 'utf8'));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: W, height: H }, recordVideo: { dir: 'raw', size: { width: W, height: H } } });

await ctx.addInitScript(() => {
  addEventListener('DOMContentLoaded', () => {
    const c = document.createElement('div');
    c.innerHTML = '<svg width="26" height="26" viewBox="0 0 24 24"><path d="M4 2l15 11-6.5 1.2L16 21l-3 1.4-3.6-6.8L4 20z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    Object.assign(c.style, { position: 'fixed', left: '0', top: '0', zIndex: 2147483647, pointerEvents: 'none', transform: 'translate(-200px,-200px)' });
    document.documentElement.appendChild(c);
    addEventListener('mousemove', (e) => { c.style.transform = `translate(${e.clientX - 4}px,${e.clientY - 2}px)`; }, true);
    addEventListener('mousedown', (e) => {
      const r = document.createElement('div');
      Object.assign(r.style, { position: 'fixed', left: e.clientX - 18 + 'px', top: e.clientY - 18 + 'px', width: '36px', height: '36px', borderRadius: '50%', border: '3px solid #12B48B', zIndex: 2147483646, pointerEvents: 'none', transition: 'transform .45s ease-out, opacity .45s ease-out' });
      document.documentElement.appendChild(r);
      requestAnimationFrame(() => { r.style.transform = 'scale(1.8)'; r.style.opacity = '0'; });
      setTimeout(() => r.remove(), 600);
    }, true);
  });
});
const page = await ctx.newPage();
const t0 = Date.now(); const marks = [];
const now = () => (Date.now() - t0) / 1000;
const sleep = (ms) => page.waitForTimeout(ms);
async function glide(target, ms = 1600, offset = 76) {
  await page.evaluate(async ([target, ms, offset]) => {
    document.documentElement.style.scrollBehavior = 'auto';
    const el = typeof target === 'string' ? document.querySelector(target) : null;
    const to = el ? el.getBoundingClientRect().top + scrollY - offset : target;
    const from = scrollY, start = performance.now();
    await new Promise((done) => { const step = (n) => { const k = Math.min(1, (n - start) / ms); const e = k < .5 ? 2*k*k : 1 - Math.pow(-2*k + 2, 2) / 2; scrollTo(0, from + (to - from) * e); k < 1 ? requestAnimationFrame(step) : done(); }; requestAnimationFrame(step); });
  }, [target, ms, offset]);
}
async function point(loc, click = true) {
  await loc.scrollIntoViewIfNeeded();
  const b = await loc.boundingBox();
  await page.mouse.move(b.x + Math.min(b.width / 2, 60), b.y + b.height / 2, { steps: 14 });
  await sleep(250); if (click) await loc.click();
}
// A scene starts its voice line at its mark and lasts at least that long (+ a breath).
async function scene(i, fn) {
  const start = now(); marks.push(start); console.log('scene', i, start.toFixed(1));
  await fn();
  const left = start + dur[i] + 0.7 - now();
  if (left > 0) await sleep(left * 1000);
}
const ready = (before) => page.waitForFunction((before) => location.href !== before && !document.querySelector('#result').hidden && document.querySelector('#note .fact'), before, { timeout: 90000 });

await page.goto('https://purser.alibi-line.workers.dev/', { waitUntil: 'networkidle' });
await page.mouse.move(1000, 640); await sleep(1200);
const lead = now();

await scene(0, async () => { await sleep(4000); await page.mouse.move(700, 560, { steps: 25 }); });
await scene(1, async () => {
  const before = page.url();
  await point(page.locator('#samples button').first());
  await ready(before); await sleep(1500);
});
await scene(2, async () => { await page.mouse.move(820, 220, { steps: 20 }); await sleep(1200); await page.mouse.move(1160, 220, { steps: 30 }); });
await scene(3, async () => {
  await glide('.note-card', 1200);
  const facts = page.locator('#note .fact');
  for (let k = 0; k < 4; k++) { const f = facts.nth(k); const b = await f.boundingBox(); if (b) { await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 14 }); await sleep(1400); } }
});
await scene(4, async () => {
  const facts = page.locator('#note .fact');
  const n = await facts.count(); let pick = 0;
  for (let k = 0; k < n; k++) if (/month/.test(await facts.nth(k).innerText())) { pick = k; break; }
  await point(facts.nth(pick)); await sleep(3200);
  await point(page.locator('#drawer-body [data-e]').last()); await sleep(2600);
  await page.mouse.wheel(0, 500); await sleep(1500);
});
await scene(5, async () => {
  await page.keyboard.press('Escape'); await sleep(400);
  await glide('#legs-card', 1600);
  const card = page.locator('#legs .leg, #legs > *').first();
  const b = await card.boundingBox();
  if (b) { await page.mouse.move(b.x + 300, b.y + 120, { steps: 20 }); await sleep(5500); await page.mouse.move(b.x + 200, b.y + 330, { steps: 20 }); await sleep(3500); await page.mouse.move(b.x + 700, b.y + 330, { steps: 20 }); }
});
await scene(6, async () => {
  await point(page.locator('[data-propose]').first(), false); await sleep(3500);
  await point(page.locator('#legs a', { hasText: 'Open as Blink' }).first(), false);
});
await scene(7, async () => {
  await glide('#checks', 1500, 140);
  const c = page.locator('#checks li').nth(2); const b = await c.boundingBox();
  if (b) await page.mouse.move(b.x + 200, b.y + 40, { steps: 18 });
});
// The second run happens before its line, so the voice starts on the result.
await glide(0, 1500); await sleep(300);
{ const before = page.url();
  await point(page.locator('#samples button').nth(1));
  await ready(before); await sleep(900); }
await scene(8, async () => {
  await glide('.note-card', 900);
  await page.mouse.move(500, 300, { steps: 15 }); await sleep(3500);
  await glide('#legs-card', 1200);
});
await scene(9, async () => {
  await glide('#watch-btn', 1500, 420);
  await point(page.locator('#watch-btn'), false); await sleep(5000);
  await glide(0, 2200);
});
await sleep(1500);
fs.writeFileSync('marks.json', JSON.stringify({ lead, marks, end: now() }, null, 1));
const v = page.video(); await ctx.close(); await browser.close();
console.log('video', await v.path());
