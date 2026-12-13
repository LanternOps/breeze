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
    const guard = pageSource.indexOf("Astro.request.method === 'HEAD'");
    const firstApiCall = pageSource.indexOf('portalApi.getPublicQuote');
    expect(guard).toBeGreaterThan(-1);
    expect(pageSource.slice(guard, firstApiCall)).toContain('return new Response(null');
    expect(guard).toBeLessThan(firstApiCall);
  });
});
