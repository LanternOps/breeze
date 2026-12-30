// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import CisHardeningPage from './CisHardeningPage';

describe('CisHardeningPage on the server', () => {
  it('draws its title without a browser', () => {
    expect(typeof window).toBe('undefined');
    expect(renderToString(<CisHardeningPage />)).toContain('CIS Benchmarks');
  });
});
