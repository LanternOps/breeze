// How many scripts each page loads before somebody does anything, read from the built files and not from a browser.
//   node page-scripts/count.mjs [dist folder]
//   node page-scripts/count.mjs --check [dist folder]    the numbers in limits.json may only go down
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ADDRESSES } from './addresses.mjs';
import { closure, entriesOf, preloadsOf, readGraph, summary } from './graph.mjs';
import { overLimits } from './limits.mjs';
import { startWeb } from './server.mjs';

const check = process.argv[2] === '--check';
const dist = resolve(process.argv[check ? 3 : 2] ?? new URL('../../apps/web/dist', import.meta.url).pathname);
const graph = readGraph(dist);
const web = await startWeb(dist, 14391);
const pages = {};
try {
  for (const [name, path] of Object.entries(ADDRESSES)) {
    const html = await (await fetch(web.origin + path)).text();
    const depth = closure(graph, entriesOf(html));
    pages[name] = { depth, preloads: preloadsOf(html), islands: (html.match(/<astro-island/g) ?? []).length };
  }
} finally { web.stop(); }

if (check) {
  const found = Object.fromEntries(Object.entries(pages).map(([name, { depth, preloads }]) => {
    const { scripts, gzipKB } = summary(graph, depth.keys());
    return [name, { scripts, gzipKB, unnamed: [...depth.keys()].filter((script) => !preloads.includes(script)).length }];
  }));
  const faults = overLimits(found, JSON.parse(readFileSync(new URL('limits.json', import.meta.url), 'utf8')));
  console.table(found);
  for (const fault of faults) console.error(fault);
  process.exit(faults.length > 0 ? 1 : 0);
}

console.table(Object.fromEntries(Object.entries(pages).map(([name, { depth, preloads, islands }]) => [name, {
  islands, ...summary(graph, depth.keys()), chain: Math.max(...depth.values()), named: preloads.length,
}])));
const sets = Object.values(pages).map(({ depth }) => new Set(depth.keys()));
const shared = (list) => [...list[0]].filter((name) => list.every((set) => set.has(name)));
console.log('on every page:', summary(graph, shared(sets)));
console.log('on every page with a frame:', summary(graph, shared(sets.slice(1))));
console.log('new scripts of the second page (row: the page before):');
console.table(Object.fromEntries(Object.entries(pages).map(([from, { depth }]) => [from, Object.fromEntries(Object.entries(pages).map(([to, other]) => {
  const fresh = summary(graph, [...other.depth.keys()].filter((script) => !depth.has(script)));
  return [to, `${fresh.scripts} / ${fresh.gzipKB} kB`];
}))])));
console.log('all files:', summary(graph, graph.keys()));
