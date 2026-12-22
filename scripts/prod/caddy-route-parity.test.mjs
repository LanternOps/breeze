// node --test scripts/prod/caddy-route-parity.test.mjs
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  checkDrift,
  classifyBillingResponses,
  matcherNames,
  webBillingCarveouts,
} from './caddy-route-parity.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REPO_CADDYFILE = readFileSync(path.join(REPO_ROOT, 'docker/Caddyfile.prod'), 'utf8');

// The hosted copy as it stood before the #11647 hotfix: identical to the repo
// file except that the @webBillingAutopay block is gone.
const AUTOPAY_BLOCK = /\n[ \t]*@webBillingAutopay path[^\n]*\n[ \t]*handle @webBillingAutopay \{[^}]*\}\n/;
assert.match(REPO_CADDYFILE, AUTOPAY_BLOCK, 'fixture precondition: repo file carries @webBillingAutopay');
const PRE_HOTFIX_COPY = REPO_CADDYFILE.replace(AUTOPAY_BLOCK, '\n');

test('repo Caddyfile carve-outs include every /billing web page', () => {
  const pages = [...new Set(
    readdirSync(path.join(REPO_ROOT, 'apps/web/src/pages/billing'), { withFileTypes: true })
      .map(e => (e.isDirectory() ? e.name : e.name.replace(/\.astro$/, ''))),
  )].map(s => `/billing/${s}`).sort();
  assert.ok(pages.includes('/billing/autopay'), 'fixture precondition: autopay page exists');
  assert.deepEqual(webBillingCarveouts(REPO_CADDYFILE).map(c => c.path), pages);
});

test('matcher names ignore comments and include block-form matchers', () => {
  const names = matcherNames('# @commented path /x\n@a path /a\n@b {\n  path /b\n}\n  # @c path /c\n');
  assert.deepEqual([...names].sort(), ['@a', '@b']);
});

test('the repo file is in parity with itself', () => {
  assert.deepEqual(checkDrift(REPO_CADDYFILE, REPO_CADDYFILE), []);
});

test('a running copy missing @webBillingAutopay fails drift (the #11647 incident)', () => {
  const problems = checkDrift(REPO_CADDYFILE, PRE_HOTFIX_COPY);
  assert.ok(problems.some(p => p.includes('@webBillingAutopay')), problems.join('\n'));
  assert.ok(problems.some(p => p.includes('/billing/autopay')), problems.join('\n'));
});

test('extra hosted-only matchers in the running copy are allowed', () => {
  const extended = REPO_CADDYFILE.replace(
    /\n([ \t]*)@billing path /,
    '\n$1@hostedOnly path /hosted-only\n$1handle @hostedOnly {\n$1  respond 204\n$1}\n\n$1@billing path ',
  );
  assert.deepEqual(checkDrift(REPO_CADDYFILE, extended), []);
});

test('--allow suppresses a deliberately absent matcher but not the billing route check', () => {
  const problems = checkDrift(REPO_CADDYFILE, PRE_HOTFIX_COPY, { allow: ['@webBillingAutopay'] });
  assert.ok(!problems.some(p => p.startsWith('missing matcher')), problems.join('\n'));
  assert.ok(problems.some(p => p.includes('/billing/autopay')), problems.join('\n'));
});

test('a carve-out placed after the sidecar route fails drift', () => {
  const block = REPO_CADDYFILE.match(AUTOPAY_BLOCK)[0];
  const reordered = PRE_HOTFIX_COPY.replace(
    /(\n[ \t]*handle @billing \{[^}]*\}\n)/,
    `$1${block}`,
  );
  assert.notEqual(reordered, PRE_HOTFIX_COPY, 'fixture precondition: block re-inserted');
  const problems = checkDrift(REPO_CADDYFILE, reordered);
  assert.ok(!problems.some(p => p.startsWith('missing matcher')), problems.join('\n'));
  assert.ok(problems.some(p => p.includes('/billing/autopay')), problems.join('\n'));
});

