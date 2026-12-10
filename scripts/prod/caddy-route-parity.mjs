#!/usr/bin/env node
// Detects drift between the repo's docker/Caddyfile.prod and a Caddyfile that a
// deployment actually runs (#11647). Hosted regions run a separately maintained
// copy of the file, so a route added in the repo (e.g. @webBillingAutopay in
// #7822) never reaches them unless someone carries it over by hand.
//
//   drift  node scripts/prod/caddy-route-parity.mjs drift --running <file|-> [--repo <file>] [--allow @a,@b]
//          Every named matcher in the repo file must exist in the running file
//          (extra hosted-only matchers are fine), every client request header
//          the repo file strips (`request_header -Name`) must be stripped there
//          too (at the site level of every forwarding site block, outside any
//          handler other than a sole matcherless `route`, for headers every
//          repo site block strips there), and every /billing/<page> web carve-out must route to web:4321
//          ahead of the /billing sidecar.
//   smoke  node scripts/prod/caddy-route-parity.mjs smoke --url https://<host> [--repo <file>]
//          Unauthenticated GET of /billing and of each carve-out page; a page
//          whose response is byte-identical to /billing is being served by
//          the billing sidecar instead of the web app.
//
// Exit 0 = parity, 1 = drift or smoke failure, 2 = usage error.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_REPO_CADDYFILE = path.join(REPO_ROOT, 'docker/Caddyfile.prod');

