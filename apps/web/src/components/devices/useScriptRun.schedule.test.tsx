/** **Schedule…** of the run dialog on a list of devices (#15666), with the real picker and the real hand-off. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { FLOW_PREFILL_STORAGE_PREFIX, flowPrefillKeyOf, readFlowPrefill, readListSelection } from '@/lib/flowPrefill';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useFeaturesStore } from '@/stores/featuresStore';
import { useOrgStore } from '@/stores/orgStore';
import { useScriptRun, type ScriptTarget } from './useScriptRun';

vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo: vi.fn(),
}));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
const fetchMock = vi.mocked(fetchWithAuth);
const navigateMock = vi.mocked(navigateTo);

const SCRIPT = { id: 's1', name: 'Cleanup', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'system', orgId: null };
const ASKING = {
  ...SCRIPT, id: 's2', name: 'Trim logs', runAs: 'user',
  parameters: [{ name: 'days', type: 'number', defaultValue: '7', required: true }],
};
const device = (id: string, over: Partial<ScriptTarget> = {}): ScriptTarget =>
  ({ id, hostname: `pc-${id}`, os: 'linux', orgId: 'org-b', siteId: 'site-1', ...over });
/** As the lists hand over a device that they resolved and never showed. */
const unseen = (id: string, orgId = ''): ScriptTarget => ({ id, hostname: id, os: '' as ScriptTarget['os'], orgId });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
/** The organization of each device, as the API has it. */
let owners: Record<string, string>;
let deviceRead: (url: string) => Promise<Response>;
const serveDevice = async (url: string) => {
  const [path, search] = url.split('?');
  if (path === '/devices/options') {
    const asked = new URLSearchParams(search);
    const rows = asked.get('includeIds')!.split(',').filter((id) => owners[id] === asked.get('orgId'));
    return json({ data: rows.map((id) => ({ id, hostname: `pc-${id}`, displayName: null, siteId: 'site-1' })) });
  }
  const id = path!.replace('/devices/', '');
  return owners[id] ? json({ id, orgId: owners[id], siteId: 'site-1' }) : json({ error: 'Not found' }, 404);
};
const urls = (part: string) => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes(part));
/** What reads devices; the picker's own reads are of scripts. */
const deviceReads = () => urls('/devices/');
const slots = () => Object.keys(sessionStorage).filter((slot) => slot.startsWith(FLOW_PREFILL_STORAGE_PREFIX));
const keyOf = (call = 0) => flowPrefillKeyOf(navigateMock.mock.calls[call]![0].split('#')[1]!)!;
const stored = () => readFlowPrefill(keyOf(), 'user-1')!.prefill;
const nothingOpened = () => {
  expect(slots()).toEqual([]);
  expect(navigateMock).not.toHaveBeenCalled();
  expect(urls('/execute')).toEqual([]);
};

const grant = (...names: string[]) => useAuthStore.setState({
  user: {
    id: 'user-1', email: 'u@example.test', name: 'U', canManagePartnerWide: true,
    permissions: names.map((name) => ({ resource: name.split(':')[0], action: name.split(':')[1] })),
  },
} as never);
const flows = (enabled: boolean) =>
  useFeaturesStore.setState((s) => ({ features: { ...s.features, flows: enabled }, loaded: true, load: async () => {} }));

type HostProps = Partial<Parameters<typeof useScriptRun>[0]> & { devices?: ScriptTarget[] };
const setBusy = vi.fn();
function Host({ devices = [device('d1'), device('d2')], ...options }: HostProps) {
  const run = useScriptRun({ scopeKey: 'a', busy: false, setBusy, ...options });
  return <><button type="button" onClick={() => run.open(devices)}>Open</button>{run.dialogs}</>;
}
const scheduleButton = (id = 's1') => screen.findByTestId(`script-picker-schedule-${id}`);
async function pressSchedule(id = 's1') {
  const button = await scheduleButton(id);
  await act(async () => { fireEvent.click(button); });
}
const openPicker = () => fireEvent.click(screen.getByText('Open'));
const picker = () => screen.queryByRole('dialog');

