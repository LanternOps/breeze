// What was asked for on a finding, and what became of it, is on its row; the same is not asked twice (#14905).
import '@/lib/i18n';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));

import FindingsTab from './FindingsTab';
import ScanDrawer from './ScanDrawer';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const fetchMock = vi.mocked(fetchWithAuth);
const finding = (id: string, over: object = {}) => ({
  id, deviceId: 'dev-1', deviceName: 'pc', filePath: `/tmp/${id}.txt`, dataType: 'credential', patternId: 'p', risk: 'high',
  confidence: 0.9, status: 'open', lastSeenAt: '2026-05-21T00:00:00Z', createdAt: '2026-05-21T00:00:00Z', ...over,
});
const queued = (remediationAction: string, hours: number) => ({ remediationAction, remediationMetadata: { source: 'queued', queuedAt: ago(hours) } });
const ended = (remediationAction: string, commandStatus: string, over: object = {}) =>
  ({ remediationAction, remediationMetadata: { commandId: 'c1', commandStatus, completedAt: ago(1) }, ...over });
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

let server: ReturnType<typeof finding>[];
let remove: (ids: string[]) => Response;
const sent = () => fetchMock.mock.calls.filter(([url]) => url === '/sensitive-data/remediate').map(([, init]) => JSON.parse(String(init!.body)));
const row = (id: string) => screen.getAllByRole('row').find((r) => r.textContent!.includes(`/tmp/${id}.txt`))!;
const start = async (...rows: ReturnType<typeof finding>[]) => {
  server = rows;
  render(<FindingsTab />);
  await screen.findAllByText(`/tmp/${rows[0]!.id}.txt`);
};
const choose = (...ids: string[]) => {
  for (const id of ids) fireEvent.click(within(row(id)).getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: /^Remediate/ }));
};
const option = (name: RegExp) => within(screen.getByRole('dialog')).getByRole('button', { name });

beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }] }, preferencesUnread: false } as never);
  fetchMock.mockReset();
  remove = (ids) => json({ data: { queued: ids.map((findingId) => ({ findingId, commandId: 'c' })), failed: [], updated: ids.length } }, 202);
  fetchMock.mockImplementation(async (url, init) => (url === '/sensitive-data/remediate'
    ? remove(JSON.parse(String(init!.body)).findingIds)
    : json({ data: server, pagination: { page: 1, limit: 50, total: server.length, totalPages: 1 } })));
});
afterEach(() => { window.location.hash = ''; sessionStorage.clear(); });

describe('the state of a removal on its finding', () => {
  it('says what was asked for and since when while the device has not answered', async () => {
    await start(finding('f1', queued('secure_delete', 3)), finding('f2'));
    const line = within(row('f1')).getByText('Secure deletion: requested 3 hours ago, waiting for the device');
    expect(line).toHaveAttribute('title');
    expect(within(row('f1')).getByText('Open')).toBeInTheDocument();
    expect(within(row('f2')).queryByText(/requested/)).toBeNull();
  });

  it('shows one that Wisp asked for as well', async () => {
    await start(finding('f1', { remediationAction: 'encrypt', remediationMetadata: { source: 'ai_tool', queuedAt: ago(3) } }));
    expect(row('f1')).toHaveTextContent('Encryption: requested 3 hours ago, waiting for the device');
  });

  it('gives the reason of a failure in words', async () => {
    await start(finding('f1', ended('quarantine', 'failed')), finding('f2', ended('encrypt', 'timeout')));
    expect(row('f1')).toHaveTextContent('Quarantine: failed 1 hour ago. The device reported an error.');
    expect(row('f2')).toHaveTextContent('Encryption: failed 1 hour ago. The device did not finish in time.');
  });

  it('says what was done', async () => {
    await start(finding('f1', ended('encrypt', 'completed', { status: 'remediated' })));
    expect(row('f1')).toHaveTextContent('Encryption: done 1 hour ago');
  });

  it('draws no line for a decision that the status says already, or for a shape it does not know', async () => {
    await start(
      finding('f1', { status: 'accepted', remediationAction: 'accept_risk', remediationMetadata: { source: 'manual' } }),
      finding('f2', { remediationAction: 'encrypt', remediationMetadata: 'x' }),
    );
    expect(document.querySelector('[data-testid^="sensitive-removal-"]')).toBeNull();
  });
});

