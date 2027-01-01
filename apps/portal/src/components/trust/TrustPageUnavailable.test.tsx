// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { SUPPORTED_LOCALES } from '@breeze/shared';
import { pageCopy } from './copy/pageCopy';
import { TrustPageUnavailable } from './TrustPageUnavailable';

afterEach(cleanup);

describe('TrustPageUnavailable', () => {
  it.each(SUPPORTED_LOCALES)('says the same friendly sentence in %s', (locale) => {
    render(<TrustPageUnavailable locale={locale} />);
    expect(screen.getByTestId('trust-page-error')).toHaveTextContent(pageCopy[locale].unavailable);
  });

  it('gives the page a heading to land on', () => {
    render(<TrustPageUnavailable locale="es-419" />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(pageCopy['es-419'].pageTitle);
  });
});

// An .astro page has no unit-testable render here (see layouts/PortalLayout.test.ts), so this reads the source.
describe.each(['index.astro', '[orgSlug].astro'])('trust page not found: %s', (file) => {
  const source = readFileSync(join(__dirname, '../../pages/trust/[partnerSlug]', file), 'utf8');

  it('keeps the status 404 and shows the sentence instead of a bare "Not Found"', () => {
    expect(source).not.toContain("new Response('Not Found'");
    expect(source).toMatch(/if \(notFound\) Astro\.response\.status = 404;/);
    expect(source).toContain('<TrustPageUnavailable locale={visitorLocale} />');
  });

  it('decides on the status alone, so an unknown address and a page that is not public read the same', () => {
    expect(source).toContain('const notFound = !card && res.statusCode === 404;');
    expect(source).toContain("visitorTrustLocale(acceptLanguageTags(Astro.request.headers.get('accept-language')))");
  });
});
