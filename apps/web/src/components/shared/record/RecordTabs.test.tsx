import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RecordPage } from './RecordPage';
import { recordTabInHash, withRecordTab } from './recordTabHash';
import type { RecordContext, RecordTab } from './types';

const perms = vi.hoisted(() => ({ current: [] as Array<{ resource: string; action: string }> | undefined }));
vi.mock('@/lib/permissions', async (orig) => {
  const real = await orig<typeof import('@/lib/permissions')>();
  return {
    ...real,
    usePermissions: () => ({
      permissions: perms.current,
      can: (r: never, a: never) => real.hasPermission(perms.current as never, r, a),
    }),
  };
});
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: () => undefined }) }));

const mounted = vi.fn();
function Panel({ name }: { name: string }) {
  mounted(name);
  return <p data-testid="panel">{name}</p>;
}

let ctx: RecordContext<object>;
const tab = (id: string, permission?: RecordTab<object>['permission']): RecordTab<object> => ({
  id,
  label: id,
  icon: null,
  permission,
  render: () => <Panel name={id} />,
});
const TABS = [
  tab('overview'),
  tab('devices', [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }]),
  tab('details'),
];
const RECORD = {};

const page = (resolveTab?: (hash: string) => string | undefined, tabs = TABS) => (
  <RecordPage<object>
    kind="site"
    id="a"
    object="thing"
    home={{ href: '/', label: 'Home' }}
    testId="thing"
    record={RECORD}
    status="ready"
    breadcrumbs={() => []}
    header={() => ({ title: 'Thing', scope: { orgId: null }, actions: [] })}
    tabs={(_r, c) => ((ctx = c), tabs)}
    resolveTab={resolveTab}
  />
);

/** Puts a hash on the current entry, so that a test counts only what the page adds. */
const at = (hash: string) => window.history.replaceState({ index: 3 }, '', `/x?y=1${hash}`);
const panel = () => screen.getByTestId('panel').textContent;

beforeEach(() => {
  mounted.mockClear();
  perms.current = [{ resource: 'devices', action: 'write' }];
  at('');
});