describe('asking again', () => {
  it('leaves out what waits for the same action, says how many, and sends the rest', async () => {
    await start(finding('f1', queued('quarantine', 1)), finding('f2'), finding('f3'));
    choose('f1', 'f2', 'f3');
    expect(option(/Quarantine/)).toHaveTextContent('1 selected finding already waits for this');
    fireEvent.click(option(/Quarantine/));
    fireEvent.click(option(/^Continue/));
    expect(screen.getByRole('dialog')).toHaveTextContent('1 finding is left out: it already waits for this action.');
    expect(screen.getByRole('dialog')).toHaveTextContent(/quarantine 2 findings\./);
    fireEvent.click(option(/^Confirm/));
    expect(await screen.findByTestId('remediation-result')).toHaveTextContent('Queued: 2 of 2');
    expect(sent()[0].findingIds).toEqual(['f2', 'f3']);
  });

  it('does not offer an action that every selected finding waits for, and offers the others', async () => {
    await start(finding('f1', queued('quarantine', 1)));
    choose('f1');
    expect(option(/Quarantine/)).toBeDisabled();
    expect(option(/Quarantine/)).toHaveTextContent('Every selected finding already waits for this');
    expect(option(/Encrypt/)).toBeEnabled();
  });

  it('offers it again after a failure, and when no answer came within the time a command waits', async () => {
    await start(finding('f1', ended('quarantine', 'failed')), finding('f2', queued('quarantine', 24 * 9)));
    expect(row('f2')).toHaveTextContent('Quarantine: requested 9 days ago, no answer from the device');
    choose('f1', 'f2');
    expect(option(/Quarantine/)).toBeEnabled();
    expect(option(/Quarantine/)).not.toHaveTextContent('waits');
  });

  /** f1 is queued; f2 is not, though the server writes the same on both. */
  const partly = async () => {
    remove = (ids) => {
      server = server.map((f) => ({ ...f, ...queued('quarantine', 0) }));
      return json({ data: { queued: [{ findingId: 'f1', commandId: 'c' }], failed: [{ findingId: 'f2', error: 'Device is offline' }], updated: ids.length } }, 202);
    };
    await start(finding('f1'), finding('f2'));
    choose('f1', 'f2');
    send();
    await screen.findByTestId('remediation-result');
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(row('f1')).toHaveTextContent('waiting for the device'));
  };
  const send = () => {
    fireEvent.click(option(/Quarantine/));
    fireEvent.click(option(/^Continue/));
    fireEvent.click(option(/^Confirm/));
  };

  it('does not take a finding that could not be queued for a waiting one', async () => {
    await partly();
    expect(row('f2')).toHaveTextContent('Quarantine: not queued. Device is offline');

    fireEvent.click(screen.getByRole('button', { name: /^Remediate/ }));
    expect(option(/Quarantine/)).toBeEnabled();
    send();
    await screen.findByTestId('remediation-result');
    expect(sent()[1].findingIds).toEqual(['f2']);
  });

  it('still knows it after the tab was left and opened again, until a newer request', async () => {
    await partly();
    cleanup();
    render(<FindingsTab />);
    await screen.findAllByText('/tmp/f1.txt');
    await waitFor(() => expect(row('f2')).toHaveTextContent('Quarantine: not queued. Device is offline'));
    cleanup();
    server = server.map((f) => (f.id === 'f2' ? { ...f, ...queued('quarantine', -0.001) } : f));
    render(<FindingsTab />);
    await screen.findAllByText('/tmp/f1.txt');
    await waitFor(() => expect(row('f2')).toHaveTextContent('waiting for the device'));
  });

  it('reads the list again when the answer was lost, because the files may be queued', async () => {
    remove = () => { server = server.map((f) => ({ ...f, ...queued('quarantine', 0) })); throw new Error('connection lost'); };
    await start(finding('f1'));
    choose('f1');
    send();
    await screen.findByText('connection lost');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(row('f1')).toHaveTextContent('waiting for the device'));
  });
});

describe('the state of a removal in the drawer of a scan', () => {
  it('says the same under a finding there as on the findings tab', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [] } as never);
    const found = [finding('f1', queued('secure_delete', 3)), finding('f2', ended('encrypt', 'failed')), finding('f3')];
    fetchMock.mockImplementation(async (url) => (url.startsWith('/sensitive-data/scans/')
      ? json({ data: { id: 'scan-1', orgId: 'o1', deviceId: 'dev-1', deviceName: 'pc', policyId: null, status: 'completed', startedAt: ago(5), completedAt: ago(4), createdAt: ago(5), summary: { findings: { total: 3 } } } })
      : json({ data: found, pagination: { page: 1, limit: 10, total: 3, totalPages: 1 } })));
    render(<ScanDrawer scanId="scan-1" onClose={vi.fn()} />);
    const item = async (id: string) => (await screen.findByText(`/tmp/${id}.txt`)).closest('li')!;
    expect(within(await item('f1')).getByText('Secure deletion: requested 3 hours ago, waiting for the device')).toBeInTheDocument();
    expect(within(await item('f2')).getByTestId('sensitive-removal-f2')).toHaveTextContent(/^Encryption: failed/);
    expect(within(await item('f3')).queryByTestId('sensitive-removal-f3')).toBeNull();
  });
});
