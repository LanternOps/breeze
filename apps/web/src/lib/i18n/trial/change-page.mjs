// A page change without a reload: does the next page have its texts, and does React stay quiet?
//   cd e2e-tests && npx tsx ../apps/web/src/lib/i18n/trial/change-page.mjs <dist> [--language de-DE]
import { createRequire } from 'node:module';
import { catalogues } from '../namedTexts.mjs';
import { serve } from './serve.mjs';

const args = process.argv.slice(2);
const at = args.indexOf('--language');
const language = at < 0 ? 'en' : args.splice(at, 2)[1];
process.env.NARROW_WINDOWS_LANGUAGE = language;
const { setStage } = await import('../../../../../../e2e-tests/narrow-windows/stage.ts');
const { chromium } = createRequire(`${process.cwd()}/`)('playwright');
const PORT = 14800;
const stop = await serve(args[0], PORT, { count: true });
const browser = await chromium.launch({ executablePath: process.env.E2E_CHROMIUM_PATH });
const all = catalogues(language);
const hasText = (ns, key) => typeof key.split('.').reduce((part, name) => part?.[name], all[ns]) === 'string';

for (const [from, to] of [['/settings', '/tickets'], ['/tickets', '/settings'], ['/settings', '/devices'], ['/tickets', '/billing/quotes']]) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: `https://127.0.0.1:${PORT}`, locale: 'en-US', timezoneId: 'UTC', viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const stage = await setStage(page, { signedIn: true });
  const ready = () => page.waitForFunction((lang) => !document.querySelector('astro-island[ssr]') && document.documentElement.lang === lang, language);
  await page.goto(from);
  await ready();
  await page.waitForTimeout(1000);
  const before = [...stage.errors];
  await page.evaluate((path) => { window.__sameRuntime = true; const a = document.createElement('a'); a.href = path; document.querySelector('main').append(a); a.click(); }, to);
  await page.waitForURL(`**${to}`);
  await ready();
  await page.waitForTimeout(1500);
  const soft = await page.evaluate(() => window.__sameRuntime === true);
  const [reads, asked] = await page.evaluate(() => [window.__textReads, Object.keys(window.__textMisses)]);
  // Asked for, in the catalogues of this language, and not there at the end either.
  const missed = asked.filter((id) => { const [lang, ns, key] = id.split('|'); return lang === language && hasText(ns, key) && !(id in reads); });
  // In another language: read in the language and in English as well, so it was English for a moment.
  const english = language === 'en' ? [] : asked.filter((id) => { const [lang, ns, key] = id.split('|'); return lang === language && hasText(ns, key); });
  console.log(`${language} ${from} -> ${to}: ${soft ? 'without reload' : 'RELOADED'}, never there: ${missed.length} ${missed.slice(0, 5).join(' ')}, for a moment English: ${english.length}, errors on the first page ${before.length}, after the change ${stage.errors.length - before.length} ${stage.errors.at(-1)?.slice(0, 90) ?? ''}`);
  await context.close();
}
await browser.close();
stop();