beforeEach(() => {
  sessionStorage.clear();
  setBusy.mockReset();
  owners = {};
  deviceRead = serveDevice;
  fetchMock.mockReset().mockImplementation(async (url: string) => {
    if (url.includes('/execute')) return json({ targets: [] }, 201);
    if (url.startsWith('/scripts')) return json({ data: [SCRIPT, ASKING] });
    return deviceRead(url);
  });
  navigateMock.mockReset().mockResolvedValue('soft');
  window.history.replaceState(null, '', '/devices#q=os%3Alinux&class=agent');
  useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false } as never);
  grant('scripts:execute', 'automations:read', 'automations:write');
  flows(true);
});
afterEach(() => vi.restoreAllMocks());

describe('useScriptRun: Schedule…', () => {
  it('Schedule… stores the ticked devices and opens the editor; no script is sent', async () => {
    render(<Host />);
    openPicker();
    await pressSchedule();
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(navigateMock.mock.calls[0]![0]).toMatch(/^\/flows\/new#from=@[0-9a-f]{32}$/);
    expect(stored()).toEqual({
      // The one of the devices; the header stands on another.
      owner: { scope: 'organization', orgId: 'org-b' },
      script: { id: 's1', name: 'Cleanup' },
      target: { type: 'devices', items: [{ id: 'd1', name: 'pc-d1' }, { id: 'd2', name: 'pc-d2' }] },
      siteId: 'site-1',
      flowName: 'Cleanup on 2 devices',
      from: '/devices#q=os%3Alinux&class=agent',
    });
    expect(urls('/execute')).toEqual([]);
    expect(deviceReads()).toEqual([]);
    // Back must not show the dialog again, and nothing was asked.
    await waitFor(() => expect(picker()).toBeNull());
    expect(screen.queryByTestId('confirm-fleet-action')).toBeNull();
  });

  it.each([
    ['Leave them out of the schedule', ['d1']],
    ['Keep them', ['d1', 'd2']],
  ])('a device whose system the script does not support: %s', async (answer, ids) => {
    render(<Host devices={[device('d1'), device('d2', { os: 'macos' })]} />);
    openPicker();
    await pressSchedule();
    nothingOpened();
    expect(screen.getByTestId('script-schedule-systems')).toHaveTextContent('pc-d2');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: answer })); });
    expect(stored().target.items.map(({ id }) => id)).toEqual(ids);
  });

  it('a click on a row asks and runs as before', async () => {
    render(<Host />);
    openPicker();
    fireEvent.click(await screen.findByTestId('script-picker-row-s1'));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));
    await waitFor(() => expect(urls('/execute')).toEqual(['/scripts/s1/execute']));
    const [, init] = fetchMock.mock.calls.find(([url]) => String(url).includes('/execute'))!;
    expect(JSON.parse(String(init!.body))).toEqual({ deviceIds: ['d1', 'd2'], runAs: 'system' });
    expect(slots()).toEqual([]);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('hands over the values of the parameter step and an identity that is not the saved one', async () => {
    grant('scripts:execute', 'scripts:write', 'automations:read', 'automations:write'); // choosing an identity needs scripts:write
    render(<Host />);
    openPicker();
    await pressSchedule('s2');
    nothingOpened();
    fireEvent.change(screen.getByTestId('script-param-run-as'), { target: { value: 'system' } });
    await act(async () => { fireEvent.click(screen.getByTestId('script-picker-schedule')); });
    expect(stored()).toMatchObject({ script: { id: 's2' }, parameters: { days: 7 }, runAs: 'system' });
  });

  it('names a device by its display name, and one that no page showed by what the API says', async () => {
    owners = { d1: 'org-b', d2: 'org-b' };
    render(<Host devices={[device('d1', { displayName: 'Front desk' }), unseen('d2')]} />);
    openPicker();
    await pressSchedule();
    expect(stored().target.items).toEqual([{ id: 'd1', name: 'Front desk' }, { id: 'd2', name: 'pc-d2' }]);
  });

  it('devices of two organizations: disabled, with the reason', async () => {
    render(<Host devices={[device('d1'), device('d2', { orgId: 'org-c' })]} />);
    openPicker();
    const button = await scheduleButton();
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/A schedule belongs to one organization/);
    expect(screen.getByTestId('script-picker-row-s1')).toBeEnabled();
  });

  it('without the right to change automations: disabled, with the reason, and running stays', async () => {
    grant('scripts:execute', 'automations:read');
    render(<Host />);
    openPicker();
    expect(await scheduleButton()).toBeDisabled();
    expect(screen.getByText('Scheduling needs the permission to change automations.')).toBeInTheDocument();
    expect(screen.getByTestId('script-picker-row-s1')).toBeEnabled();
  });

  it('while flows are off there is no button and the dialog is as before', async () => {
    flows(false);
    render(<Host />);
    openPicker();
    await screen.findByTestId('script-picker-row-s1');
    expect(screen.queryAllByTestId(/^script-picker-schedule/)).toEqual([]);
  });

  describe('all matching devices of several pages: 150, of which 100 were never shown', () => {
    const shown = Array.from({ length: 50 }, (_, i) => device(`d${i}`));
    const ids = Array.from({ length: 100 }, (_, i) => `d${i + 50}`);

    it.each([
      ['of every organization', ''],
      // The list says one organization, but nobody has seen these devices in it.
      ['of one organization', 'org-b'],
    ])('a device never shown: the organization is read on the press (a list %s)', async (_what, listed) => {
      owners = Object.fromEntries(ids.map((id) => [id, 'org-b']));
      render(<Host devices={[...shown, ...ids.map((id) => unseen(id, listed))]} />);
      openPicker();
      await scheduleButton();
      expect(deviceReads()).toEqual([]);
      await pressSchedule();
      await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1));
      expect(stored().owner).toEqual({ scope: 'organization', orgId: 'org-b' });
      expect(stored().target.items.map(({ id }) => id)).toEqual([...shown.map(({ id }) => id), ...ids]);
      expect(stored().target.items.at(-1)).toEqual({ id: 'd149', name: 'pc-d149' });
      const [read] = deviceReads();
      expect(deviceReads()).toHaveLength(1);
      expect(new URLSearchParams(read!.split('?')[1]).get('orgId')).toBe('org-b');
      expect(new URLSearchParams(read!.split('?')[1]).get('includeIds')!.split(',')).toEqual(ids);
    });

    it.each([['of every organization', ''], ['of one organization', 'org-b']])(
      'one of them in another organization: nothing opens and the dialog says so (a list %s)', async (_what, listed) => {
        owners = { ...Object.fromEntries(ids.map((id) => [id, 'org-b'])), d120: 'org-c' };
        render(<Host devices={[...shown, ...ids.map((id) => unseen(id, listed))]} />);
        openPicker();
        await pressSchedule();
        expect(await screen.findByText(/^Some devices belong to another organization/)).toBeInTheDocument();
        nothingOpened();
        expect(picker()).not.toBeNull();
        expect(screen.getByTestId('script-picker-row-s1')).toBeEnabled();
      });
  });

  it('a failed read keeps the dialog open and says so; the next press works', async () => {
    owners = { d1: 'org-b' };
    deviceRead = async () => json({}, 500);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<Host devices={[unseen('d1')]} />);
    openPicker();
    await pressSchedule();
    expect(await screen.findByText('The organization of the devices could not be read. Try again.')).toBeInTheDocument();
    nothingOpened();
    deviceRead = serveDevice;
    await pressSchedule();
    await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1));
    expect(stored().owner).toEqual({ scope: 'organization', orgId: 'org-b' });
  });

  describe('while the organization is read', () => {
    let answerRead: () => void;
    beforeEach(() => {
      owners = { d1: 'org-b' };
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      answerRead = release;
      deviceRead = async (url) => { await gate; return serveDevice(url); };
    });
    const settle = async () => {
      await act(async () => {
        answerRead();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    };

    it('says so, starts nothing else, and Schedule… does not set the page\'s busy flag', async () => {
      render(<Host devices={[unseen('d1')]} />);
      openPicker();
      await pressSchedule();
      expect(within(screen.getByTestId('script-picker-notices')).getByText('Reading the organization of the devices…')).toBeInTheDocument();
      expect(screen.getByTestId('script-picker-row-s1')).toBeDisabled();
      await pressSchedule();
      await settle();
      expect(navigateMock).toHaveBeenCalledTimes(1);
      expect(slots()).toHaveLength(1);
      expect(setBusy).not.toHaveBeenCalled();
    });

    it.each<[string, (rerender: (ui: React.ReactElement) => void) => void]>([
      ['the scope changes', (rerender) => rerender(<Host devices={[unseen('d1')]} scopeKey="b" />)],
      ['the dialog is closed', () => fireEvent.click(screen.getByText('Cancel'))],
      ['the right to run scripts is taken away', () => act(() => grant('automations:read', 'automations:write'))],
      ['the page no longer has the devices', (rerender) => rerender(<Host devices={[unseen('d1')]} canAct={() => false} />)],
    ])('%s: nothing opens', async (_what, change) => {
      const { rerender } = render(<Host devices={[unseen('d1')]} />);
      openPicker();
      await pressSchedule();
      change(rerender);
      await settle();
      nothingOpened();
      expect(picker()).toBeNull();
    });

    it('the page is left: nothing opens', async () => {
      const { unmount } = render(<Host devices={[unseen('d1')]} />);
      openPicker();
      await pressSchedule();
      unmount();
      await settle();
      nothingOpened();
    });

    it('closed and opened again on the same devices: the earlier press does not count for the new dialog', async () => {
      const same = [unseen('d1')];
      render(<Host devices={same} />);
      openPicker();
      await pressSchedule();
      fireEvent.click(screen.getByText('Cancel'));
      openPicker();
      await scheduleButton();
      await settle();
      nothingOpened();
      expect(picker()).not.toBeNull();
      await pressSchedule();
      await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1));
    });
  });

  it('a page that no longer has the devices: the dialog closes as for a run, and nothing opens', async () => {
    const { rerender } = render(<Host />);
    openPicker();
    await scheduleButton();
    rerender(<Host canAct={() => false} />);
    await pressSchedule();
    nothingOpened();
    expect(picker()).toBeNull();
  });

  it('unsaved work elsewhere on the page and the person stays: the dialog is as it was', async () => {
    navigateMock.mockResolvedValue('stayed');
    render(<Host />);
    openPicker();
    await pressSchedule();
    expect(slots()).toEqual([]);
    expect(picker()).not.toBeNull();
  });

  it('passes on what the list wants back, and gives it the key before the page is left', async () => {
    const leaving = {
      selection: vi.fn(() => ({ ticks: ['d1', 'd2'] })),
      keepKey: vi.fn((_key: string) => expect(navigateMock).not.toHaveBeenCalled()),
    };
    render(<Host leaving={leaving} />);
    openPicker();
    await scheduleButton();
    expect(leaving.selection).not.toHaveBeenCalled();
    await pressSchedule();
    expect(leaving.keepKey).toHaveBeenCalledExactlyOnceWith(keyOf());
    expect(readListSelection(keyOf(), 'user-1')).toEqual({ ticks: ['d1', 'd2'] });
  });

  it('a list that cannot give its selection loses the ticks and not the button', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<Host leaving={{ selection: () => { throw new Error('no snapshot'); }, keepKey: vi.fn() }} />);
    openPicker();
    await pressSchedule();
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(readListSelection(keyOf(), 'user-1')).toBeNull();
    expect(warn).toHaveBeenCalled();
  });
});
