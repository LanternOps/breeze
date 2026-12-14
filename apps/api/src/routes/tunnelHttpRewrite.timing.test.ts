import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { rewriteTunnelCss, rewriteTunnelHtml } from './tunnelHttpRewrite';
import { TUNNEL_REWRITE_MAX_BYTES_DEFAULT, rewriteTunnelBody } from './tunnelHttpRewriteBody';

// Device pages are rewritten synchronously on the API event loop, so the cost
// must stay linear in the body size for any markup, well-formed or not. The
// bounds are deliberately generous so that slow CI runners stay green; a
// super-linear tokenizer takes tens of seconds at 200 KB and hours at the
// maximum size.
const options = { basePath: '/api/v1/tunnel-http/test/', targetOrigin: 'http://printer.example:80' };

// Must match TUNNEL_DECOMPRESSED_BODY_MAX_BYTES in tunnelHttpCore.ts (asserted below).
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const SMALL_BODY_BYTES = 200 * 1024;
const SMALL_BOUND_MS = 1_000;
const MAX_BOUND_MS = 5_000;

function repeat(unit: string, size: number): string {
  return unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
}

function fill(prefix: string, unit: string, suffix: string, size: number): string {
  return prefix + repeat(unit, Math.max(0, size - prefix.length - suffix.length)) + suffix;
}

// `perUrl` shapes spend their time parsing each URL they rewrite (linear, but
// about a microsecond per URL), so they are only timed at 200 KB.
type Shape = { name: string; kind: 'html' | 'css'; build: (size: number) => string; perUrl?: boolean };

const shapes: Shape[] = [
  { name: 'unclosed start tags', kind: 'html', build: (n) => repeat('<a', n) },
  { name: 'unclosed raw-text tags', kind: 'html', build: (n) => repeat('<script', n) },
  { name: 'unclosed end tags', kind: 'html', build: (n) => repeat('</a', n) },
  { name: 'start tags with an unclosed quote', kind: 'html', build: (n) => repeat('<a "', n) },
  { name: 'start tags with an unclosed single quote', kind: 'html', build: (n) => repeat("<a '", n) },
  { name: 'unclosed declarations', kind: 'html', build: (n) => repeat('<!', n) },
  { name: 'unclosed declarations with text', kind: 'html', build: (n) => repeat('<!x', n) },
  { name: 'tag names with separators', kind: 'html', build: (n) => fill('<a', '-a', '', n) },
  { name: 'tags that close only at the end', kind: 'html', build: (n) => fill('', '<a_', '>', n) },
  { name: 'one tag with a long whitespace run', kind: 'html', build: (n) => fill('<a', ' ', 'x>', n) },
  { name: 'one tag with whitespace after an equals sign', kind: 'html', build: (n) => fill('<a x=', ' ', '>', n) },
  { name: 'raw-text end tags that never close', kind: 'html', build: (n) => fill('<script>', '</script ', '', n) },
  { name: 'unclosed comment', kind: 'html', build: (n) => fill('<!--', 'a', '', n) },
  { name: 'style element with repeated url(', kind: 'html', build: (n) => fill('<style>', 'url(', '', n) },
  { name: 'style attribute with a long url( whitespace run', kind: 'html', build: (n) => fill('<a style="url(', ' ', 'x">', n) },
  { name: 'srcset data URL with a comma run', kind: 'html', build: (n) => fill('<img srcset="data:', ',', 'x">', n) },
  { name: 'srcset with many candidates', kind: 'html', build: (n) => fill('<img srcset="', '/a 1x,', '">', n), perUrl: true },
  { name: 'attribute with many entity starts', kind: 'html', build: (n) => fill('<a href="', '&#', '">', n) },
  { name: 'url( with a long whitespace run', kind: 'css', build: (n) => fill('url(', ' ', 'x', n) },
  { name: 'repeated url(', kind: 'css', build: (n) => repeat('url(', n) },
  { name: 'repeated url( before whitespace', kind: 'css', build: (n) => fill('', 'url(', ' '.repeat(1024) + 'x', n) },
  { name: 'double-quoted escapes', kind: 'css', build: (n) => repeat('"\\', n) },
  { name: 'single-quoted escapes', kind: 'css', build: (n) => repeat("'\\", n) },
  { name: 'unclosed comments', kind: 'css', build: (n) => repeat('/*a', n) },
  { name: 'quoted url( with escaped quotes and whitespace', kind: 'css', build: (n) => fill('url("', '\\"  ', '")', n) },
  { name: '@import with a long whitespace run', kind: 'css', build: (n) => fill('@import', ' ', 'x', n) },
];

