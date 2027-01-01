import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const pageSource = readFileSync(new URL('./[token].astro', import.meta.url), 'utf8');

/**
 * Which failure the emailed proposal link shows (PublicQuoteView, `loadFailure`).
 * The view tells a dead link from a short failure by the status; the repo has no
 * .astro render harness, hence source assertions.
 */
describe('public quote page on a failed read', () => {
  it('hands over the status, so a cut-off address (400) reads as a link that does not work', () => {
    expect(pageSource).toMatch(/<PublicQuoteView[^>]*\sstatusCode=\{failed\.statusCode\}/);
  });

  it('takes the payment step\'s failure as the reason when accepting has spent the link', () => {
    expect(pageSource).toContain(
      'const failed = response.statusCode === 401 && paymentResponse && !accepted ? paymentResponse : response;',
    );
    expect(pageSource).toMatch(/<PublicQuoteView[^>]*\serror=\{error\}/);
    expect(pageSource).toContain('const error = failed.statusCode === 401 || supersededBranding ? undefined : failed.error;');
  });
});
