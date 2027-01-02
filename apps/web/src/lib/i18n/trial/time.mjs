// Time until a page can be used: CPU 4 times slower, an empty cache, several runs, the middle one.
//   cd e2e-tests && npx tsx ../apps/web/src/lib/i18n/trial/time.mjs <name=dist> <name=dist> … [--language de-DE] [--net] [--runs 5]
// The builds take turns, so that a busy moment of the machine does not hit one of them alone.
// `--net` adds a line of 10 Mbit/s with 40 ms; without it the network costs nothing.
import { createRequire } from 'node:module';
import { serve } from './serve.mjs';

const args = process.argv.slice(2);
const option = (name, otherwise) => { const at = args.indexOf(name); return at < 0 ? otherwise : args.splice(at, 2)[1]; };
const language = option('--language', 'en'), runs = Number(option('--runs', '5')), only = option('--pages', '/login,/settings,/tickets').split(',');
const slowLine = args.includes('--net');
process.env.NARROW_WINDOWS_LANGUAGE = language;
const { PAGES } = await import('../../../../../../e2e-tests/narrow-windows/pages.ts');
const { setStage } = await import('../../../../../../e2e-tests/narrow-windows/stage.ts');
const { chromium } = createRequire(`${process.cwd()}/`)('playwright');

const builds = args.filter((arg) => arg.includes('=')).map((arg, i) => ({ name: arg.split('=')[0], dist: arg.split('=')[1], port: 14600 + i * 10 }));
const stops = await Promise.all(builds.map(({ dist, port }) => serve(dist, port)));
const browser = await chromium.launch({ executablePath: process.env.E2E_CHROMIUM_PATH });
const middle = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function once(port, target) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: `https://127.0.0.1:${port}`, locale: 'en-US', timezoneId: 'UTC', viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  // Before the stage puts its own clock in the place of these.
  await page.addInitScript(({ words, language }) => {
    const now = performance.now.bind(performance), frame = requestAnimationFrame.bind(window);
    const marks = (window.__marks = {});
    const look = () => {
      if (document.readyState !== 'loading' && document.querySelector('astro-island')) {
        // Astro takes the mark away when it hands the part to React; the frame after that it is drawn.
        if (!marks.alive && !document.querySelector('astro-island[ssr]')) marks.alive = now();
        const text = () => `${document.body.innerText} ${[...document.querySelectorAll('input,textarea')].map((f) => f.value).join(' ')}`.toLowerCase();
        if (marks.alive && !marks.full && document.documentElement.lang === language && words.every((word) => text().includes(word.toLowerCase()))) marks.full = now();
      }
      if (!marks.full) frame(look);
    };
    frame(look);
  }, { words: target.shows, language });
  const stage = await setStage(page, { signedIn: !target.signedOut });
  const session = await context.newCDPSession(page);
  await session.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await session.send('Network.enable');
  if (slowLine) await session.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: 10e6 / 8, uploadThroughput: 5e6 / 8 });
  const scripts = [];
  page.on('response', (answer) => { if (answer.request().resourceType() === 'script') scripts.push(answer); });
  await page.goto(target.path);
  await page.waitForFunction(() => window.__marks.full, undefined, { timeout: 60_000 });
  const marks = await page.evaluate(() => window.__marks);
  await page.waitForTimeout(300);
  const sent = await Promise.all(scripts.map(async (answer) => Number(await answer.headerValue('content-length'))));
  await context.close();
  return { ...marks, requests: scripts.length, kB: sent.reduce((a, b) => a + b, 0) / 1000, errors: stage.errors };
}

for (const target of PAGES.filter(({ path }) => only.includes(path))) {
  const found = new Map(builds.map(({ name }) => [name, []]));
  for (const { port } of builds) await once(port, target); // The server and the disk are warm for the first counted run.
  for (let run = 0; run < runs; run += 1) for (const { name, port } of builds) found.get(name).push(await once(port, target));
  for (const [name, rows] of found) {
    const all = (key) => rows.map((row) => Math.round(row[key]));
    console.log(`${target.path} ${language}${slowLine ? ' 10 Mbit' : ''} ${name}: alive ${middle(all('alive'))} ms [${all('alive').join(' ')}], full ${middle(all('full'))} ms [${all('full').join(' ')}], ${rows[0].requests} scripts, ${Math.round(rows[0].kB)} kB, errors ${rows.flatMap((row) => row.errors).length}`);
  }
}
await browser.close();
for (const stop of stops) stop();
