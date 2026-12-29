import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeployToDeviceDialog from './DeployToDeviceDialog';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(), useAuthStore: { getState: () => ({ tokens: null }) } }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn(async () => 'soft'), loginPathWithNext: () => '/login' }));
const fetchMock = vi.mocked(fetchWithAuth);

const DEVICE = { id: '11111111-1111-4111-8111-111111111111', os: 'windows', orgId: '22222222-2222-4222-8222-222222222222' };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const pack = (id: string, name: string) => ({ id, name, vendor: `${name} Inc`, orgId: null });

const LIBRARY = [pack('win', 'WinTool'), pack('mac', 'MacTool'), pack('any', 'AnyTool'), pack('mgr', 'MgrTool'), pack('brew', 'BrewTool'), pack('old', 'OldFits')];
const VERSIONS: Record<string, unknown[]> = {
  win: [{ id: 'v-win', version: '2.0', isLatest: true, supportedOs: ['windows'] }],
  mac: [{ id: 'v-mac', version: '3.0', isLatest: true, supportedOs: null, fileType: 'pkg' }],
  any: [{ id: 'v-any', version: '1.0', isLatest: true, supportedOs: null }],
  // The latest one is for macOS only.
  old: [{ id: 'v-new', version: '9.0', isLatest: true, supportedOs: ['macos'] }, { id: 'v-old', version: '8.0', isLatest: false, supportedOs: ['windows'] }],
};
const METHODS: Record<string, unknown[]> = {
  mgr: [{ id: 'm-1', platform: 'windows', kind: 'winget', packageId: 'X.Y', enabled: true }],
  brew: [{ id: 'm-2', platform: 'macos', kind: 'homebrew_cask', packageId: 'xy', enabled: true }],
};
let list: (params: URLSearchParams) => Response;
let created: () => Response | Promise<Response>;

beforeEach(() => {
  vi.clearAllMocks();
  list = () => reply({ data: LIBRARY, pagination: { total: LIBRARY.length } });
  created = () => reply({ data: { id: 'dep-1', status: 'pending' }, deployments: [{ id: 'dep-1' }] }, 201);
  fetchMock.mockImplementation(async (input) => {
    const [path, query] = String(input).split('?');
    if (path === '/software/deployments') return created();
    if (path === '/software/catalog') return list(new URLSearchParams(query));
    const [, id, what] = /^\/software\/catalog\/(\w+)\/(versions|install-methods)$/.exec(path!)!;
    return reply({ data: (what === 'versions' ? VERSIONS : METHODS)[id!] ?? [] });
  });
});

const open = (props: Partial<Parameters<typeof DeployToDeviceDialog>[0]> = {}) => {
  const onClose = vi.fn();
  const onDeployed = vi.fn();
  render(<DeployToDeviceDialog device={DEVICE} deviceName="edge-01" onClose={onClose} onDeployed={onDeployed} {...props} />);
  return { onClose, onDeployed };
};
const pick = async (name: RegExp) => fireEvent.click(await screen.findByRole('radio', { name }));
const submit = () => fireEvent.click(screen.getByTestId('deploy-to-device-submit'));
const sent = () => fetchMock.mock.calls.filter(([path]) => path === '/software/deployments')
  .map(([, init]) => ({ orgId: init?.orgIdOverride, body: JSON.parse(String(init?.body)) as Record<string, unknown> }));