const sidecar = { status: 200, location: null, body: '<title>Breeze Billing</title>' };

test('smoke: a web page response differing from /billing passes', () => {
  const results = classifyBillingResponses(sidecar, [
    { path: '/billing/invoices', status: 200, location: null, body: '<title>Invoices | Breeze RMM</title>' },
    { path: '/billing/quotes', status: 302, location: '/login?next=/billing/quotes', body: '' },
  ]);
  assert.deepEqual(results.map(r => r.ok), [true, true]);
});

test('smoke: a page byte-identical to /billing is reported as served by the sidecar', () => {
  const [result] = classifyBillingResponses(sidecar, [{ path: '/billing/autopay', ...sidecar }]);
  assert.equal(result.ok, false);
  assert.match(result.reason, /sidecar/);
});

test('smoke: a failed request is a failure, not a pass', () => {
  const [result] = classifyBillingResponses(sidecar, [{ path: '/billing/autopay', error: 'ECONNREFUSED' }]);
  assert.equal(result.ok, false);
  assert.match(result.reason, /ECONNREFUSED/);
});

// --- review round (#12183) ---

test('a block-form sidecar matcher is still found, so a misordered carve-out is caught', () => {
  const block = REPO_CADDYFILE.match(AUTOPAY_BLOCK)[0];
  const blockForm = PRE_HOTFIX_COPY
    .replace(/@billing path \/billing \/billing\/\*/, '@billing {\n    path /billing /billing/*\n  }')
    .replace(/(\n[ \t]*handle @billing \{[^}]*\}\n)/, `$1${block}`);
  const problems = checkDrift(REPO_CADDYFILE, blockForm);
  assert.ok(problems.some(p => p.includes('/billing/autopay')), problems.join('\n'));
});

test('a running file with no recognisable sidecar route is drift when the repo has one', () => {
  const noSidecar = REPO_CADDYFILE.replace(/@billing path \/billing \/billing\/\*/, '@billing path /billingx');
  const problems = checkDrift(REPO_CADDYFILE, noSidecar);
  assert.ok(problems.some(p => p.includes('sidecar route')), problems.join('\n'));
});

test('carve-outs written with a reverse_proxy block or a trailing-* path still count', () => {
  const variant = REPO_CADDYFILE
    .replace(/@webBillingAutopay path \/billing\/autopay \/billing\/autopay\/\*/, '@webBillingAutopay path /billing/autopay*')
    .replace(/(handle @webBillingQuotes \{[^}]*?)reverse_proxy web:4321\n/, '$1reverse_proxy web:4321 {\n      header_up X-Test 1\n    }\n');
  assert.notEqual(variant, REPO_CADDYFILE, 'fixture precondition: variant differs');
  assert.deepEqual(checkDrift(REPO_CADDYFILE, variant), []);
});

