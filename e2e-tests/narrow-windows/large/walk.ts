// Opens pages with the large answers: how many rows, choices of 40 and more, width, errors, and a picture of each.
//   npx tsx narrow-windows/large/walk.ts <a|b|c|d, a part such as a.0, or paths with commas> [all|one] [1280,360]
import { chromium } from 'playwright';
import { BASE, BROWSER, settled, stage } from './stage';
import { writeFileSync, mkdirSync } from 'node:fs';
const [, , set, scope = 'all', widths = '1280,360'] = process.argv;
const { SETS } = await import('./paths'); const [nm, part] = set!.startsWith('/') ? [set!] : set!.split('.'); const full: string[] = SETS[nm!] ?? set!.split(','); const paths = part ? full.slice(+part * 11, (+part + 1) * 11) : full;
const out = `${import.meta.dirname}/../../test-results/large`; mkdirSync(out, { recursive: true });
const b = await chromium.launch(BROWSER); const res: any[] = [];
const say = (r: any) => { if (r.failed) console.log('FAILED', r.p, r.w, r.failed); else { console.log(`${r.p} ${r.w}${r.ok ? '' : ' NOT SETTLED'}${r.at !== r.p.split(/[#?]/)[0] ? ' ->' + r.at : ''} dom=${r.dom} rows=${r.rows} li=${r.lis} wide=${r.wide} h=${r.mainH}${r.errors.length ? ' ERR ' + r.errors.join('|') : ''}`); if (r.selects.length) console.log('   SEL', r.selects.join(' ; ')); if (r.w !== 360) { console.log('   CNT', r.counts.join(' ¦ ')); if (r.unanswered.length) console.log('   UNANS', r.unanswered.join(' ')); } } };
const jobs = widths.split(',').flatMap((w) => paths.map((p) => ({ w: +w, p })));
await Promise.all(Array.from({ length: +(process.env.W ?? 4) }, async () => { for (let j; (j = jobs.shift());) {
  const { w, p } = j; const ctx = await b.newContext({ viewport: { width: w, height: w < 500 ? 740 : 800 }, baseURL: BASE, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC' }); const page = await ctx.newPage(); page.setDefaultTimeout(15000);
  try { const s = await stage(page, { allOrgs: scope === 'all' }); const t = Date.now(); await page.goto(p, { waitUntil: 'commit' }); const ok = await settled(page, s);
    const f = await page.evaluate(() => { const vis = (e: Element) => e.checkVisibility({ visibilityProperty: true });
      const main = document.querySelector('main') ?? document.body;
      return { dom: document.querySelectorAll('*').length, rows: [...main.querySelectorAll('table')].map((t) => t.querySelectorAll('tbody tr').length), lis: Math.max(0, ...[...main.querySelectorAll('ul,ol,[role=list],[role=listbox]')].map((u) => u.children.length)),
        selects: [...document.querySelectorAll('select')].filter((x) => x.options.length >= 40).map((x) => `${x.getAttribute('aria-label') || (x.labels?.[0]?.textContent ?? '') || x.getAttribute('data-testid') || x.id}:${x.options.length}${vis(x) ? '' : ' hidden'}`),
        wide: document.documentElement.scrollWidth - innerWidth, height: document.documentElement.scrollHeight, mainH: main.scrollHeight,
        counts: [...main.querySelectorAll('*')].filter((e) => e.children.length === 0 && vis(e) && /\d/.test(e.textContent ?? '') && /\b(of|total|shown|showing|selected|first|devices|more|results)\b/i.test(e.textContent!) && e.textContent!.length < 120).map((e) => e.textContent!.trim()).filter((v, i, a) => a.indexOf(v) === i).slice(0, 14) }; });
    const name = `${scope}-${w}-${p.replace(/[^a-z0-9#]+/gi, '_').slice(0, 70)}.png`; await page.screenshot({ path: `${out}/${name}` });
    say(res[res.push({ p, w, ok, ms: Date.now() - t, at: new URL(page.url()).pathname, ...f, errors: s.errors, unanswered: [...s.unanswered], asked: w === 1280 ? s.asked.filter((a) => !/config|notifications|refresh|partners|users\/me|nav|registry|version|ws-ticket/.test(a)) : undefined }) - 1]);
  } catch (e) { say(res[res.push({ p, w, failed: String(e).slice(0, 200) }) - 1]); } await ctx.close(); } }));
await b.close(); writeFileSync(`${out}/walk-${set!.replace(/\W+/g, '_').slice(0, 40)}-${scope}.json`, JSON.stringify(res, null, 1));
