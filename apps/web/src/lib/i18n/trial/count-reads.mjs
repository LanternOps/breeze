// Which catalogues does each page of e2e-tests/narrow-windows/pages.ts really read?
//   cd e2e-tests && npx tsx ../apps/web/src/lib/i18n/trial/count-reads.mjs <dist> <result.json> [path,path]
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { catalogues } from '../namedTexts.mjs';
import { serve } from './serve.mjs';
import { PAGES } from '../../../../../../e2e-tests/narrow-windows/pages.ts';
import { setStage } from '../../../../../../e2e-tests/narrow-windows/stage.ts';

const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const [dist, result, only = ''] = process.argv.slice(2);
const all = catalogues();
const hasText = (ns, key) => typeof key.split('.').reduce((at, part) => at?.[part], all[ns]) === 'string';
const PORT = 14500;
const stop = await serve(dist, PORT, { count: true });
const browser = await chromium.launch({ executablePath: process.env.E2E_CHROMIUM_PATH });
const rows = {};
const todo = PAGES.filter(({ path }) => only === '' || only.split(',').includes(path));
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let target = todo.shift(); target; target = todo.shift()) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: `https://127.0.0.1:${PORT}`, locale: 'en-US', timezoneId: 'UTC', viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    const stage = await setStage(page, { signedIn: !target.signedOut });
    const scripts = [];
    page.on('response', (answer) => { if (answer.request().resourceType() === 'script') scripts.push(answer); });
    await page.goto(target.path);
    await page.waitForFunction((words) => {
      const text = `${document.body.innerText} ${[...document.querySelectorAll('input,textarea')].map((f) => f.value).join(' ')}`.toLowerCase();
      return !document.querySelector('astro-island[ssr]') && words.every((word) => text.includes(word.toLowerCase()));
    }, target.shows, { timeout: 20_000 }).catch(() => { console.error(`${target.path}: its words did not come`); });
    await page.waitForTimeout(400);
    const [reads, asked] = await page.evaluate(() => [window.__textReads ?? {}, Object.keys(window.__textMisses ?? {})]);
    // i18next asks for many names that no catalogue has (a plural, the other catalogues of a list). What counts is a text that is there.
    const missed = asked.filter((id) => { const [, ns, key] = id.split('|'); return hasText(ns, key) && !(`en|${ns}|${key}` in reads); });
    const sent = await Promise.all(scripts.map(async (answer) => Number(await answer.headerValue('content-length'))));
    rows[target.path] = { reads, missed, errors: stage.errors, scripts: scripts.length, sent: sent.reduce((n, a) => n + a, 0) };
    await context.close();
  }
}));
await browser.close();
stop();
writeFileSync(result, JSON.stringify(rows));
console.log(`${Object.keys(rows).length} pages, ${Object.values(rows).filter((row) => row.errors.length > 0).length} with an error`);
for (const [path, { missed, errors }] of Object.entries(rows)) if (missed.length + errors.length > 0) console.log(path, missed.join(' '), errors.join(' ').slice(0, 300));
