// Where the time until a page can be used goes, and how much of its scripts has run by then.
//   npx tsx page-scripts/where.ts <dist[+named]> [line 0-2] [pages] [runs]
import { resolve } from 'node:path';
import type { Browser } from '@playwright/test';
import { LINES, startFront, type Front, type Line, type Trial } from './front';
import { firstPage, launch, openPage, paths } from './visit';

const [given, lineIndex = '1', pages = 'all', runs = '3'] = process.argv.slice(2);
const [dist, ...trials] = given!.split('+') as [string, ...Trial[]];
const line = LINES[Number(lineIndex)]!;

type Event = { name: string; ph: string; ts: number; dur?: number; pid: number; tid: number; args: { data?: { url?: string; documentLoaderURL?: string }; name?: string } };
const KINDS: [RegExp, string][] = [
  [/^(v8\.compile|V8\.Compile|v8\.parse|V8\.Parse)/i, 'compile'], [/^(v8\.evaluateModule|EvaluateScript|v8\.run)/, 'run the modules'],
  [/GC/, 'clean up memory'], [/^(Layout|UpdateLayoutTree|ParseHTML|Paint|PrePaint|Layerize|Commit|ParseAuthorStyleSheet|RecalcStyle|UpdateLayer|IntersectionObserver)/, 'style and layout'],
];

/** The time of the main thread until `usable`, by what it did. The innermost event that is known decides. */
function split(events: Event[], usable: number, lastScript: number, react: (url: string) => boolean): Record<string, number> {
  // The frames inside the page start a navigation of their own, without an address. The first one with an address is the page.
  const start = events.find((event) => event.name === 'navigationStart' && /^https/.test(event.args.data?.documentLoaderURL ?? ''));
  if (!start) throw new Error('the trace does not say when the page began');
  const main = events.find((event) => event.name === 'thread_name' && event.args.name === 'CrRendererMain' && event.pid === start.pid) ?? start;
  const own = events.filter((event) => event.pid === start.pid && event.tid === main.tid && event.ph === 'X' && event.dur).sort((a, b) => a.ts - b.ts || b.dur! - a.dur!);
  const begin = start.ts, end = begin + usable * 1000, loaded = begin + lastScript * 1000;
  const spent: Record<string, number> = {};
  const open: { until: number; kind: string }[] = [];
  let at = begin;
  const pass = (to: number, kind: string) => {
    const until = Math.min(to, end);
    if (until <= at) return;
    if (kind !== 'nothing') spent[kind] = (spent[kind] ?? 0) + (until - at) / 1000;
    else {
      // Nothing to do while scripts are still on their way is the line, later it is the answers of the API.
      const before = Math.max(0, Math.min(until, loaded) - at);
      spent['wait for scripts'] = (spent['wait for scripts'] ?? 0) + before / 1000;
      spent['wait later'] = (spent['wait later'] ?? 0) + (until - at - before) / 1000;
    }
    at = until;
  };
  const closeUntil = (ts: number) => { while (open.length > 0 && open.at(-1)!.until <= ts) { const last = open.pop()!; pass(last.until, last.kind); } };
  for (const event of own) {
    closeUntil(event.ts);
    pass(event.ts, open.at(-1)?.kind ?? 'nothing');
    const around = open.at(-1)?.kind;
    const known = KINDS.find(([name]) => name.test(event.name))?.[1];
    const kind = known ?? (event.name === 'FunctionCall' ? (react(event.args.data?.url ?? '') ? 'React' : 'other code') : event.name === 'RunMicrotasks' ? 'other code' : around ?? 'the browser itself');
    open.push({ until: event.ts + event.dur!, kind });
  }
  closeUntil(end);
  pass(end, open.at(-1)?.kind ?? 'nothing');
  return Object.fromEntries(Object.entries(spent).map(([kind, ms]) => [kind, Math.round(ms)]));
}

async function traced(browser: Browser, front: Front, on: Line, name: string): Promise<Record<string, number>> {
  const opened = await openPage(browser, front, name !== 'sign-in', 4);
  await browser.startTracing(opened.page, { categories: ['devtools.timeline', 'blink.user_timing', 'loading', 'v8', 'disabled-by-default-v8.compile', '__metadata'] });
  const found = await firstPage(opened, front.origin(on), name);
  const { traceEvents } = JSON.parse((await browser.stopTracing()).toString()) as { traceEvents: Event[] };
  await opened.context.close();
  return { usable: Math.round(found.usable), 'last script': Math.round(found.lastScript), ...split(traceEvents, found.usable, found.lastScript, (url) => /\/_astro\/(client|react)\./.test(url)) };
}

/** The visit that took the middle time, whole, so that its parts add up. */
const middle = (visits: Record<string, number>[]): Record<string, number> => [...visits].sort((a, b) => a.usable! - b.usable!)[Math.floor(visits.length / 2)]!;

/** How much of the text of the scripts has run: the innermost range that the browser counted decides. */
async function share(browser: Browser, front: Front, name: string): Promise<{ url: string; all: number; ran: number }[]> {
  const opened = await openPage(browser, front, name !== 'sign-in', 1);
  await opened.page.coverage.startJSCoverage({ resetOnNavigation: false });
  await firstPage(opened, front.origin(LINES[0]!), name);
  const scripts = await opened.page.coverage.stopJSCoverage();
  await opened.context.close();
  return scripts.filter(({ url }) => url.includes('/_astro/')).map(({ url, source, functions }) => {
    const ran = new Uint8Array(source?.length ?? 0);
    const ranges = functions.flatMap((one) => one.ranges).sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
    for (const range of ranges) ran.fill(range.count > 0 ? 1 : 0, range.startOffset, range.endOffset);
    return { url: url.split('/').at(-1)!, all: ran.length, ran: ran.reduce((sum, one) => sum + one, 0) };
  });
}

const front = await startFront(resolve(dist), 14390, trials);
const browser = await launch(front);
const times: Record<string, unknown> = {}, shares: Record<string, unknown> = {};
try {
  for (const name of pages === 'all' ? Object.keys(paths) : pages.split(',')) {
    const visits: Record<string, number>[] = [];
    for (let run = 0; run < Number(runs); run++) visits.push(await traced(browser, front, line, name));
    times[name] = middle(visits);
    const scripts = await share(browser, front, name);
    const sum = (list: typeof scripts, key: 'all' | 'ran') => list.reduce((total, one) => total + one[key], 0);
    const own = scripts.filter(({ url }) => !/^(i18n|words)\./.test(url)), quarter = own.filter(({ all, ran }) => ran < all / 4);
    shares[name] = {
      scripts: scripts.length, kB: Math.round(sum(scripts, 'all') / 1000), 'ran %': Math.round((100 * sum(scripts, 'ran')) / sum(scripts, 'all')),
      'kB without the texts': Math.round(sum(own, 'all') / 1000), 'ran % of them': Math.round((100 * sum(own, 'ran')) / sum(own, 'all')),
      'less than a quarter ran': quarter.length, 'kB that did not run': Math.round((sum(own, 'all') - sum(own, 'ran')) / 1000),
      largest: own.map((one) => ({ ...one, idle: one.all - one.ran })).sort((a, b) => b.idle - a.idle).slice(0, 3).map(({ url, all, ran }) => `${url.split('.')[0]} ${Math.round((100 * ran) / all)}% of ${Math.round(all / 1000)}`).join(', '),
    };
  }
} finally { await browser.close(); front.stop(); }
console.log(`${given}, ${line.name}, CPU 4 times slower, ms:`);
console.table(times);
console.table(shares);
process.exit(0);