describe('record tabs', () => {
  it('a tab without any of its grants is absent and its panel is not mounted', () => {
    perms.current = [{ resource: 'tickets', action: 'read' }];
    at('#devices');
    render(page());
    expect(panel()).toBe('overview');
    expect(screen.queryByTestId('thing-tab-devices')).toBeNull();
    act(() => ctx.openTab('devices'));
    expect(panel()).toBe('overview');
    expect(mounted).not.toHaveBeenCalledWith('devices');
  });

  it('any one of its grants opens a tab', () => {
    at('#devices');
    render(page());
    expect(panel()).toBe('devices');
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'thing-tab-devices');
  });

  it.each([
    ['unknown', '#nope&devices.page=2', [{ resource: 'devices', action: 'read' }]],
    ['forbidden', '#devices&devices.page=2', []],
  ])('an %s tab becomes Overview without a history entry, and keeps the other keys', (_n, hash, grants) => {
    perms.current = grants;
    at(hash);
    const before = window.history.length;
    render(page());
    expect(panel()).toBe('overview');
    expect(window.location.hash).toBe('#overview&devices.page=2');
    expect(window.location.search).toBe('?y=1');
    expect(window.history.length).toBe(before);
    expect(window.history.state).toEqual({ index: 3 });
  });

  it('a tab change is a history entry, with the state the router needs', () => {
    at('#overview');
    const before = window.history.length;
    render(page());
    act(() => ctx.openTab('details'));
    expect(panel()).toBe('details');
    expect(window.location.hash).toBe('#details');
    expect(window.history.length).toBe(before + 1);
    expect(window.history.state).not.toBeNull();
  });

  it('follows a link or Back to another tab', async () => {
    render(page());
    await act(async () => {
      window.location.hash = '#details';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(panel()).toBe('details');
  });

  it("keeps a hosted list's prefixed keys and a selection segment", () => {
    const hash = '#devices/row-1&devices.filters=abc&devices.page=2';
    at(hash);
    render(page());
    expect(panel()).toBe('devices');
    expect(window.location.hash).toBe(hash);
    // The tab that is open already: nothing to change.
    act(() => ctx.openTab('devices'));
    expect(window.location.hash).toBe(hash);
    // The selection belongs to its tab; the keys stay.
    act(() => ctx.openTab('details'));
    expect(window.location.hash).toBe('#details&devices.filters=abc&devices.page=2');
  });

  it('a selection with a "=" keeps its tab, and an unknown tab with one is rewritten', () => {
    at('#devices/view=all&devices.page=2');
    const view = render(page());
    expect(panel()).toBe('devices');
    expect(window.location.hash).toBe('#devices/view=all&devices.page=2');
    act(() => ctx.openTab('details'));
    expect(window.location.hash).toBe('#details&devices.page=2');
    view.unmount();
    at('#nope/view=all&x=1');
    render(page());
    expect(window.location.hash).toBe('#overview&x=1');
  });

  it('a tab change reads the live hash, which a list rewrites without an event', () => {
    at('#devices');
    render(page());
    at('#devices&devices.q=printer');
    act(() => ctx.openTab('details'));
    expect(window.location.hash).toBe('#details&devices.q=printer');
  });

  it('a hash with keys and no tab is Overview, not rewritten', () => {
    at('#devices.page=2');
    render(page());
    expect(panel()).toBe('overview');
    expect(window.location.hash).toBe('#devices.page=2');
  });

  it('a segment resolveTab claims is not rewritten', () => {
    at('#step-3');
    const resolveTab = vi.fn((hash: string) => (hash.startsWith('step-') ? 'details' : undefined));
    render(page(resolveTab));
    expect(panel()).toBe('details');
    expect(window.location.hash).toBe('#step-3');
    expect(resolveTab).toHaveBeenCalledWith('step-3');
    act(() => ctx.openTab('overview'));
    expect(window.location.hash).toBe('#overview');
  });

  it('resolveTab cannot open a tab the viewer has no grant for', () => {
    perms.current = [];
    at('#step-3');
    render(page(() => 'devices'));
    expect(panel()).toBe('overview');
    expect(window.location.hash).toBe('#overview');
  });

  it('nothing is rewritten before permissions are known', () => {
    perms.current = undefined;
    at('#devices&devices.page=2');
    const view = render(page());
    expect(panel()).toBe('overview');
    expect(window.location.hash).toBe('#devices&devices.page=2');
    perms.current = [{ resource: 'devices', action: 'read' }];
    view.rerender(page());
    expect(panel()).toBe('devices');
    expect(window.location.hash).toBe('#devices&devices.page=2');
  });

  it('a hash claimed for a tab that comes later is kept, and opens it then', () => {
    const resolveTab = (hash: string) => (hash.startsWith('ext:') ? 'ext:probe:main' : undefined);
    at('#ext:probe:main&x=1');
    const view = render(page(resolveTab));
    expect(panel()).toBe('overview');
    expect(window.location.hash).toBe('#ext:probe:main&x=1');
    view.rerender(page(resolveTab, [...TABS, tab('ext:probe:main')]));
    expect(panel()).toBe('ext:probe:main');
    expect(window.location.hash).toBe('#ext:probe:main&x=1');
  });

  it('newer permissions that bring the tab put the opened hash back', () => {
    perms.current = []; // what the last session left
    at('#devices/row-1&devices.page=2');
    const before = window.history.length;
    const view = render(page());
    expect(window.location.hash).toBe('#overview&devices.page=2');
    perms.current = [{ resource: 'devices', action: 'read' }];
    view.rerender(page());
    expect(panel()).toBe('devices');
    expect(window.location.hash).toBe('#devices/row-1&devices.page=2');
    expect(window.history.length).toBe(before);
  });

  it('newer permissions do not move a viewer who chose a tab since', () => {
    perms.current = [];
    at('#devices');
    const view = render(page());
    act(() => ctx.openTab('overview'));
    perms.current = [{ resource: 'devices', action: 'read' }];
    view.rerender(page());
    expect(panel()).toBe('overview');
    expect(window.location.hash).toBe('#overview');
  });
});

describe("a tab's own keys", () => {
  const EVENTLOG = { ...tab('eventlog'), hashKeys: ['from', 'to', 'source'] };
  const HASH = '#eventlog/disk&from=1&to=2&source=ntfs&devices.page=2&lang=de';

  it('go with it; the prefixed keys of a list and the keys nobody declared stay', () => {
    at(HASH);
    render(page(undefined, [...TABS, EVENTLOG]));
    act(() => ctx.openTab('details'));
    expect(window.location.hash).toBe('#details&devices.page=2&lang=de');
    // Coming back is the plain tab, not a window of time without its source.
    act(() => ctx.openTab('eventlog'));
    expect(window.location.hash).toBe('#eventlog&devices.page=2&lang=de');
  });

  it('stay while the tab does', () => {
    at(HASH);
    render(page(undefined, [...TABS, EVENTLOG]));
    act(() => ctx.openTab('eventlog'));
    expect(window.location.hash).toBe(HASH);
  });

  it('go with a tab a claimed hash, or no segment, had open', () => {
    at('#step-3&from=1&x=1');
    render(page((hash) => (hash.startsWith('step-') ? 'eventlog' : undefined), [{ ...tab('overview'), hashKeys: ['x'] }, EVENTLOG]));
    act(() => ctx.openTab('overview'));
    expect(window.location.hash).toBe('#overview&x=1');
    act(() => ctx.openTab('eventlog'));
    expect(window.location.hash).toBe('#eventlog');
  });

  it('stay when an unknown tab, or none, becomes the tab they belong to', () => {
    const own = [{ ...tab('overview'), hashKeys: ['x'] }, EVENTLOG];
    at('#nope&x=1');
    const view = render(page(undefined, own));
    expect(window.location.hash).toBe('#overview&x=1');
    view.unmount();
    at('#x=1');
    render(page(undefined, own));
    act(() => ctx.openTab('overview'));
    expect(window.location.hash).toBe('#overview&x=1');
  });

  it('go when the tab is refused, and come back with it', () => {
    perms.current = [];
    const refused = { ...EVENTLOG, permission: [{ resource: 'devices', action: 'read' }] as const };
    at(HASH);
    const view = render(page(undefined, [...TABS, refused]));
    expect(window.location.hash).toBe('#overview&devices.page=2&lang=de');
    perms.current = [{ resource: 'devices', action: 'read' }];
    view.rerender(page(undefined, [...TABS, refused]));
    expect(window.location.hash).toBe(HASH);
  });
});

describe('the hash of a record tab', () => {
  it('reads encoded and extension tab ids', () => {
    expect(recordTabInHash('#ext:probe:main&x=1', ['overview', 'ext:probe:main'])).toBe('ext:probe:main');
    expect(recordTabInHash('#ext%3Aprobe%3Amain', ['ext:probe:main'])).toBe('ext:probe:main');
    expect(recordTabInHash('#&devices.page=2', ['devices'])).toBeUndefined();
  });

  it('reads the tab up to the first "/" or "&": a selection may hold a "="', () => {
    const ids = ['overview', 'scripts'];
    expect(recordTabInHash('#scripts/view=all', ids)).toBe('scripts');
    expect(recordTabInHash('#scripts/view=all&scripts.page=2', ids)).toBe('scripts');
    expect(recordTabInHash('#scripts=1', ids)).toBeUndefined();
    expect(recordTabInHash('#from=a/b', ids)).toBeUndefined();
    expect(recordTabInHash('#x&scripts', ids)).toBeUndefined();
    expect(withRecordTab('#scripts/view=all&scripts.page=2', 'overview')).toBe('#overview&scripts.page=2');
    expect(withRecordTab('#from=a/b', 'overview')).toBe('#overview&from=a/b');
  });

  it('writes the tab first, with or without one there before', () => {
    expect(withRecordTab('', 'runs')).toBe('#runs');
    expect(withRecordTab('#from=1&to=2', 'runs')).toBe('#runs&from=1&to=2');
    expect(withRecordTab('#eventlog/app&from=1', 'runs')).toBe('#runs&from=1');
  });
});
