import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseListHash } from '@/components/shared/list/useListHashState';
import { parseAlertsHash } from '@/components/alerts/alertsHash';
import { statusOrder } from '@/components/alerts/alertConfig';
import { withRemovedInHash } from '@/components/devices/list/removedDevices';
import { parseQueueHash } from '@/components/tickets/ticketsPageHash';

const { applyOrgSwitch } = vi.hoisted(() => ({ applyOrgSwitch: vi.fn(async (..._args: unknown[]) => {}) }));
vi.mock('./orgSwitch', async (importOriginal) => ({ ...(await importOriginal<typeof import('./orgSwitch')>()), applyOrgSwitch }));

import { listWithSearch, openInAllOrganizations, pickMore } from './paletteMore';
import { keepHashAcrossOrgSwitch, orgSwitchKeptHash } from './orgSwitch';
import { guardUnsavedWork } from './unsavedWork';

const TEXT = '#Ä & b, 100%=x';
const hashOf = (href: string) => href.slice(href.indexOf('#'));

describe('listWithSearch', () => {
  // Read back with the parser of the page itself, so that the two cannot drift.
  it.each([
    ['devices', '/devices'],
    ['identifiers', '/devices'],
    ['scripts', '/scripts'],
    ['sites', '/sites'],
    ['organizations', '/organizations'],
  ])('opens the list of %s with the search', (kind, path) => {
    const href = listWithSearch(kind, TEXT)!;
    expect(href.split('#')[0]).toBe(path);
    expect(parseListHash(hashOf(href))).toMatchObject({ search: TEXT, filter: null, page: 1 });
  });

  it('opens the alerts with the search', () => {
    const href = listWithSearch('alerts', TEXT)!;
    expect(href.split('#')[0]).toBe('/alerts');
    expect(parseAlertsHash(hashOf(href))).toMatchObject({ search: TEXT, site: null, unreadable: false });
  });

  // Removed devices and every state of an alert are named in the address, in the words of the lists' own filters.
  it('names removed devices and every state of an alert in the address', () => {
    const devices = hashOf(listWithSearch('devices', TEXT)!);
    const parts = (hash: string) => hash.slice(1).split('&').sort();
    expect(parts(withRemovedInHash(devices, true))).toEqual(parts(devices));
    const { filter } = parseAlertsHash(hashOf(listWithSearch('alerts', TEXT)!));
    expect(filter?.conditions).toEqual([{ field: 'status', operator: 'in', value: statusOrder }]);
  });

  it('opens no device list for one character, which that list does not search for', () => {
    expect(listWithSearch('devices', 'a')).toBeNull();
    expect(listWithSearch('devices', 'ab')).not.toBeNull();
    expect(listWithSearch('scripts', 'a')).not.toBeNull();
  });

  it('opens the open tickets with the search, whatever tab was used last', () => {
    const href = listWithSearch('tickets', TEXT)!;
    expect(href.split('#')[0]).toBe('/tickets');
    expect(parseQueueHash(hashOf(href))).toMatchObject({ queue: 'open', search: TEXT, selection: null });
  });

  it.each(['flows', 'something-new'])('has no such list for %s', (kind) => {
    expect(listWithSearch(kind, TEXT)).toBeNull();
  });
});

describe('pickMore', () => {
  it('reads the kinds, and an older API says nothing', () => {
    expect(pickMore({ results: [], more: ['devices', 7, 'flows'] })).toEqual(['devices', 'flows']);
    for (const payload of [{ results: [] }, { more: 'devices' }, null, undefined]) expect(pickMore(payload)).toEqual([]);
  });
});

describe('openInAllOrganizations', () => {
  beforeEach(() => applyOrgSwitch.mockClear());

  it('switches to all organizations on the way to another page', async () => {
    window.history.replaceState(null, '', '/tickets');
    await openInAllOrganizations('/devices#q=a', 'Showing all');
    expect(applyOrgSwitch).toHaveBeenCalledExactlyOnceWith(null, 'Showing all', '/devices#q=a');
  });

  // A move to another fragment of the same page does not draw the page again, and not every list reads the organization by itself.
  it('on the page of the list switches in place, which draws it again, and takes the search along', async () => {
    window.history.replaceState(null, '', '/devices#q=old');
    let kept: string | null = null;
    applyOrgSwitch.mockImplementationOnce(async () => { kept = orgSwitchKeptHash(); });
    await openInAllOrganizations('/devices#q=a%20b', 'Showing all');
    expect(applyOrgSwitch).toHaveBeenCalledExactlyOnceWith(null, 'Showing all');
    expect(kept).toBe('q=a%20b');
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('leaves the page its own kept address when the person stays with unsaved work', async () => {
    window.history.replaceState(null, '', '/tickets#q=old');
    const { applyOrgSwitch: realSwitch } = await vi.importActual<typeof import('./orgSwitch')>('./orgSwitch');
    applyOrgSwitch.mockImplementationOnce((orgId, message) => realSwitch(orgId as null, message as string));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const releasePage = keepHashAcrossOrgSwitch(() => window.location.hash);
    const saved = guardUnsavedWork({ dirty: () => true, question: () => 'Leave?' });
    try {
      await openInAllOrganizations('/tickets#queue=open&q=new', 'Showing all');
      expect(confirm).toHaveBeenCalledOnce();
      expect(window.location.hash).toBe('#q=old');
      expect(orgSwitchKeptHash()).toBe('q=old');
    } finally {
      saved();
      releasePage();
      confirm.mockRestore();
    }
  });
});