function stripComments(text) {
  return text.replace(/#[^\n]*/g, '');
}

/** Names (with the leading @) of every named matcher defined in the file. */
export function matcherNames(text) {
  return new Set([...stripComments(text).matchAll(/^[ \t]*(@[\w-]+)[ \t]/gm)].map(m => m[1]));
}

/** Body of the `{ ... }` block whose opening brace is at `open`. */
function blockBody(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}' && (depth -= 1) === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

/** Matcher name -> its `path` arguments, for one-line and block-form matchers. */
function pathMatchers(clean) {
  const out = new Map();
  for (const m of clean.matchAll(/^[ \t]*(@[\w-]+)[ \t]+path[ \t]+([^\n]+)/gm)) {
    out.set(m[1], m[2].trim().split(/\s+/));
  }
  for (const m of clean.matchAll(/^[ \t]*(@[\w-]+)[ \t]*\{/gm)) {
    const paths = [...blockBody(clean, m.index + m[0].length - 1).matchAll(/^[ \t]*path[ \t]+([^\n]+)/gm)]
      .flatMap(p => p[1].trim().split(/\s+/));
    if (paths.length > 0) out.set(m[1], paths);
  }
  return out;
}

function routes(text) {
  const clean = stripComments(text);
  const matchers = pathMatchers(clean);
  return [...clean.matchAll(/^[ \t]*handle[ \t]+(@[\w-]+)[ \t]*\{/gm)].map(m => ({
    name: m[1],
    index: m.index,
    paths: matchers.get(m[1]) ?? [],
    body: blockBody(clean, m.index + m[0].length - 1),
  }));
}

/** True when `paths` covers `prefix` and everything below it (`/x /x/*` or `/x*`). */
function coversTree(paths, prefix) {
  return paths.includes(`${prefix}*`) || (paths.includes(prefix) && paths.includes(`${prefix}/*`));
}

/**
 * The /billing/<page> paths routed to the web app ahead of the billing sidecar
 * route (`path /billing /billing/*`), or null when the file has no sidecar route
 * (then every /billing path already reaches the web catch-all).
 */
export function webBillingCarveouts(text) {
  const handles = routes(text);
  const sidecar = handles.find(h => coversTree(h.paths, '/billing'));
  if (!sidecar) return null;
  return handles
    .filter(h => h.index < sidecar.index && /^\s*reverse_proxy\s+web:4321\s*(\{|$)/m.test(h.body))
    .flatMap(h => [...new Set(h.paths
      .map(p => p.match(/^(\/billing\/[^/*]+)\*?$/)?.[1])
      .filter(p => p && coversTree(h.paths, p)))]
      .map(p => ({ name: h.name, path: p })))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Request headers the file removes from client requests (`request_header -Name`),
 * keyed by lower-case name with the spelling first seen.
 */
export function strippedRequestHeaders(text) {
  const out = new Map();
  for (const m of stripComments(text).matchAll(/^[ \t]*request_header[ \t]+-([\w-]+)[ \t]*$/gm)) {
    const key = m[1].toLowerCase();
    if (!out.has(key)) out.set(key, m[1]);
  }
  return out;
}

/**
 * Top-level site blocks that forward requests (contain a `reverse_proxy`):
 * address line and body. The global options block and snippets are skipped.
 */
export function proxySiteBlocks(text) {
  const clean = stripComments(text);
  const out = [];
  let depth = 0;
  let lineStart = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === '\n') lineStart = i + 1;
    else if (ch === '{') {
      if (depth === 0) {
        const address = clean.slice(lineStart, i).trim();
        const body = blockBody(clean, i);
        if (address && !address.startsWith('(') && /^\s*reverse_proxy\b/m.test(body)) out.push({ address, body });
        i += body.length + 1;
        continue;
      }
      depth += 1;
    } else if (ch === '}') depth = Math.max(0, depth - 1);
  }
  return out;
}

/**
 * The directives written directly in a block body, with every nested block
 * (`handle`, `route`, matcher blocks, ...) left out. A directive inside a
 * handler applies only to the requests that handler takes, not to the site.
 */
export function siteLevelText(body) {
  let out = '';
  let depth = 0;
  for (const ch of body) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  return out;
}

/**
 * Top-level nested blocks of a block body: the opener text before `{` and the
 * block's own body.
 */
function nestedBlocks(body) {
  const out = [];
  let depth = 0;
  let lineStart = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '\n') lineStart = i + 1;
    else if (ch === '{') {
      if (depth === 0) {
        const inner = blockBody(body, i);
        out.push({ opener: body.slice(lineStart, i).trim(), body: inner });
        i += inner.length + 1;
        continue;
      }
      depth += 1;
    } else if (ch === '}') depth = Math.max(0, depth - 1);
  }
  return out;
}

/**
 * Request headers a site strips from every request it forwards: the strips
 * written at its site level, plus, when the site's only forwarding path is
 * one matcherless `route` block (whose directives run in written order for
 * every request), the strips that block writes before its first
 * `reverse_proxy`. A strip in a matched or exclusive handler covers only part
 * of the site and does not count.
 */
export function siteWideStrips(body) {
  const strips = strippedRequestHeaders(siteLevelText(body));
  if (/^\s*reverse_proxy\b/m.test(siteLevelText(body))) return strips;
  const forwarding = nestedBlocks(body).filter(block => /^\s*reverse_proxy\b/m.test(block.body));
  if (forwarding.length !== 1 || forwarding[0].opener !== 'route') return strips;
  // Every forwarding path of the route must be a top-level `reverse_proxy` of
  // it: one inside a nested handler may run before the strip.
  if (nestedBlocks(forwarding[0].body).some(block => /^\s*reverse_proxy\b/m.test(block.body))) return strips;
  const routeText = siteLevelText(forwarding[0].body);
  const firstProxy = routeText.search(/^[ \t]*reverse_proxy\b/m);
  if (firstProxy < 0) return strips;
  for (const [key, name] of strippedRequestHeaders(routeText.slice(0, firstProxy))) {
    if (!strips.has(key)) strips.set(key, name);
  }
  return strips;
}

/** Human-readable drift problems; empty array = parity. */
export function checkDrift(repoText, runningText, { allow = [] } = {}) {
  const problems = [];
  const running = matcherNames(runningText);
  for (const name of [...matcherNames(repoText)].sort()) {
    if (!running.has(name) && !allow.includes(name)) {
      problems.push(`missing matcher ${name}: defined in the repo Caddyfile, absent from the running one`);
    }
  }
  const runningHandles = new Set(routes(runningText).map(h => h.name));
  for (const name of [...new Set(routes(repoText).map(h => h.name))].sort()) {
    if (running.has(name) && !runningHandles.has(name) && !allow.includes(name)) {
      problems.push(`missing handle ${name}: the running Caddyfile defines the matcher but never routes it`);
    }
  }
  const runningStrips = strippedRequestHeaders(runningText);
  for (const [key, name] of [...strippedRequestHeaders(repoText)].sort()) {
    if (!runningStrips.has(key) && !allow.includes(name)) {
      problems.push(`missing header strip ${name}: the repo Caddyfile removes this client-supplied request header, the running one never does`);
    }
  }
  // Per site: a header every forwarding site of the repo file strips must be
  // stripped by every forwarding site of the running file, so a copy that
  // strips it in one site block but not another is drift. Only strips that
  // cover the whole site count (`siteWideStrips`): one moved into a single
  // handler no longer covers the site's other routes.
  const repoSites = proxySiteBlocks(repoText).map(site => siteWideStrips(site.body));
  const everySiteStrips = repoSites.length === 0 ? [] : [...repoSites[0]]
    .filter(([key]) => repoSites.every(strips => strips.has(key)));
  for (const site of proxySiteBlocks(runningText)) {
    const strips = siteWideStrips(site.body);
    for (const [key, name] of everySiteStrips.sort()) {
      if (runningStrips.has(key) && !strips.has(key) && !allow.includes(name)) {
        problems.push(`missing header strip ${name} in site ${site.address}: every site block of the repo Caddyfile removes it, this one does not`);
      }
    }
  }
  const repoCarveouts = webBillingCarveouts(repoText);
  const runningCarveouts = webBillingCarveouts(runningText);
  if (repoCarveouts !== null && runningCarveouts === null) {
    problems.push('cannot locate the /billing sidecar route (`path /billing /billing/*`) in the running Caddyfile; billing carve-outs were not checked');
  } else if (runningCarveouts !== null) {
    const routed = new Set(runningCarveouts.map(c => c.path));
    for (const { name, path: p } of repoCarveouts ?? []) {
      if (!routed.has(p)) {
        problems.push(`${p} is not routed to web:4321 ahead of the /billing sidecar route in the running Caddyfile (repo: ${name})`);
      }
    }
  }
  return problems;
}

/**
 * baseline / pages: { status, location, body } or { error }. A page whose
 * response is identical to the /billing (sidecar) response is mis-routed.
 */
export function classifyBillingResponses(baseline, pages) {
  return pages.map(page => {
    if (baseline.error) return { path: page.path, ok: false, reason: `baseline /billing request failed: ${baseline.error}` };
    if (page.error) return { path: page.path, ok: false, reason: `request failed: ${page.error}` };
    if (page.status === 404 || page.status >= 500) {
      return { path: page.path, ok: false, reason: `HTTP ${page.status}: neither page served nor auth redirect` };
    }
    const same = page.status === baseline.status
      && page.location === baseline.location
      && page.body === baseline.body;
    return same
      ? { path: page.path, ok: false, reason: 'response is byte-identical to /billing: served by the billing sidecar, not the web app' }
      : { path: page.path, ok: true, reason: `HTTP ${page.status}${page.location ? ` -> ${page.location}` : ''}` };
  });
}

async function fetchRaw(url) {
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    return { status: res.status, location: res.headers.get('location'), body: await res.text() };
  } catch (err) {
    return { error: err instanceof Error ? (err.cause?.code ?? err.message) : String(err) };
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command };
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i];
    const value = rest[i + 1];
    if (!key?.startsWith('--') || value === undefined) throw new Error(`bad argument near ${key ?? '(end)'}`);
    opts[key.slice(2)] = value;
  }
  return opts;
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`caddy-route-parity: ${err.message}`);
    return 2;
  }
  const repoText = readFileSync(opts.repo ?? DEFAULT_REPO_CADDYFILE, 'utf8');

  if (opts.command === 'drift' && opts.running) {
    const runningText = readFileSync(opts.running === '-' ? 0 : opts.running, 'utf8');
    const allow = (opts.allow ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const problems = checkDrift(repoText, runningText, { allow });
    for (const p of problems) console.log(`DRIFT  ${p}`);
    if (problems.length === 0) console.log(`OK     running Caddyfile carries all ${matcherNames(repoText).size} repo matchers and billing carve-outs`);
    return problems.length === 0 ? 0 : 1;
  }

  if (opts.command === 'smoke' && opts.url) {
    const base = opts.url.replace(/\/+$/, '');
    const carveouts = webBillingCarveouts(repoText) ?? [];
    if (carveouts.length === 0) {
      console.error('caddy-route-parity: the repo Caddyfile has no /billing web carve-outs to check');
      return 2;
    }
    const baseline = await fetchRaw(`${base}/billing`);
    const pages = [];
    for (const { path: p } of carveouts) pages.push({ path: p, ...(await fetchRaw(`${base}${p}`)) });
    const results = classifyBillingResponses(baseline, pages);
    for (const r of results) console.log(`${r.ok ? 'OK   ' : 'FAIL '}  ${r.path}  ${r.reason}`);
    return results.every(r => r.ok) ? 0 : 1;
  }

  console.error('usage: caddy-route-parity.mjs drift --running <file|-> [--repo <file>] [--allow @a,@b]\n'
    + '       caddy-route-parity.mjs smoke --url https://<host> [--repo <file>]');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
