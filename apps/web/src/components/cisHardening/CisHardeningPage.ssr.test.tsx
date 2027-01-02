// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import CisBaselinesTab from './CisBaselinesTab';
import CisComplianceTab from './CisComplianceTab';
import CisHardeningPage from './CisHardeningPage';
import CisRemediationsTab from './CisRemediationsTab';

describe('CisHardeningPage on the server', () => {
  it('draws its title without a browser', () => {
    expect(typeof window).toBe('undefined');
    expect(renderToString(<CisHardeningPage />)).toContain('CIS Benchmarks');
  });

  it('draws the tabs with their filters without a browser', () => {
    expect(renderToString(<CisBaselinesTab refreshKey={0} onMutate={() => {}} />)).toContain('cis-baselines-filter-active');
    expect(renderToString(<CisComplianceTab refreshKey={0} />)).toContain('cis-compliance-filter-score');
    expect(renderToString(<CisRemediationsTab refreshKey={0} />)).toContain('cis-remediations-search');
  });
});
