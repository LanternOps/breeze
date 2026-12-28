import { describe, it, expect, vi, beforeEach } from 'vitest';
import '@/lib/i18n';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';

type Perm = { resource: string; action: string };
const authState = vi.hoisted(() => ({ permissions: [{ resource: '*', action: '*' }] as Perm[] }));

vi.mock('../../stores/auth', () => ({
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: Perm[] } }) => unknown) =>
      selector({ user: { permissions: authState.permissions } }),
    { getState: () => ({ tokens: null }) },
  ),
}));

vi.mock('../../lib/api/vulnerabilities', () => ({
  fetchCveDevices: vi.fn(),
  remediateVuln: vi.fn(),
  previewRemediateVuln: vi.fn(),
  summarizeSkipReasons: () => '',
  bulkAcceptVulnRisk: vi.fn(),
  bulkMitigateVulns: vi.fn(),
  reopenVuln: vi.fn(),
  createVulnTicket: vi.fn(),
}));

import * as api from '../../lib/api/vulnerabilities';
import { CveDrawer } from './CveDrawer';
import type { CveDevicesPayload } from '../../lib/api/vulnerabilities';

const PAYLOAD: CveDevicesPayload = {
  cve: {
    cveId: 'CVE-2026-0001',
    description: 'Heap overflow in the render pipeline.',
    references: ['https://example.test/advisory'],
    cvssVersion: '3.1',
    cvssVector: 'CVSS:3.1/AV:N/AC:L',
    cvssScore: 9.1,
    epssScore: 0.42,
    knownExploited: true,
    patchAvailable: true,
    severity: 'critical',
    publishedAt: '2026-01-01T00:00:00.000Z',
    modifiedAt: '2026-02-01T00:00:00.000Z',
  },
  findings: [
    {
      deviceVulnerabilityId: 'dv-1',
      deviceId: 'dev-1',
      deviceName: 'WS-01',
      orgId: 'org-1',
      orgName: 'Acme',
      cveId: 'CVE-2026-0001',
      status: 'open',
      patchAvailable: true,
      riskScore: 95,
      detectedAt: '2026-06-01T00:00:00.000Z',
      acceptedUntil: null,
      ticketId: null,
      ticketNumber: null,
    },
    {
      deviceVulnerabilityId: 'dv-2',
      deviceId: 'dev-2',
      deviceName: 'WS-02',
      orgId: 'org-1',
      orgName: 'Acme',
      cveId: 'CVE-2026-0001',
      status: 'accepted',
      patchAvailable: true,
      riskScore: 95,
      detectedAt: '2026-06-01T00:00:00.000Z',
      acceptedUntil: '2026-08-01T12:00:00.000Z',
      ticketId: null,
      ticketNumber: null,
    },
  ],
};

describe('CveDrawer and a late answer', () => {
  it('never shows or ticks the findings of an earlier CVE under a later one', async () => {
    vi.clearAllMocks();
    const answers: Record<string, () => void> = {};
    vi.mocked(api.fetchCveDevices).mockImplementation((cveId) => new Promise((resolve) => {
      answers[cveId] = () => resolve({
        cve: { ...PAYLOAD.cve, cveId },
        findings: [{ ...PAYLOAD.findings[0]!, cveId, deviceVulnerabilityId: `of-${cveId}`, deviceName: `Device of ${cveId}` }],
      });
    }));
    const drawer = (cveId: string) => <CveDrawer cveId={cveId} onClose={() => {}} onActionComplete={() => {}} />;
    const { rerender } = render(drawer('CVE-2026-0001'));
    rerender(drawer('CVE-2026-0002'));
    await act(async () => answers['CVE-2026-0002']!());
    await act(async () => answers['CVE-2026-0001']!());
    expect(screen.getByText('Device of CVE-2026-0002')).toBeInTheDocument();
    expect(screen.queryByText('Device of CVE-2026-0001')).toBeNull();
  });
});