describe('DeployToDeviceDialog', () => {
  it('offers only what fits the system of the device, says how many it left out, and chooses nothing itself', async () => {
    open();
    await screen.findByRole('radio', { name: /WinTool/ });
    expect(screen.getAllByRole('radio').map((radio) => radio.closest('label')!.querySelector('.font-semibold')!.textContent))
      .toEqual(['WinTool', 'AnyTool', 'MgrTool', 'OldFits']);
    expect(screen.getByTestId('deploy-to-device-hidden')).toHaveTextContent('2 packages are not shown');
    expect(screen.getByTestId('deploy-to-device-submit')).toBeDisabled();
    // The version that fits, not the latest one.
    expect(screen.getByRole('radio', { name: /OldFits/ }).closest('label')).toHaveTextContent('8.0');
  });

  it("sends the wizard's request with its defaults, in the organization of the device", async () => {
    const { onClose, onDeployed } = open();
    await pick(/WinTool/);
    expect(screen.getByTestId('deploy-to-device-summary')).toHaveTextContent('WinTool 2.0 will be installed on edge-01.');
    submit();
    submit();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onDeployed).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual([{
      orgId: DEVICE.orgId,
      body: { name: 'WinTool 2.0', softwareVersionId: 'v-win', deploymentType: 'install', targetType: 'devices', targetIds: [DEVICE.id], scheduleType: 'immediate' },
    }]);
    // Every read asked for that organization too.
    expect(fetchMock.mock.calls.every(([, init]) => init?.orgIdOverride === DEVICE.orgId)).toBe(true);
    const toast = vi.mocked(showToast).mock.calls.at(-1)![0];
    expect(toast).toMatchObject({ type: 'success', action: { label: 'View deployment' } });
    toast.action!.onClick();
    expect(navigateTo).toHaveBeenCalledWith(`/software#deployment=dep-1&org=${DEVICE.orgId}`);
  });

  it('deploys a package-manager package by its id', async () => {
    open();
    await pick(/MgrTool/);
    submit();
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]!.body).toMatchObject({ catalogId: 'mgr', versionMode: 'latest', name: 'MgrTool latest' });
    expect(sent()[0]!.body).not.toHaveProperty('softwareVersionId');
  });

  it.each([
    ['a refusal', () => reply({ error: 'No permission for this device' }, 403), 'No permission for this device'],
    ['a deployment that failed at once', () => reply({ data: { id: 'd', status: 'failed', message: 'Organization not mapped' } }), 'Organization not mapped'],
  ])('stays open after %s and says why', async (_name, answer, text) => {
    created = answer;
    const { onClose, onDeployed } = open();
    await pick(/WinTool/);
    submit();
    expect(await screen.findByTestId('deploy-to-device-error')).toHaveTextContent(text);
    expect(onClose).not.toHaveBeenCalled();
    expect(onDeployed).not.toHaveBeenCalled();
    expect(screen.getByTestId('deploy-to-device-submit')).toBeEnabled();
  });

  it('searches a large library on the server and keeps the package chosen before', async () => {
    list = (params) => params.get('search') === 'any'
      ? reply({ data: [LIBRARY[2]], pagination: { total: 1 } })
      : reply({ data: [LIBRARY[0]], pagination: { total: 120 } });
    open();
    await pick(/WinTool/);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'any' } });
    await screen.findByRole('radio', { name: /AnyTool/ });
    expect(screen.queryByRole('radio', { name: /WinTool/ })).toBeNull();
    expect(screen.getByTestId('deploy-to-device-summary')).toHaveTextContent('WinTool 2.0');
    expect(fetchMock).toHaveBeenCalledWith('/software/catalog?search=any', expect.objectContaining({ orgIdOverride: DEVICE.orgId }));
  });

  it('tells a failed read from an empty library, and reads again', async () => {
    const works = list;
    list = () => reply({ error: 'down' }, 500);
    open();
    const failed = await screen.findByTestId('deploy-to-device-load-error');
    list = works;
    fireEvent.click(within(failed).getByRole('button'));
    expect(await screen.findByRole('radio', { name: /WinTool/ })).toBeInTheDocument();
  });

  it('links to the wizard with the device and its organization', () => {
    open();
    expect(screen.getByTestId('deploy-to-device-advanced')).toHaveAttribute('href', `/software#deploy=${DEVICE.id}&org=${DEVICE.orgId}`);
  });

  it('on the Software page the link moves the hash itself and the window closes', () => {
    window.history.replaceState(null, '', '/software');
    try {
      const { onClose } = open();
      expect(fireEvent.click(screen.getByTestId('deploy-to-device-advanced'))).toBe(false);
      expect(window.location.hash).toBe(`#deploy=${DEVICE.id}&org=${DEVICE.orgId}`);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });
});
