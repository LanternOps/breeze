/** Back from the flow editor shows the Devices list with its ticks (#15675). The real list, dialog and storage; only the network and the navigation are replaced. */
import '@/lib/i18n';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dropFlowPrefill, flowPrefillKeyOf, putFlowPrefill, readFlowPrefill, readListSelection, updateFlowPrefill } from '@/lib/flowPrefill';
import { LIST_SELECTION_MAX_CHARS, returnAddress } from '@/lib/listReturn';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useFeaturesStore } from '@/stores/featuresStore';
import { useOrgStore } from '@/stores/orgStore';
import { json, serveDeviceList, summary, uuid } from './list/deviceListTestKit';
import DevicesPage, { PinnedDeviceList } from './DevicesPage';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo: vi.fn(async () => 'soft'),
}));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('@/hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: vi.fn() }) }));
vi.mock('./DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({ onListFiltersChange }: { onListFiltersChange: (next: { search: string }) => void }) => (
    <button type="button" data-testid="search-other" onClick={() => onListFiltersChange({ search: 'other' })}>search</button>
  ),
}));

const ORG = uuid(900);
const OTHER = uuid(901);
const LIST = 'devices-list-v2';
const SCRIPT = { id: 's1', name: 'Cleanup', language: 'powershell', category: 'General', osTypes: ['windows'], runAs: 'system', orgId: null };
const device = (n: number) => summary(n, { orgId: ORG });
const START = '/devices#q=host&size=10';

const signIn = (id: string) => useAuthStore.setState({ user: { id, permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: true } } as never);
const header = (org: string) => useOrgStore.setState({ currentOrgId: org, allOrgs: false, organizations: [{ id: ORG, name: 'Acme' }, { id: OTHER, name: 'Globex' }], organizationsLoaded: true, error: null } as never);

beforeEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.mocked(navigateTo).mockReset().mockResolvedValue('soft');
  window.history.replaceState(null, '', START);
  serveDeviceList(
    vi.mocked(fetchWithAuth) as never,
    (q) => ({ rows: q.page === 1 ? Array.from({ length: 10 }, (_, i) => device(i + 1)) : [device(11), device(12)], total: 12 }),
    (url) => json({ data: url.startsWith('/scripts') ? [SCRIPT] : [] }),
  );
  header(ORG);
  signIn('user-1');
  useFeaturesStore.setState((s) => ({ features: { ...s.features, flows: true }, loaded: true, load: async () => {} }));
});