describe('CveDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.previewRemediateVuln).mockResolvedValue({ scheduled: 1, installs: 1, deviceIds: ['d1'], skipped: [] });
    authState.permissions = [{ resource: '*', action: '*' }];
    vi.mocked(api.fetchCveDevices).mockResolvedValue(PAYLOAD);
  });

  it('renders CVE metadata, vector, EPSS, KEV, and reference links', async () => {
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    const meta = await screen.findByTestId('vuln-cve-meta');
    expect(meta).toHaveTextContent('Heap overflow');
    expect(meta).toHaveTextContent('CVSS:3.1/AV:N/AC:L');
    expect(meta).toHaveTextContent('42.0%');
    expect(meta).toHaveTextContent('KEV');
    expect(screen.getByTestId('vuln-cve-reference-0')).toHaveAttribute('href', 'https://example.test/advisory');
  });

  it('shows an empty message instead of a bare heading when the CVE has no fleet findings', async () => {
    vi.mocked(api.fetchCveDevices).mockResolvedValue({ ...PAYLOAD, findings: [] });
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    expect(await screen.findByTestId('vuln-drawer-no-findings')).toHaveTextContent('No devices in your fleet are affected');
    expect(screen.queryByTestId('vuln-finding-check-dv-1')).toBeNull();
  });

  it('shows when an accepted finding expires ("Accepted until"), not a bare status chip', async () => {
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    const drawer = await screen.findByTestId('vuln-cve-drawer');
    expect(drawer).toHaveTextContent(`Accepted until ${new Date('2026-08-01T12:00:00.000Z').toLocaleDateString()}`);
  });

  it('"Select all open" ticks open findings only, so an accepted one is not acted on again', async () => {
    vi.mocked(api.bulkAcceptVulnRisk).mockResolvedValue({ success: true, succeeded: 1, skipped: [] });
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    const all = await screen.findByRole('checkbox', { name: 'Deselect all open findings' });
    fireEvent.click(all);
    expect(screen.getByTestId('vuln-cve-drawer')).toHaveTextContent('0 selected');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all open findings' }));
    expect(screen.getByTestId('vuln-finding-check-dv-1')).toBeChecked();
    expect(screen.getByTestId('vuln-finding-check-dv-2')).not.toBeChecked();
    fireEvent.click(screen.getByTestId('vuln-action-accept'));
    fireEvent.change(screen.getByTestId('vuln-bulk-text'), { target: { value: 'ok' } });
    fireEvent.change(screen.getByTestId('vuln-bulk-until'), { target: { value: '2030-01-01' } });
    fireEvent.click(screen.getByTestId('vuln-bulk-submit'));
    await waitFor(() => expect(api.bulkAcceptVulnRisk).toHaveBeenCalledWith(['dv-1'], expect.anything()));
  });

  it('offers no "Select all open" when nothing is open', async () => {
    vi.mocked(api.fetchCveDevices).mockResolvedValue({ ...PAYLOAD, findings: [PAYLOAD.findings[1]!] });
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    await screen.findByTestId('vuln-finding-check-dv-2');
    expect(screen.queryByTestId('vuln-select-all')).toBeNull();
  });

  it('shows Reopen only on accepted/mitigated findings and calls the API', async () => {
    vi.mocked(api.reopenVuln).mockResolvedValue(undefined as never);
    const onActionComplete = vi.fn();
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={onActionComplete} />);
    await screen.findByTestId('vuln-cve-drawer');
    expect(screen.queryByTestId('vuln-reopen-dv-1')).toBeNull();      // open finding
    fireEvent.click(screen.getByTestId('vuln-reopen-dv-2'));          // accepted finding
    await waitFor(() => expect(api.reopenVuln).toHaveBeenCalledWith('dv-2'));
    await waitFor(() => expect(onActionComplete).toHaveBeenCalled());
  });

  it('hides Reopen without vulnerabilities:accept_risk', async () => {
    authState.permissions = [{ resource: 'devices', action: 'read' }];
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    await screen.findByTestId('vuln-cve-drawer');
    expect(screen.queryByTestId('vuln-reopen-dv-2')).toBeNull();
  });

  it('runs bulk accept-risk against the selected findings scoped to this CVE', async () => {
    vi.mocked(api.bulkAcceptVulnRisk).mockResolvedValue({ success: true, succeeded: 1, skipped: [] });
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    fireEvent.click(await screen.findByTestId('vuln-action-accept'));
    fireEvent.change(screen.getByTestId('vuln-bulk-text'), { target: { value: 'ok' } });
    fireEvent.change(screen.getByTestId('vuln-bulk-until'), { target: { value: '2030-01-01' } });
    fireEvent.click(screen.getByTestId('vuln-bulk-submit'));
    await waitFor(() => expect(api.bulkAcceptVulnRisk).toHaveBeenCalledWith(['dv-1'], expect.anything()));
  });

  it('remediate opens a confirmation and only fires on confirm', async () => {
    vi.mocked(api.remediateVuln).mockResolvedValue({ scheduled: 1, installs: 1, alreadyQueued: [], skipped: [] });
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    fireEvent.click(await screen.findByTestId('vuln-action-remediate'));
    expect(api.remediateVuln).not.toHaveBeenCalled();
    expect(screen.getByTestId('vuln-bulk-consequence')).toHaveTextContent('on 1 device (1 finding)');
    await waitFor(() => expect(screen.getByTestId('vuln-bulk-submit')).toBeEnabled());
    fireEvent.click(screen.getByTestId('vuln-bulk-submit'));
    await waitFor(() => expect(api.remediateVuln).toHaveBeenCalledWith(['dv-1'], undefined, ['dev-1']));
  });

  it('surfaces a remediate failure inline in the confirmation modal (not just the toast)', async () => {
    vi.mocked(api.remediateVuln).mockRejectedValue(new Error('No available patch mapped to these findings'));
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    fireEvent.click(await screen.findByTestId('vuln-action-remediate'));
    await waitFor(() => expect(screen.getByTestId('vuln-bulk-submit')).toBeEnabled());
    fireEvent.click(screen.getByTestId('vuln-bulk-submit'));
    expect(await screen.findByTestId('vuln-bulk-error')).toHaveTextContent('No available patch mapped to these findings');
    expect(screen.getByTestId('vuln-bulk-modal')).toBeInTheDocument();
  });

  it('pluralizes the findings heading for a single finding', async () => {
    vi.mocked(api.fetchCveDevices).mockResolvedValue({ ...PAYLOAD, findings: [PAYLOAD.findings[0]!] });
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    const drawer = await screen.findByTestId('vuln-cve-drawer');
    expect(drawer).toHaveTextContent('Devices (1 finding)');
    expect(drawer).not.toHaveTextContent('1 findings');
  });

  it('names each finding checkbox after its device for screen readers', async () => {
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    expect(await screen.findByTestId('vuln-finding-check-dv-1')).toHaveAttribute('aria-label', 'Select finding on WS-01');
  });

  it('select-all toggles between every open finding and none, with indeterminate for partial selection', async () => {
    vi.mocked(api.fetchCveDevices).mockResolvedValue({
      ...PAYLOAD,
      findings: [...PAYLOAD.findings, { ...PAYLOAD.findings[0]!, deviceVulnerabilityId: 'dv-3', deviceId: 'dev-3', deviceName: 'WS-03' }],
    });
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    const selectAll = (await screen.findByTestId('vuln-select-all')) as HTMLInputElement;
    // Pre-selection is every open finding.
    expect(selectAll.checked).toBe(true);
    expect(selectAll.indeterminate).toBe(false);

    fireEvent.click(screen.getByTestId('vuln-finding-check-dv-3')); // all → partial
    expect(selectAll.checked).toBe(false);
    expect(selectAll.indeterminate).toBe(true);
    fireEvent.click(selectAll); // partial → all open
    expect(screen.getByTestId('vuln-finding-check-dv-3')).toBeChecked();

    fireEvent.click(selectAll); // all → none
    expect(screen.getByTestId('vuln-finding-check-dv-1')).not.toBeChecked();
    expect(selectAll.indeterminate).toBe(false);
    expect(screen.getByTestId('vuln-action-remediate')).toBeDisabled();
  });

  it('passes the selected device names (no CVE id — the drawer IS the CVE) to the bulk modal summary', async () => {
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    fireEvent.click(await screen.findByTestId('vuln-action-accept'));
    const summary = screen.getByTestId('vuln-bulk-selection');
    expect(summary).toHaveTextContent('WS-01');
    expect(summary).not.toHaveTextContent('CVE-2026-0001');
  });

  it('shows an inline retry on fetch failure and recovers on retry', async () => {
    vi.mocked(api.fetchCveDevices).mockRejectedValueOnce(new Error('boom'));
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    expect(await screen.findByTestId('vuln-drawer-error')).toHaveTextContent('Failed to load CVE');
    fireEvent.click(screen.getByTestId('vuln-drawer-error-retry'));
    expect(await screen.findByTestId('vuln-finding-check-dv-1')).toBeInTheDocument();
  });

  it.each([['a fault', 500, true], ['a refusal', 403, false], ['a record that is gone', 404, false]])(
    'after an action, a reload that ends in %s never leaves an old choice to act on', async (_name, status, keeps) => {
      vi.mocked(api.bulkAcceptVulnRisk).mockResolvedValue({ success: true, succeeded: 1, skipped: [] });
      render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
      fireEvent.click(await screen.findByTestId('vuln-action-accept'));
      fireEvent.change(screen.getByTestId('vuln-bulk-text'), { target: { value: 'ok' } });
      fireEvent.change(screen.getByTestId('vuln-bulk-until'), { target: { value: '2030-01-01' } });
      vi.mocked(api.fetchCveDevices).mockRejectedValueOnce(Object.assign(new Error('x'), { status }));
      fireEvent.click(screen.getByTestId('vuln-bulk-submit'));
      if (!keeps) {
        expect(await screen.findByTestId('vuln-drawer-error')).toBeInTheDocument();
        expect(screen.queryByTestId('vuln-finding-check-dv-1')).toBeNull();
        expect(screen.queryByTestId('vuln-drawer-error-retry')).toBeNull();
        return;
      }
      expect(await screen.findByTestId('vuln-drawer-stale')).toBeInTheDocument();
      expect(screen.getByTestId('vuln-finding-check-dv-1')).not.toBeChecked();
      fireEvent.click(screen.getByTestId('vuln-drawer-stale-retry'));
      await waitFor(() => expect(screen.getByTestId('vuln-finding-check-dv-1')).toBeChecked());
      expect(screen.queryByTestId('vuln-drawer-stale')).toBeNull();
    });

  it('reloads and notifies after a partial-skip bulk accept (some findings skipped)', async () => {
    // A partial success (non-empty skipped) is still a success: the drawer reloads
    // and notifies. The summarized skip prose is produced by runAction inside the
    // (mocked-out) api layer; that string is unit-tested in bulkSummary/summarizeSkipReasons.
    vi.mocked(api.bulkAcceptVulnRisk).mockResolvedValue({
      success: true,
      succeeded: 1,
      skipped: [{ id: 'dv-1', reason: 'site_access_denied' }],
    });
    const onActionComplete = vi.fn();
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={onActionComplete} />);
    fireEvent.click(await screen.findByTestId('vuln-action-accept'));
    fireEvent.change(screen.getByTestId('vuln-bulk-text'), { target: { value: 'ok' } });
    fireEvent.change(screen.getByTestId('vuln-bulk-until'), { target: { value: '2030-01-01' } });
    fireEvent.click(screen.getByTestId('vuln-bulk-submit'));
    await waitFor(() => expect(api.bulkAcceptVulnRisk).toHaveBeenCalledWith(['dv-1'], expect.anything()));
    await waitFor(() => expect(onActionComplete).toHaveBeenCalled());
    expect(api.fetchCveDevices).toHaveBeenCalledTimes(2); // initial + reload
  });
});

describe('CveDrawer device links (F1)', () => {
  it('links the device of each finding to its record', async () => {
    vi.mocked(api.fetchCveDevices).mockResolvedValue(PAYLOAD);
    render(<CveDrawer cveId="CVE-2026-0001" onClose={() => {}} onActionComplete={() => {}} />);
    expect(await screen.findByRole('link', { name: 'WS-01' })).toHaveAttribute('href', '/devices/dev-1');
    expect(screen.getByRole('link', { name: 'WS-02' })).toHaveAttribute('href', '/devices/dev-2');
  });
});
