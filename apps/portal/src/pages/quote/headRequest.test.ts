import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const pageSource = readFileSync(new URL('./[token].astro', import.meta.url), 'utf8');

/**
 * #13926: the emailed proposal link is this page, and it reads the quote during
 * server rendering with a GET, which marks the quote viewed. Astro renders a
 * page for HEAD too, so a link scanner's HEAD has to be answered before any
 * API call. The repo has no .astro render harness, hence a source assertion.
 */
describe('public quote page on HEAD', () => {
  it('returns before the first API call', () => {
    // Anchored to the start of a line, so a commented-out guard does not match.
    const guard = pageSource.search(/^if \(Astro\.request\.method === 'HEAD'\) \{\s*return new Response\(null/m);
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(pageSource.indexOf('portalApi.get'));
  });
});

describe('public agreement page on HEAD', () => {
  it('makes no server-side API call, so it needs no guard', () => {
    const agreementSource = readFileSync(new URL('../agreement/[token].astro', import.meta.url), 'utf8');
    expect(agreementSource).not.toContain('portalApi');
  });
});
