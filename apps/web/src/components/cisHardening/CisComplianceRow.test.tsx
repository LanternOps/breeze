// A result says whose it is, links its baseline, and opens from the keyboard (#14905).
import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/hooks/useOpensRecords', () => ({ useOpensRecords: () => ({ org: true, site: true }) }));

import { useOrgStore } from '../../stores/orgStore';
import CisComplianceRow from './CisComplianceRow';
import type { ComplianceEntry } from './types';

const BASELINE = '11111111-1111-4111-8111-111111111111';
const entry: ComplianceEntry = {
  result: {
    id: 'r1', orgId: 'org-2', deviceId: 'd1', baselineId: BASELINE, checkedAt: '2026-10-01T00:00:00.000Z',
    totalChecks: 2, passedChecks: 1, failedChecks: 1, score: 50, findings: [{ checkId: '1.1.1', title: 'Password length', status: 'fail' }],
  },
  baseline: { id: BASELINE, orgId: 'org-2', name: 'Windows L1', osType: 'windows', level: 'l1' },
  device: { id: 'd1', hostname: 'fd-01', displayName: 'Front desk', osType: 'windows', status: 'online' },
};
const draw = () => render(<table><tbody><CisComplianceRow entry={entry} /></tbody></table>);
const row = () => screen.getByTestId('cis-compliance-row-r1');
const view = (currentOrgId: string | null) => useOrgStore.setState({
  currentOrgId, allOrgs: currentOrgId === null, organizationsLoaded: true, error: null,
  organizations: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }],
} as never);

beforeEach(() => { window.location.hash = ''; view(null); });

describe('CisComplianceRow', () => {
  it('names the customer, as a link, with all organizations in view', () => {
    draw();
    expect(within(row()).getByRole('link', { name: 'Globex' })).toHaveAttribute('href', expect.stringContaining('org-2'));
  });

  it('leaves it out with one organization in view', () => {
    view('org-2');
    draw();
    expect(within(row()).queryByText('Globex')).toBeNull();
  });

  it('links the baseline to its drawer on the Baselines tab, and does not open the row with it', () => {
    draw();
    const link = within(row()).getByRole('link', { name: 'Windows L1' });
    expect(link).toHaveAttribute('href', expect.stringContaining(`#baselines&baseline=${BASELINE}`));
    fireEvent.click(link, { ctrlKey: true });
    expect(screen.queryByText('Password length')).toBeNull();
  });

  it('opens and closes with a button that says whose checks it shows', () => {
    draw();
    const button = within(row()).getByRole('button', { name: 'Failed checks of Front desk' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button);
    expect(screen.getByText('Password length')).toBeInTheDocument();
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById(button.getAttribute('aria-controls')!)).toHaveTextContent('Password length');
    fireEvent.click(button);
    expect(screen.queryByText('Password length')).toBeNull();
  });

  it('still opens with a click beside the links', () => {
    draw();
    fireEvent.click(within(row()).getByText('50%'));
    expect(screen.getByText('Password length')).toBeInTheDocument();
  });
});
