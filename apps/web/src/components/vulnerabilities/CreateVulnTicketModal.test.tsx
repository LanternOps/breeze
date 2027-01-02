import { describe, it, expect, vi } from 'vitest';
import '@/lib/i18n';
import { render, screen, fireEvent } from '@testing-library/react';
import { CreateVulnTicketModal } from './CreateVulnTicketModal';
import { createVulnTicket, type GroupFinding } from '../../lib/api/vulnerabilities';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<object>()), fetchWithAuth }));

function finding(overrides: Partial<GroupFinding> = {}): GroupFinding {
  return {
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
    ...overrides,
  };
}

describe('CreateVulnTicketModal', () => {
  it('pre-fills the title, starts with an empty note, and shows the auto-detail helper', () => {
    render(
      <CreateVulnTicketModal
        findings={[finding(), finding({ deviceVulnerabilityId: 'dv-2', deviceId: 'dev-2', deviceName: 'WS-02', cveId: 'CVE-2026-0002' })]}
        defaultTitle="Remediate Google Chrome"
        busy={false}
        onCancel={() => {}}
        onSubmit={() => {}}
      />,
    );
    expect(screen.getByTestId('vuln-ticket-title')).toHaveValue('Remediate Google Chrome');
    // The note is optional and empty by default — device/CVE enumeration is server-side now.
    expect(screen.getByTestId('vuln-ticket-note')).toHaveValue('');
    expect(screen.getByTestId('vuln-ticket-auto-detail-note')).toHaveTextContent(
      'Device and CVE details are added automatically, per organization.',
    );
  });

  it('warns when the selection spans multiple organizations', () => {
    render(
      <CreateVulnTicketModal
        findings={[finding(), finding({ deviceVulnerabilityId: 'dv-2', orgId: 'org-2', orgName: 'Beta' })]}
        defaultTitle="T"
        busy={false}
        onCancel={() => {}}
        onSubmit={() => {}}
      />,
    );
    expect(screen.getByTestId('vuln-ticket-cross-org-note')).toHaveTextContent('2 organizations');
  });

  it('is a named dialog and closes on Escape without submitting', () => {
    const onCancel = vi.fn();
    const onSubmit = vi.fn();
    render(<CreateVulnTicketModal findings={[finding()]} defaultTitle="T" busy={false} onCancel={onCancel} onSubmit={onSubmit} />);
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Create ticket — 1 finding');
    fireEvent.keyDown(screen.getByTestId('vuln-ticket-modal'), { key: 'Escape' });
    expect(onCancel).toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('ignores Escape and disables buttons while busy', () => {
    const onCancel = vi.fn();
    render(<CreateVulnTicketModal findings={[finding()]} defaultTitle="T" busy onCancel={onCancel} onSubmit={() => {}} />);
    fireEvent.keyDown(screen.getByTestId('vuln-ticket-modal'), { key: 'Escape' });
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByTestId('vuln-ticket-cancel')).toBeDisabled();
    expect(screen.getByTestId('vuln-ticket-submit')).toBeDisabled();
  });

  it('submits title/priority/note and blocks empty titles', () => {
    const onSubmit = vi.fn();
    render(<CreateVulnTicketModal findings={[finding()]} defaultTitle="T" busy={false} onCancel={() => {}} onSubmit={onSubmit} />);
    fireEvent.change(screen.getByTestId('vuln-ticket-title'), { target: { value: '' } });
    expect(screen.getByTestId('vuln-ticket-submit')).toBeDisabled();
    fireEvent.change(screen.getByTestId('vuln-ticket-title'), { target: { value: 'Patch it' } });
    fireEvent.change(screen.getByTestId('vuln-ticket-priority'), { target: { value: 'high' } });
    // The optional note flows into the payload.
    fireEvent.change(screen.getByTestId('vuln-ticket-note'), { target: { value: 'Handle during the next window' } });
    fireEvent.click(screen.getByTestId('vuln-ticket-submit'));
    expect(onSubmit).toHaveBeenCalledWith({ title: 'Patch it', priority: 'high', note: 'Handle during the next window' });
  });

  it('the whole request: the findings by id; organization, device, category and source come from them on the server', async () => {
    fetchWithAuth.mockResolvedValue({ ok: true, status: 201, json: async () => ({ success: true, tickets: [{ ticketId: 't-1', orgId: 'org-1', findingCount: 2 }], skipped: [] }) });
    let sent: Promise<unknown> | undefined;
    render(<CreateVulnTicketModal findings={[finding()]} defaultTitle="Remediate Chrome" busy={false} onCancel={() => {}}
      onSubmit={(payload) => { sent = createVulnTicket(['dv-1', 'dv-2'], payload); }} />);
    fireEvent.change(screen.getByTestId('vuln-ticket-note'), { target: { value: ' After hours ' } });
    fireEvent.change(screen.getByTestId('vuln-ticket-priority'), { target: { value: 'high' } });
    fireEvent.click(screen.getByTestId('vuln-ticket-submit'));
    await sent;
    expect(fetchWithAuth.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)])).toEqual([
      ['/vulnerabilities/tickets', 'POST', { deviceVulnerabilityIds: ['dv-1', 'dv-2'], title: 'Remediate Chrome', priority: 'high', note: 'After hours' }],
    ]);
  });

  it('asks before it drops what somebody typed, also on a click beside it', () => {
    const onCancel = vi.fn();
    render(<CreateVulnTicketModal findings={[finding()]} defaultTitle="T" busy={false} onCancel={onCancel} onSubmit={() => {}} />);
    fireEvent.change(screen.getByTestId('vuln-ticket-note'), { target: { value: 'After hours only' } });
    fireEvent.keyDown(screen.getByTestId('vuln-ticket-modal'), { key: 'Escape' });
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByTestId('vuln-ticket-note')).toHaveValue('After hours only');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('says what is missing while Create is off', () => {
    render(<CreateVulnTicketModal findings={[finding()]} defaultTitle="" busy={false} onCancel={() => {}} onSubmit={() => {}} />);
    expect(screen.getByTestId('vuln-ticket-submit')).toHaveAccessibleDescription(/Subject/);
  });
});