const box = (n: number) => screen.findByTestId(`${LIST}-table-select-agent:${uuid(n)}`);
const tick = async (n: number) => { fireEvent.click(await box(n)); };
const count = () => screen.queryByTestId(`${LIST}-bulk-count`)?.textContent ?? null;
const address = () => window.location.pathname + window.location.hash;
const runScript = async () => { await act(async () => { fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-run-script`)); }); };
const schedule = async () => {
  await runScript();
  const button = await screen.findByTestId('script-picker-schedule-s1');
  await act(async () => { fireEvent.click(button); });
};
/** Schedule… for one device from its own menu. */
const scheduleByMenu = async (n: number) => {
  await box(n);
  fireEvent.click(screen.getAllByTestId(`${LIST}-menu-agent:${uuid(n)}`)[0]!); // the table's; the phone card has one too
  const item = await screen.findByTestId(`${LIST}-action-run-script-agent:${uuid(n)}`);
  await act(async () => { fireEvent.click(item); });
  const button = await screen.findByTestId('script-picker-schedule-s1');
  await act(async () => { fireEvent.click(button); });
};
/** The page goes and comes back with the address it left: what Back does. */
const back = async (to = address().replace('&page=2', '')) => {
  cleanup();
  window.history.replaceState(null, '', to);
  render(<DevicesPage />);
  await box(1);
};
/** Two devices of page 1 and one of page 2, then Schedule…. The key of the stored choice. */
const scheduleThree = async () => {
  render(<DevicesPage />);
  await tick(2);
  await tick(1);
  fireEvent.click(screen.getByTestId(`${LIST}-pager-page-2`));
  await tick(11);
  await schedule();
  await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
  return flowPrefillKeyOf(String(vi.mocked(navigateTo).mock.calls[0]![0]).split('#')[1]!)!;
};

describe('Back from the flow editor', () => {
  it('three ticks, Schedule…, Back: three ticks and no dialog, and the next action takes those devices', async () => {
    const key = await scheduleThree();
    expect(flowPrefillKeyOf(window.location.hash)).toBe(key);
    expect(window.location.hash).toContain('q=host');
    // The way back of the entry itself holds no key.
    expect(readFlowPrefill(key, 'user-1')!.prefill.from).not.toContain('from=');
    cleanup();
    render(<DevicesPage />);
    // The address names page 2, whose rows are drawn; two of the ticks are on page 1, not read now.
    await waitFor(() => expect(count()).toBe('3 selected'));
    expect(await box(11)).toBeChecked();
    expect(screen.queryByTestId('script-picker-row-s1')).toBeNull();
    vi.mocked(navigateTo).mockClear();
    await schedule();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const next = flowPrefillKeyOf(String(vi.mocked(navigateTo).mock.calls[0]![0]).split('#')[1]!)!;
    expect(next).not.toBe(key);
    expect(readFlowPrefill(next, 'user-1')!.prefill.target.items.map((d) => d.id)).toEqual([uuid(2), uuid(1), uuid(11)]);
    expect(flowPrefillKeyOf(window.location.hash)).toBe(next);
  });

  it('"all matching" comes back as that, without the devices taken out', async () => {
    render(<DevicesPage />);
    await box(1);
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    await tick(3);
    // One device by its own menu: the ticks of the list are what comes back.
    await scheduleByMenu(3);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    await back();
    await waitFor(() => expect(count()).toContain('11'));
    expect(await box(3)).not.toBeChecked();
    expect(await box(1)).toBeChecked();
  });

  it('ticks that the person cleared stay cleared after a refresh and a reload', async () => {
    await scheduleThree();
    await back();
    await waitFor(() => expect(count()).toBe('3 selected'));
    fireEvent.click(screen.getByTestId(`${LIST}-bulk-clear`));
    expect(address()).not.toContain('from=');
    fireEvent.click(screen.getByTestId('devices-page-refresh'));
    await box(1);
    await act(async () => {});
    expect(count()).toBeNull();
    await back();
    expect(count()).toBeNull();
  });

  it('a refresh of the list keeps them, and ticks nothing that was unticked since', async () => {
    await scheduleThree();
    await back();
    await waitFor(() => expect(count()).toBe('3 selected'));
    fireEvent.click(screen.getByTestId('devices-page-refresh'));
    await box(1);
    await act(async () => {});
    expect(count()).toBe('3 selected');
    await tick(1);
    await waitFor(() => expect(count()).toBe('2 selected'));
    fireEvent.click(screen.getByTestId('devices-page-refresh'));
    expect(await box(1)).not.toBeChecked();
    await act(async () => {});
    expect(count()).toBe('2 selected');
    expect(address()).not.toContain('from=');
  });

  it('another search shows none of them', async () => {
    await scheduleThree();
    await back(address().replace('&page=2', '').replace('q=host', 'q=other'));
    await act(async () => {});
    expect(count()).toBeNull();
  });

  it('another organization in the header shows none of them', async () => {
    await scheduleThree();
    header(OTHER);
    await back();
    await act(async () => {});
    expect(count()).toBeNull();
  });

  it.each([
    ['is gone, as after a save', (key: string) => dropFlowPrefill(key)],
    ["is another person's", () => signIn('user-2')],
  ])('the entry %s: no ticks, the key leaves the address, nothing is said', async (_what, change) => {
    const key = await scheduleThree();
    change(key);
    await back();
    await waitFor(() => expect(address()).not.toContain('from='));
    expect(address()).toContain('q=host');
    expect(count()).toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    await tick(4);
    expect(count()).toBe('1 selected');
  });

  describe("the editor's link, after the ticks were changed on the list", () => {
    /** Forward, and the link at the top of the editor. */
    const link = (key: string) => back(returnAddress(readFlowPrefill(key, 'user-1')!.prefill.from, key).replace('&page=2', ''));

    it.each([
      ['cleared', () => fireEvent.click(screen.getByTestId(`${LIST}-bulk-clear`))],
      ['one taken out', () => tick(1)],
    ])('%s: none of the old ticks, and the choice and the draft stay', async (_what, change) => {
      const key = await scheduleThree();
      const draft = { text: '{"name":"Weekly"}', owner: null, edited: true };
      updateFlowPrefill(key, 'user-1', { draft });
      await back();
      await waitFor(() => expect(count()).toBe('3 selected'));
      await change();
      expect(readListSelection(key, 'user-1')).toBeNull();
      expect(readFlowPrefill(key, 'user-1')).toMatchObject({ draft, prefill: { script: { id: 's1' } } });
      await link(key);
      await waitFor(() => expect(address()).not.toContain('from='));
      expect(count()).toBeNull();
    });

    it('not changed: the ticks are there again', async () => {
      const key = await scheduleThree();
      await back();
      await waitFor(() => expect(count()).toBe('3 selected'));
      await link(key);
      await waitFor(() => expect(count()).toBe('3 selected'));
    });

    it('Forward alone changes nothing: the list that is still on screen drops no ticks', async () => {
      const key = await scheduleThree();
      await back();
      await waitFor(() => expect(count()).toBe('3 selected'));
      await act(async () => {
        window.history.replaceState(null, '', `/flows/new#from=@${key}`);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      expect(readListSelection(key, 'user-1')).not.toBeNull();
    });
  });

  describe('ticks that wait for their filter', () => {
    const goTo = (to: string) => act(async () => {
      window.history.replaceState(null, '', to);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    /** The rows under the first filter are there, and what waits for them had its turn. */
    const rowsAgain = async (before: number) => {
      const asked = () => vi.mocked(fetchWithAuth).mock.calls.slice(before).filter(([url, init]) => String(url).startsWith('/devices/query') && String(init?.body).includes('host'));
      await waitFor(() => expect(asked().length).toBeGreaterThan(0));
      await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    };
    const waitingUnderOther = async () => {
      const key = await scheduleThree();
      await back(address().replace('&page=2', '').replace('q=host', 'q=other'));
      await act(async () => {});
      expect(count()).toBeNull();
      return key;
    };

    it('come back when the address has their filter again', async () => {
      const key = await waitingUnderOther();
      await goTo(`${START}&from=@${key}`);
      await waitFor(() => expect(count()).toBe('3 selected'));
    });

    it('do not when the address has no key any more', async () => {
      await waitingUnderOther();
      const before = vi.mocked(fetchWithAuth).mock.calls.length;
      await goTo(START);
      await rowsAgain(before);
      expect(count()).toBeNull();
    });

    it('do not when another person signed in', async () => {
      const key = await waitingUnderOther();
      await act(async () => signIn('user-2'));
      expect(address()).not.toContain('from=');
      const before = vi.mocked(fetchWithAuth).mock.calls.length;
      await goTo(`${START}&from=@${key}`);
      await rowsAgain(before);
      expect(count()).toBeNull();
    });
  });

  it('the address of the next page is not touched while this list is still on screen', async () => {
    const key = await scheduleThree();
    await back();
    await waitFor(() => expect(count()).toBe('3 selected'));
    // Forward: the address is the editor's before the list goes.
    await act(async () => {
      window.history.replaceState(null, '', `/flows/new#from=@${key}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(address()).toBe(`/flows/new#from=@${key}`);
  });
});

describe('a selection that cannot be stored', () => {
  it('opens the editor without the ticks', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const real = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, slot: string, text: string) {
      // Room for a choice, not for a list of rows.
      if (this === window.sessionStorage && text.length > 3000) throw new DOMException('full', 'QuotaExceededError');
      real.call(this, slot, text);
    });
    const key = await scheduleThree();
    expect(readFlowPrefill(key, 'user-1')!.prefill.target.items).toHaveLength(3);
    expect(readListSelection(key, 'user-1')).toBeNull();
    expect(address()).not.toContain('from=');
  });

  it('costs no other choice its place', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const open = putFlowPrefill({
      owner: { scope: 'partner' }, script: { id: 'x', name: 'X' }, parameters: { text: 'y'.repeat(3000) }, target: { type: 'devices', items: [] }, flowName: 'Open', from: '/devices',
    }, { userId: 'user-1' });
    const real = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, slot: string, text: string) {
      const others = Object.keys(this).filter((k) => k !== slot).reduce((sum, k) => sum + this.getItem(k)!.length, 0);
      if (this === window.sessionStorage && others + text.length > 5000) throw new DOMException('full', 'QuotaExceededError');
      real.call(this, slot, text);
    });
    const key = await scheduleThree();
    expect(readFlowPrefill(open, 'user-1')!.prefill.flowName).toBe('Open');
    expect(readFlowPrefill(key, 'user-1')!.prefill.target.items).toHaveLength(3);
    expect(address()).not.toContain('from=');
  });

  it('the limit leaves room for 500 rows', () => {
    const ticked = { row: device(1), facts: { class: 'agent', status: 'online', orgId: ORG, siteId: uuid(5), decommissioned: false } };
    expect(JSON.stringify(ticked).length * 500).toBeLessThan(LIST_SELECTION_MAX_CHARS / 2);
  });
});

describe('without the way back', () => {
  it('without a key in the address nothing is read or written', async () => {
    const get = vi.spyOn(Storage.prototype, 'getItem');
    render(<DevicesPage />);
    await tick(1);
    expect(count()).toBe('1 selected');
    expect(address()).not.toContain('from=');
    expect(get.mock.calls.filter(([slot]) => slot.startsWith('breeze.flowPrefill.'))).toEqual([]);
  });

  it('one device by its menu, with nothing ticked, leaves no key', async () => {
    render(<DevicesPage />);
    await scheduleByMenu(3);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(address()).not.toContain('from=');
  });

  it("a pinned list leaves its page's address alone", async () => {
    await scheduleThree();
    const from = window.location.hash.split('&').find((p) => p.startsWith('from='))!;
    cleanup();
    window.history.replaceState(null, '', `/organizations/${ORG}#devices&${from}`);
    render(<PinnedDeviceList orgId={ORG} orgName="Acme" list={{ listId: 'org-devices', hashPrefix: 'd' }} />);
    await box(1);
    await act(async () => {});
    expect(count()).toBeNull();
    expect(window.location.hash).toContain(from);
  });
});
