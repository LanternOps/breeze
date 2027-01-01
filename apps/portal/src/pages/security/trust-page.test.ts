import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { PORTAL_TRUST_EDITOR_CODES } from '../../lib/trustEditorApi';

const pageSource = readFileSync(new URL('./trust-page.astro', import.meta.url), 'utf8');

it('hands over the code of the refusal, so a colleague without the role is not told that the page is off', () => {
  expect(pageSource).toContain('redirectToPortalHomeAfterDisabled(Astro, response.code)');
});

it('treats a page that belongs to the provider as a refusal too, not as a failed load', () => {
  expect(PORTAL_TRUST_EDITOR_CODES).toContain('PORTAL_TRUST_PAGE_PROVIDER_ONLY');
});

it('a page that did not load can be tried again', () => {
  expect(pageSource).toContain(`<LoadFailed what="your trust page" retryHref={withBase('/security/trust-page')} />`);
});
