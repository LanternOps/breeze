/** What the device's page says after a script was sent: also that nobody knows whether it arrived (#14905). */
import '@/lib/i18n';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { navigateTo } from '@/lib/navigation';
import { executeScript } from '@/services/deviceActions';
import type { Device } from './deviceTypes';
import { useDeviceRecordActions } from './useDeviceRecordActions';

vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo: vi.fn(),
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', async (importOriginal) => ({ ...(await importOriginal<typeof import('../shared/Toast')>()), showToast }));
vi.mock('@/services/deviceActions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/deviceActions')>()),
  executeScript: vi.fn(),
}));
vi.mock('./ScriptPickerModal', () => ({
  default: ({ isOpen, onSelect }: { isOpen: boolean; onSelect: (script: { id: string; name: string }, runAs: 'system') => void }) => isOpen
    ? <button type="button" onClick={() => onSelect({ id: 'script-1', name: 'Cleanup' }, 'system')}>Choose Cleanup</button>
    : null,
}));

const device = {
  id: 'dev-1', hostname: 'edge-01', os: 'windows', status: 'online', orgId: 'org-1', orgName: 'Org', siteId: 's', siteName: 'HQ',
  agentVersion: '99.0.0', deviceRole: 'workstation', tags: [],
} as unknown as Device;

const onScriptQueued = vi.fn();
let actions: ReturnType<typeof useDeviceRecordActions>;
function Host() {
  actions = useDeviceRecordActions({ deviceId: 'dev-1', device, reload: vi.fn(), onRemoved: vi.fn(), onScriptQueued });
  return <>{actions.dialogs}</>;
}
const run = async (delivery?: string) => {
  vi.mocked(executeScript).mockResolvedValue({
    requestId: 'r1', status: 'queued', targets: [{ requestedDeviceId: 'dev-1', admission: 'admitted', executionId: 'run-1', delivery }],
  } as never);
  render(<Host />);
  await act(async () => { await actions.handleAction('run-script', device); });
  await act(async () => { (await screen.findByText('Choose Cleanup')).click(); });
  await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
  return showToast.mock.calls[0]![0] as { type: string; message: string; action?: { label: string; onClick: () => void } };
};

beforeEach(() => vi.clearAllMocks());

describe('Run script on the device page', () => {
  it('says that it is not known whether the script runs, after the connection broke, and where to look', async () => {
    const toast = await run('indeterminate');
    expect(toast.type).toBe('warning');
    expect(toast.message).toBe('The connection broke while the script was sent to edge-01. It is not known whether it runs there, and it is not sent again');
    expect(toast.action?.label).toBe('Open the list of runs');
    toast.action?.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/scripts/script-1/executions');
    // The run is there, so the page still opens it.
    expect(onScriptQueued).toHaveBeenCalledWith('run-1');
  });

  it('says that an offline device runs it when it is back in time', async () => {
    expect(await run('queued_offline')).toEqual({
      type: 'success', message: 'Script "Cleanup" queued for edge-01 — runs if the device reconnects before the run expires',
    });
  });

  it.each([['delivered'], [undefined]])('says queued for delivery %s', async (delivery) => {
    expect(await run(delivery)).toEqual({ type: 'success', message: 'Script "Cleanup" queued for edge-01' });
  });
});
