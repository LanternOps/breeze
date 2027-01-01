import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const pageSource = readFileSync(new URL('./index.astro', import.meta.url), 'utf8');

describe('equipment page asset-checkout gate', () => {
  it('bounces a page the MSP switched off instead of reporting a load failure', () => {
    // #4932 — AssetList answers any error with "could not load", the wrong
    // answer to a deliberate switch-off.
    expect(pageSource).toContain('redirectToPortalHomeAfterDisabled(Astro)');
    expect(pageSource).toContain('isPortalPageDisabled(response)');
  });
});
