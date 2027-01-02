// Reads the built browser scripts of the web application as a graph: who imports whom.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

// The builder writes every import of another script as a plain string that starts with './'.
const STATIC = /\b(?:from|import)\s*["'`]\.\/([^"'`]+\.js)["'`]/g;
const DYNAMIC = /\bimport\(\s*["'`]\.\/([^"'`]+\.js)["'`]/g;

/** @returns {Map<string, { raw: number, gzip: number, imports: string[], lazy: string[] }>} */
export function readGraph(distDir) {
  const dir = join(distDir, 'client/_astro');
  const names = new Set(readdirSync(dir).filter((name) => name.endsWith('.js')));
  return new Map([...names].map((name) => {
    const code = readFileSync(join(dir, name));
    const text = code.toString('utf8');
    const found = (pattern) => [...new Set([...text.matchAll(pattern)].map((match) => match[1]))].filter((other) => names.has(other) && other !== name);
    let gzip;
    return [name, { raw: code.length, get gzip() { return (gzip ??= gzipSync(code, { level: 6 }).length); }, imports: found(STATIC), lazy: found(DYNAMIC) }];
  }));
}

/** What a page names itself: its islands, the renderer and its own module scripts. */
export function entriesOf(html) {
  const names = [...html.matchAll(/(?:component-url|renderer-url|before-hydration-url|src)="\/_astro\/([^"]+\.js)"/g)].map((match) => match[1]);
  return [...new Set(names)];
}

/** What a page names ahead of time with `<link rel="modulepreload">`. */
export const preloadsOf = (html) => [...new Set([...html.matchAll(/<link rel="modulepreload" href="\/_astro\/([^"]+\.js)"/g)].map((match) => match[1]))];

/** Every script that the entries bring along with plain imports, and after how many others each one is known. */
export function closure(graph, entries) {
  const depth = new Map(entries.map((name) => [name, 1]));
  for (const [name, at] of depth) for (const next of graph.get(name)?.imports ?? []) if (!depth.has(next)) depth.set(next, at + 1);
  return depth;
}

export function summary(graph, names) {
  const files = [...names].map((name) => graph.get(name));
  const sum = (key) => files.reduce((total, file) => total + file[key], 0);
  const under = (kb) => files.filter((file) => file.raw < kb * 1000).length;
  return { scripts: files.length, rawKB: Math.round(sum('raw') / 1000), gzipKB: Math.round(sum('gzip') / 1000), under1: under(1), under2: under(2), under5: under(5), under10: under(10) };
}