test('a matcher whose handle was dropped is drift', () => {
  const noHandle = REPO_CADDYFILE.replace(/handle @portal \{/, 'handle @portalRenamed {');
  assert.notEqual(noHandle, REPO_CADDYFILE, 'fixture precondition: handle renamed');
  const problems = checkDrift(REPO_CADDYFILE, noHandle);
  assert.ok(problems.some(p => p.includes('handle @portal')), problems.join('\n'));
});

test('smoke: a 404 or 5xx from a carve-out page is a failure even if it differs from /billing', () => {
  const results = classifyBillingResponses(sidecar, [
    { path: '/billing/autopay', status: 404, location: null, body: 'Not found: /billing/autopay' },
    { path: '/billing/quotes', status: 502, location: null, body: 'Bad gateway' },
  ]);
  assert.deepEqual(results.map(r => r.ok), [false, false]);
});

test('smoke: an unreachable /billing baseline fails every page', () => {
  const results = classifyBillingResponses({ error: 'timeout' }, [
    { path: '/billing/invoices', status: 200, location: null, body: 'x' },
  ]);
  assert.equal(results[0].ok, false);
});

const SSR_RELAY_STRIPS = [
  'X-Breeze-Ssr-Peer',
  'X-Breeze-Ssr-X-Forwarded-For',
  'X-Breeze-Ssr-X-Real-Ip',
  'X-Breeze-Ssr-Cf-Connecting-Ip',
];

/** Text of the top-level site block whose address line starts with `addressPrefix`. */
function siteBlock(text, addressPrefix) {
  const start = text.indexOf(`\n${addressPrefix}`);
  assert.ok(start !== -1, `fixture precondition: site block ${addressPrefix} exists`);
  const open = text.indexOf('{', text.indexOf('}', start + 1) + 1);
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}' && (depth -= 1) === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

test('the tunnel site block strips client-supplied portal relay headers too', () => {
  const block = siteBlock(REPO_CADDYFILE, '{$TUNNEL_SITE_ADDRESS');
  assert.match(block, /reverse_proxy api:3001/, 'fixture precondition: the tunnel site proxies to the API');
  for (const name of SSR_RELAY_STRIPS) {
    assert.match(block, new RegExp(`^\\s*request_header -${name}\\s*$`, 'm'), `tunnel site must strip ${name}`);
  }
});

test('a running copy that no longer strips a portal relay header fails drift', () => {
  const running = REPO_CADDYFILE.replace(/^[ \t]*request_header -X-Breeze-Ssr-Peer[ \t]*\n/gm, '');
  assert.notEqual(running, REPO_CADDYFILE, 'fixture precondition: the repo file strips X-Breeze-Ssr-Peer');
  const problems = checkDrift(REPO_CADDYFILE, running);
  assert.ok(problems.some(p => p.includes('X-Breeze-Ssr-Peer')), problems.join('\n'));
});


test('a running copy whose tunnel site block alone stops stripping a portal relay header fails drift', () => {
  const tunnel = siteBlock(REPO_CADDYFILE, '{$TUNNEL_SITE_ADDRESS');
  const tunnelWithoutPeerStrip = tunnel.replace(/^[ \t]*request_header -X-Breeze-Ssr-Peer[ \t]*\n/m, '');
  assert.notEqual(tunnelWithoutPeerStrip, tunnel, 'fixture precondition: the tunnel block strips X-Breeze-Ssr-Peer');
  const running = REPO_CADDYFILE.replace(tunnel, tunnelWithoutPeerStrip);
  const problems = checkDrift(REPO_CADDYFILE, running);
  assert.ok(
    problems.some(p => p.includes('X-Breeze-Ssr-Peer') && p.includes('{$TUNNEL_SITE_ADDRESS')),
    problems.join('\n') || 'no drift reported',
  );
});

test('per-site strip check: concrete site addresses and a redirect-only site in the running copy are fine', () => {
  const running = REPO_CADDYFILE
    .replace('{$CADDY_SITE_ADDRESS::80} {', 'app.example.test {')
    .replace('{$TUNNEL_SITE_ADDRESS:http://tunnel-disabled.invalid} {', 'tunnel.example.test {')
    + '\nwww.example.test {\n\tredir https://app.example.test{uri}\n}\n';
  assert.deepEqual(checkDrift(REPO_CADDYFILE, running), []);
});

test('a running copy that moves a site-level header strip into one handler fails drift', () => {
  const app = siteBlock(REPO_CADDYFILE, '{$CADDY_SITE_ADDRESS');
  const withoutSiteStrip = app.replace(/^  request_header -X-Breeze-Ssr-Peer[ \t]*\n/m, '');
  assert.notEqual(withoutSiteStrip, app, 'fixture precondition: the app block strips X-Breeze-Ssr-Peer at site level');
  const movedIntoPortal = withoutSiteStrip.replace(/^  handle @portal \{\n/m, '$&    request_header -X-Breeze-Ssr-Peer\n');
  assert.notEqual(movedIntoPortal, withoutSiteStrip, 'fixture precondition: the app block has a handle @portal');
  const running = REPO_CADDYFILE.replace(app, movedIntoPortal);
  const problems = checkDrift(REPO_CADDYFILE, running);
  assert.ok(
    problems.some(p => p.includes('X-Breeze-Ssr-Peer') && p.includes('{$CADDY_SITE_ADDRESS')),
    problems.join('\n') || 'no drift reported',
  );
});

test('a header strip nested in a handler does not count as a site-level strip in the repo file either', () => {
  const site = (address) => `${address} {\n\trequest_header -X-Site-Wide\n\t@one path /one\n\thandle @one {\n\t\trequest_header -X-Only-One\n\t\treverse_proxy api:3001\n\t}\n\treverse_proxy web:4321\n}\n`;
  const repo = site('a.example.test') + site('b.example.test');
  const running = site('a.example.test') + site('b.example.test').replace('\trequest_header -X-Only-One\n', '');
  // X-Only-One is stripped inside a handler only, so it is no site-wide strip to compare.
  assert.deepEqual(checkDrift(repo, running), []);
  const movedInto = site('a.example.test') + site('b.example.test')
    .replace('\trequest_header -X-Site-Wide\n', '')
    .replace('handle @one {\n', 'handle @one {\n\t\trequest_header -X-Site-Wide\n');
  assert.deepEqual(checkDrift(repo, movedInto), [
    'missing header strip X-Site-Wide in site b.example.test: every site block of the repo Caddyfile removes it, this one does not',
  ]);
});

test('a site whose only forwarding path is one matcherless route that strips first is a site-level strip', () => {
  const site = (address) => `${address} {\n\trequest_header -X-Site-Wide\n\treverse_proxy web:4321\n}\n`;
  const repo = site('a.example.test') + site('b.example.test');
  const wrapped = (address) => `${address} {\n\troute {\n\t\trequest_header -X-Site-Wide\n\t\treverse_proxy web:4321\n\t}\n}\n`;
  assert.deepEqual(checkDrift(repo, site('a.example.test') + wrapped('b.example.test')), []);
  // A route with a matcher, or one beside another forwarding handler, still covers only part of the site.
  const matched = (address) => `${address} {\n\troute /x/* {\n\t\trequest_header -X-Site-Wide\n\t\treverse_proxy web:4321\n\t}\n}\n`;
  assert.equal(checkDrift(repo, site('a.example.test') + matched('b.example.test')).length, 1);
  const beside = (address) => `${address} {\n\t@api path /api/*\n\thandle @api {\n\t\treverse_proxy api:3001\n\t}\n\troute {\n\t\trequest_header -X-Site-Wide\n\t\treverse_proxy web:4321\n\t}\n}\n`;
  assert.equal(checkDrift(repo, site('a.example.test') + beside('b.example.test')).length, 1);
});

test('a sole route whose forwarding also happens in a nested handler, or only there, is not a site-wide strip', () => {
  const site = (address) => `${address} {\n\trequest_header -X-Site-Wide\n\treverse_proxy web:4321\n}\n`;
  const repo = site('a.example.test') + site('b.example.test');
  const nestedFirst = (address) => `${address} {\n\troute {\n\t\t@a path /a/*\n\t\thandle @a {\n\t\t\treverse_proxy api:3001\n\t\t}\n\t\trequest_header -X-Site-Wide\n\t\treverse_proxy web:4321\n\t}\n}\n`;
  assert.equal(checkDrift(repo, site('a.example.test') + nestedFirst('b.example.test')).length, 1);
  const nestedOnly = (address) => `${address} {\n\troute {\n\t\trequest_header -X-Site-Wide\n\t\thandle {\n\t\t\treverse_proxy web:4321\n\t\t}\n\t}\n}\n`;
  assert.equal(checkDrift(repo, site('a.example.test') + nestedOnly('b.example.test')).length, 1);
});