function timeRewrite(shape: Shape, size: number): number {
  const input = shape.build(size);
  expect(input.length).toBe(size);
  const started = performance.now();
  const output = shape.kind === 'html' ? rewriteTunnelHtml(input, options) : rewriteTunnelCss(input, options);
  const elapsed = performance.now() - started;
  expect(output.length).toBeGreaterThanOrEqual(shape.kind === 'html' ? size : 0);
  return elapsed;
}

describe('tunnel rewrite cost stays linear in the body size', () => {
  it('uses the decoded body limit of the tunnel proxy as its maximum size', () => {
    const core = readFileSync(new URL('./tunnelHttpCore.ts', import.meta.url), 'utf8');
    expect(core).toContain('const TUNNEL_DECOMPRESSED_BODY_MAX_BYTES = 32 * 1024 * 1024;');
  });

  it.each(shapes)('rewrites 200 KB of $kind ($name) quickly', (shape) => {
    expect(timeRewrite(shape, SMALL_BODY_BYTES)).toBeLessThan(SMALL_BOUND_MS);
  });

  it.each(shapes.filter((shape) => !shape.perUrl))('rewrites a maximum-size $kind body ($name) quickly', (shape) => {
    expect(timeRewrite(shape, MAX_BODY_BYTES)).toBeLessThan(MAX_BOUND_MS);
  }, 60_000);
});

// Bodies made only of rewritten URLs: linear, but each URL costs about a
// microsecond, so these are the slowest bodies per byte. Built as a Buffer
// (no 32 MiB string) to keep the runner's memory low.
type DenseShape = { name: string; kind: 'html' | 'css'; prefix?: string; unit: string; suffix?: string };

const denseShapes: DenseShape[] = [
  { name: 'img src', kind: 'html', unit: '<img src="/a">' },
  { name: 'unquoted href', kind: 'html', unit: '<a href=/a>' },
  { name: 'srcset candidates', kind: 'html', prefix: '<img srcset="', unit: '/a 1x,', suffix: '">' },
  { name: 'style attribute url(', kind: 'html', unit: '<b style="b:url(/a)">' },
  { name: 'absolute same-origin href', kind: 'html', unit: '<a href="http://printer.example/a">' },
  { name: 'relative href', kind: 'html', unit: '<a href="a">' },
  { name: 'style element url(', kind: 'html', prefix: '<style>', unit: 'url(/a)', suffix: '</style>' },
  { name: 'url(', kind: 'css', unit: 'url(/a)' },
];

function denseBody(shape: DenseShape, size: number): Buffer {
  const body = Buffer.alloc(size, shape.unit);
  if (shape.prefix) body.write(shape.prefix, 0);
  if (shape.suffix) body.write(shape.suffix, size - shape.suffix.length);
  return body;
}

const DEFAULT_LIMITS = { maxBytes: TUNNEL_REWRITE_MAX_BYTES_DEFAULT, oversize: 'passthrough' as const };
// Measured at about 0.6 s for the densest shape at the default bound on a loaded host.
const AT_BOUND_MS = 3_000;
const OVER_BOUND_MS = 1_000;

describe('tunnel rewrite size bound', () => {
  it.each(denseShapes)('does not hold the thread for a maximum-size $kind body ($name)', (shape) => {
    const body = denseBody(shape, MAX_BODY_BYTES);
    const started = performance.now();
    const result = rewriteTunnelBody(body, shape.kind, options, {}, DEFAULT_LIMITS);
    expect(performance.now() - started).toBeLessThan(OVER_BOUND_MS);
    expect(result.action).toBe('passthrough');
  }, 60_000);

  it.each(denseShapes)('rewrites a $kind body ($name) at the default bound quickly', (shape) => {
    const body = denseBody(shape, TUNNEL_REWRITE_MAX_BYTES_DEFAULT);
    const started = performance.now();
    const result = rewriteTunnelBody(body, shape.kind, options, {}, DEFAULT_LIMITS);
    expect(performance.now() - started).toBeLessThan(AT_BOUND_MS);
    expect(result.action).toBe('rewritten');
  });
});
