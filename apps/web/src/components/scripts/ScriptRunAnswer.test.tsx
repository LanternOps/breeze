import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScriptExecuteResult } from '@/lib/scriptExecute';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), getAmbientOrgId: () => null, fetchWithAuth, useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { useOrgStore } from '../../stores/orgStore';
import ScriptExecutionModal, { type Device } from './ScriptExecutionModal';
import type { Script } from './ScriptList';

const script: Script = {
  id: 'sc-1', name: 'Rotate token', language: 'powershell', category: 'Maintenance', osTypes: ['windows'],
  createdAt: '2026-08-13T00:00:00.000Z', updatedAt: '2026-08-13T00:00:00.000Z',
};
const device = (n: number, siteId = 's-1'): Device => ({ id: `d-${n}`, hostname: `ws-0${n}`, os: 'windows', status: 'online', siteId, siteName: 'HQ' });
const answer: ScriptExecuteResult = {
  requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  status: 'partially_queued',
  targets: [
    { requestedDeviceId: 'd-1', admission: 'admitted', executionId: 'e-1' },
    { requestedDeviceId: 'd-2', admission: 'suppressed', reasonCode: 'maintenance_suppressed' },
    { requestedDeviceId: 'd-3', admission: 'admitted', executionId: 'e-3' },
    { requestedDeviceId: 'd-4', admission: 'denied', reasonCode: 'site_access_denied' },
  ],
};

async function run(onExecute = vi.fn().mockResolvedValue(answer), devices = [1, 2, 3, 4].map((n) => device(n)), sites: { id: string; name: string; orgId?: string }[] = []) {
  render(<ScriptExecutionModal script={script} devices={devices} sites={sites} isOpen onClose={vi.fn()} onExecute={onExecute} />);
  fireEvent.click(screen.getByText('Select all'));
  fireEvent.click(screen.getByText('Execute'));
  fireEvent.click(await screen.findByText('Confirm Execute'));
  await screen.findByTestId('script-run-refused');
  return onExecute;
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchWithAuth.mockResolvedValue(new Response('{}'));
  useOrgStore.setState({ organizations: [] });
});

describe('the answer to a script run', () => {
  it('shows the refused devices first, each with its reason, and the queued ones as one closed line', async () => {
    await run();
    const refused = screen.getByTestId('script-run-refused');
    expect(within(refused).getByRole('heading')).toHaveTextContent('2 devices refused');
    expect(within(refused).getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      'ws-02SkippedSkipped: device is in a maintenance window',
      "ws-04RefusedYou don't have access to this device's site",
    ]);
    const queued = screen.getByTestId('script-run-queued');
    expect(refused.compareDocumentPosition(queued) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(queued).not.toHaveAttribute('open');
    expect(queued.querySelector('summary')).toHaveTextContent('2 devices queued');
    expect([...queued.querySelectorAll('li')].map((row) => row.textContent)).toEqual(['ws-01', 'ws-03']);
  });

  it('goes back to the choice with exactly the refused devices, and runs on those after the question', async () => {
    const onExecute = await run();
    fireEvent.click(screen.getByRole('button', { name: 'Run on the 2 refused devices again' }));
    expect(screen.queryByTestId('script-run-refused')).toBeNull();
    expect(screen.queryByText(/Some devices were admitted/)).toBeNull();
    expect(screen.getByTestId('run-target-mode-devices')).toHaveFocus();
    expect(onExecute).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Execute'));
    fireEvent.click(await screen.findByText('Confirm Execute'));
    await vi.waitFor(() => expect(onExecute).toHaveBeenCalledTimes(2));
    expect(onExecute.mock.calls[1]![1]).toEqual(['d-2', 'd-4']);
  });

  const sites = [{ id: 's-1', name: 'HQ', orgId: 'o-1' }, { id: 's-2', name: 'HQ', orgId: 'o-2' }];
  const organizations = [{ id: 'o-1', name: 'Acme' }, { id: 'o-2', name: 'Globex' }] as never;

  it('names each device with its customer when the run has more than one', async () => {
    useOrgStore.setState({ organizations });
    await run(undefined, [device(1), device(2), device(3), device(4, 's-2')], sites);
    expect(screen.getByText('ws-02 (Acme)')).toBeInTheDocument();
    expect(screen.getByText('ws-04 (Globex)')).toBeInTheDocument();
  });

  it('leaves the customer out when the run has one', async () => {
    useOrgStore.setState({ organizations });
    await run(undefined, undefined, sites);
    expect(screen.queryByText(/Acme/)).toBeNull();
  });
});
