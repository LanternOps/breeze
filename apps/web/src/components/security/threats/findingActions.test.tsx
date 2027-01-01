import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FINDING_ACTION_BLOCKS, type FindingActionName, type FindingKey, type FindingRow } from '@breeze/shared';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { ObjectList } from '../../shared/list/ObjectList';
import type { ListSource } from '../../shared/list/types';
import { claimThreatRequests, releaseThreatRequests, s1RequestKey, threatRequestKey } from '../threatRequests';
import { findingBlockReason } from './findingLabels';
import { _forgetSentActionsForTests, useFindingActions, type FindingActions } from './findingActions';
import type { SendResult } from './sendFindingActions';
import { EXAMPLE_DEVICE, EXAMPLE_ROWS, exampleRow } from './threatsTestKit';

const flags = vi.hoisted(() => ({ edr: true }));
vi.mock('@/lib/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/featureFlags')>()),
  get ENABLE_EDR_INTEGRATIONS() { return flags.edr; },
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../shared/Toast', () => ({ showToast }));
const send = vi.hoisted(() => vi.fn());
vi.mock('./sendFindingActions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sendFindingActions')>()),
  sendFindingAction: send,
}));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));

const allSent = async (_action: FindingActionName, rows: FindingRow[]): Promise<SendResult> => ({ sent: rows.map(({ key }) => key), refused: [], notSent: [] });

const uuid = (letter: string, n: number) => `${letter}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const device = (n: number) => ({ ...EXAMPLE_DEVICE, id: uuid('d', n), hostname: `pc-0${n}`, displayName: null });
const breeze = (n: number, over: Partial<FindingRow> = {}) => exampleRow('breeze', { id: uuid('b', n), title: `Threat ${n}`, device: device(n), ...over });
const s1 = (n: number, over: Partial<FindingRow> = {}) => exampleRow('s1', { id: uuid('c', n), title: `Threat ${n}`, device: device(n), ...over });
const huntress = (n: number, over: Partial<FindingRow> = {}) => exampleRow('huntress', { id: uuid('e', n), title: `Threat ${n}`, device: device(n), ...over });

const onChanged = vi.fn();
let hook: FindingActions;
/** Reads the list again with these rows, as a page does. */
let readAgain: (rows: FindingRow[]) => void;
let known: Map<string, FindingRow>;

function List({ rows: first, name }: { rows: FindingRow[]; name: string }) {
  const [rows, setRows] = useState(first);
  known = new Map([...known, ...rows.map((row) => [row.key, row] as const)]);
  const mine = known;
  readAgain = setRows;
  hook = useFindingActions({ rowOf: (key) => mine.get(key), onChanged });
  const source: ListSource<FindingRow, string> = { kind: 'static', rows };
  return (
    <>
      <ObjectList<FindingRow, string>
        listId={name} testId={name} label="Threats" object="threats" allMatching={false}
        columns={[{ id: 'title', label: 'Threat', cell: (row) => row.title, locked: true }]} defaultColumns={['title']}
        source={source} getRowId={(row) => row.key} getRowLabel={(row) => row.title} actions={hook.actions}
      />
      {hook.dialog}
    </>
  );
}

const show = (rows: FindingRow[], name = 'threats') => {
  known = new Map();
  return render(<List rows={rows} name={name} />);
};
const table = () => screen.getByRole('table', { name: 'Threats' });
const tickAll = () => within(table()).getAllByRole('checkbox').slice(1).forEach((box) => fireEvent.click(box));
const openMenu = (key: string) => fireEvent.click(within(table()).getByTestId(`threats-menu-${key}`));
const menu = () => screen.queryAllByRole('menuitem').map((item) => item.textContent);
const bulk = (action: string) => screen.queryByTestId(`threats-bulk-action-${action}`);
const dialog = () => screen.getByTestId('threat-action-dialog');
const confirm = async () => { await act(async () => { fireEvent.click(screen.getByTestId('threat-action-confirm')); }); };
const ask = async (action: FindingActionName, keys: FindingKey[]) => {
  await act(async () => { await hook.actions.find(({ id }) => id === action)!.run({ mode: 'ids', ids: keys, facts: [] }); });
};
const verdict = (action: string, row: FindingRow) => hook.actions.find(({ id }) => id === action)!.appliesTo(row);
const permissions = (...list: Array<[string, string]>) => useAuthStore.setState({
  user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: list.map(([resource, action]) => ({ resource, action })) },
} as never);

beforeEach(() => {
  window.history.replaceState(null, '', '/security/threats');
  window.localStorage.clear();
  flags.edr = true;
  send.mockReset().mockImplementation(allSent);
  showToast.mockReset();
  onChanged.mockReset();
  permissions(['devices', 'execute']);
  useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false, organizations: [], organizationsLoaded: true, error: null } as never);
});
afterEach(() => {
  cleanup();
  _forgetSentActionsForTests();
});

describe('the menu of a row', () => {
  const MENUS: Record<string, string[]> = {
    'breeze open': ['Quarantine', 'Remove', 'RestoreNot possible in the state this threat is in'],
    'breeze contained': ['QuarantineAlready quarantined', 'RemoveAlready quarantined', 'Restore'],
    'breeze closed': ['QuarantineThis threat is closed', 'RemoveThis threat is closed', 'RestoreThis threat is closed'],
    's1 open': ['Quarantine', 'Kill', 'Roll back'],
    's1 in_progress': ['Quarantine', 'Kill', 'Roll back'],
    's1 contained': ['QuarantineAlready quarantined', 'KillAlready quarantined', 'Roll backAlready quarantined'],
    's1 closed': ['QuarantineThis threat is closed', 'KillThis threat is closed', 'Roll backThis threat is closed'],
    'huntress open': ['Open in Huntress'],
    'huntress in_progress': ['Open in Huntress'],
    'huntress closed': ['Open in Huntress'],
    'edr open': ['Open in Bitdefender GravityZone'],
    'edr in_progress': ['Open in Bitdefender GravityZone'],
    'edr contained': ['Open in Bitdefender GravityZone'],
    'edr closed': ['Open in Bitdefender GravityZone'],
  };

  it('knows every example row', () => {
    expect(EXAMPLE_ROWS.map((row) => `${row.kind} ${row.state}`).sort()).toEqual(Object.keys(MENUS).sort());
  });

  it.each(EXAMPLE_ROWS.map((row) => [`${row.kind} ${row.state}`, row] as const))('%s', (name, row) => {
    show([row]);
    openMenu(row.key);
    expect(menu()).toEqual(MENUS[name]);
  });

  it.each(FINDING_ACTION_BLOCKS)('a blocked action is shown, disabled, with its reason: %s', async (blocked) => {
    const row = s1(1, { actions: [{ name: 'quarantine', blocked }] });
    show([row]);
    openMenu(row.key);
    const item = screen.getByRole('menuitem');
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent(findingBlockReason(blocked, 'sentinelone', i18n.t));
    fireEvent.click(item);
    await act(async () => {});
    expect(screen.queryByTestId('threat-action-dialog')).toBeNull();
  });

  it('without devices:execute no action is there, on row and bar; the vendor link stays', () => {
    permissions(['devices', 'read']);
    const rows = [breeze(1), s1(2), huntress(3)];
    show(rows);
    expect(screen.queryByTestId(`threats-menu-${rows[0]!.key}`)).toBeNull();
    openMenu(rows[2]!.key);
    expect(menu()).toEqual(['Open in Huntress']);
    tickAll();
    expect(bulk('quarantine')).toBeNull();
  });

  it('with the EDR switch off a SentinelOne row has no action', () => {
    flags.edr = false;
    const rows = [breeze(1), s1(2)];
    show(rows);
    expect(screen.queryByTestId(`threats-menu-${rows[1]!.key}`)).toBeNull();
    expect(verdict('quarantine', rows[1]!)).not.toBe(true);
    expect(verdict('quarantine', rows[0]!)).toBe(true);
  });

  it('an action that the server names but Breeze has no way to send is not offered', () => {
    const row = huntress(1, { vendorLink: null, actions: [{ name: 'quarantine' }] });
    show([row]);
    expect(screen.queryByTestId(`threats-menu-${row.key}`)).toBeNull();
    expect(verdict('quarantine', row)).not.toBe(true);
  });

  it('opens the vendor in a new tab, only with an https link', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const rows = [huntress(1), huntress(2, { vendorLink: null }), huntress(3, { vendorLink: 'javascript:alert(1)' })];
    show(rows);
    expect(screen.queryByTestId(`threats-menu-${rows[1]!.key}`)).toBeNull();
    expect(screen.queryByTestId(`threats-menu-${rows[2]!.key}`)).toBeNull();
    openMenu(rows[0]!.key);
    await act(async () => { fireEvent.click(screen.getByRole('menuitem')); });
    expect(open.mock.calls).toEqual([[rows[0]!.vendorLink, '_blank', 'noopener,noreferrer']]);
    open.mockRestore();
  });
});

describe('several rows', () => {
  it('five rows of three sources: the question names three and both products', async () => {
    const rows = [breeze(1), breeze(2), s1(3), huntress(4), s1(5, { disconnected: true })];
    show(rows);
    tickAll();
    expect(bulk('quarantine')).toHaveAttribute('title', '2 of 5 selected will be skipped.');
    await act(async () => { fireEvent.click(bulk('quarantine')!); });
    expect(dialog()).toHaveTextContent('Quarantine 3 threats?');
    expect(dialog()).toHaveTextContent('Breeze: 2 threats.');
    expect(dialog()).toHaveTextContent('SentinelOne: 1 threat.');
    expect(dialog()).toHaveTextContent('This is for 3 of the 5 selected threats.');
    await confirm();
    expect(send.mock.calls).toEqual([['quarantine', rows.slice(0, 3)]]);
  });

  it('a Huntress row is never counted as able to quarantine, and the bar says why', () => {
    show([huntress(1), huntress(2)]);
    tickAll();
    expect(bulk('quarantine')).toHaveAttribute('aria-disabled', 'true');
    expect(bulk('quarantine')).toHaveAttribute('title', 'Breeze cannot do this for Huntress findings');
  });

  it.each([
    ['kill', 'Kill 2 threats?'], ['rollback', 'Roll back the changes of 2 threats?'], ['quarantine', 'Quarantine 2 threats?'],
  ] as const)('SentinelOne alone: %s', async (action, title) => {
    const rows = [s1(1), s1(2)];
    show(rows);
    await ask(action, rows.map(({ key }) => key));
    expect(dialog()).toHaveTextContent(title);
    expect(dialog()).toHaveTextContent('SentinelOne');
    expect(dialog()).not.toHaveTextContent('Breeze:');
  });

  it('says so when none of the rows can take the action any more', async () => {
    show([breeze(1, { state: 'contained' })]);
    await ask('quarantine', [breeze(1).key]);
    expect(screen.queryByTestId('threat-action-dialog')).toBeNull();
    expect(showToast.mock.calls).toEqual([[{ type: 'warning', message: 'None of these threats can take this action any more' }]]);
  });
});

describe('the question', () => {
  it('Cancel sends nothing', async () => {
    const row = breeze(1);
    show([row]);
    await ask('remove', [row.key]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
    expect(screen.queryByTestId('threat-action-dialog')).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('Confirm sends exactly the rows of the question, also when the list was read again meanwhile', async () => {
    const rows = [breeze(1), s1(2)];
    show(rows);
    await ask('quarantine', rows.map(({ key }) => key));
    act(() => readAgain([breeze(7), breeze(8)]));
    expect(dialog()).toHaveTextContent('“Threat 1” on pc-01');
    await confirm();
    expect(send.mock.calls).toEqual([['quarantine', rows]]);
  });

  const CHANGED = 'It changed after you were asked. Look at it again.';
  const blocked: Partial<FindingRow> = { actions: [{ name: 'quarantine', blocked: 'closed' }] };
  it.each<[string, Partial<FindingRow>]>([
    ['another device', { device: device(9) }],
    ['no device', { device: null }],
    ['another organization', { orgId: 'org-other' }],
    ['the action is blocked', blocked],
    ['the action is gone', { actions: [] }],
  ])('a finding that changed after the question is not sent, and is told: %s', async (_name, over) => {
    const row = s1(1);
    show([row]);
    await ask('quarantine', [row.key]);
    act(() => readAgain([s1(1, over)]));
    await confirm();
    expect(send.mock.calls.flatMap(([, rows]) => rows as FindingRow[])).toEqual([]);
    expect(showToast.mock.calls).toEqual([[expect.objectContaining({ type: 'warning', detail: `${CHANGED} (“Threat 1” on pc-01)` })]]);
    // Nothing went out, so nothing is held.
    expect(hook.pendingOf(row.key)).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('one changed row among three: the others are sent as they were read', async () => {
    const rows = [breeze(1), s1(2), s1(3)];
    show(rows);
    await ask('quarantine', rows.map(({ key }) => key));
    act(() => readAgain([breeze(1), s1(2, { device: device(9) }), s1(3)]));
    await confirm();
    expect(send.mock.calls).toEqual([['quarantine', [rows[0], rows[2]]]]);
    expect(showToast.mock.calls).toEqual([[expect.objectContaining({
      type: 'warning', message: 'Quarantine: request accepted for 2 of 3 threats', detail: `${CHANGED} (“Threat 2” on pc-02)`,
    })]]);
  });

  it('a finding that no place shows any more is sent as it was read', async () => {
    const row = s1(1);
    show([row]);
    await ask('quarantine', [row.key]);
    act(() => readAgain([breeze(7)]));
    known.delete(row.key);
    await confirm();
    expect(send.mock.calls).toEqual([['quarantine', [row]]]);
  });

  it('a change that only the drawer shows counts as well', async () => {
    const row = s1(1);
    show([row]);
    await ask('quarantine', [row.key]);
    const drawer = render(<Probe row={s1(1, { device: device(9) })} />);
    await confirm();
    expect(send.mock.calls.flatMap(([, rows]) => rows as FindingRow[])).toEqual([]);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringContaining(CHANGED) }));
    drawer.unmount();
  });

  it.each(['remove', 'quarantine', 'restore'] as const)('%s: two threats with one name on one device are told apart by their paths', async (action) => {
    const over = { title: 'Same-Name', device: device(1), actions: [{ name: action }] };
    const rows = [breeze(1, { ...over, filePath: '/srv/one/file.bin' }), breeze(2, { ...over, filePath: '/srv/two/file.bin' })];
    show(rows);
    await ask(action, rows.map(({ key }) => key));
    expect(within(dialog()).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '“Same-Name” on pc-01/srv/one/file.bin', '“Same-Name” on pc-01/srv/two/file.bin',
    ]);
  });

  it('a threat without a path is named without one', async () => {
    const row = breeze(1, { filePath: null });
    show([row]);
    await ask('remove', [row.key]);
    expect(within(dialog()).getByRole('listitem')).toHaveTextContent(/^“Threat 1” on pc-01$/);
  });

  const standOn = (orgId: string | null) => act(() => useOrgStore.setState({ currentOrgId: orgId, allOrgs: orgId === null } as never));
  it.each([['another one', 'org-a', 'org-b'], ['all', 'org-a', null], ['one of all', null, 'org-a']])(
    'does not outlive the organization it was asked in: %s', async (_name, from, to) => {
      standOn(from);
      const row = breeze(1);
      show([row]);
      await ask('remove', [row.key]);
      expect(dialog()).toBeInTheDocument();
      standOn(to);
      expect(screen.queryByTestId('threat-action-dialog')).toBeNull();
      // Nor does it come back with the organization.
      standOn(from);
      expect(screen.queryByTestId('threat-action-dialog')).toBeNull();
      expect(send).not.toHaveBeenCalled();
    });

  it('stays when the organization becomes known only after it was asked', async () => {
    act(() => useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizationsLoaded: false } as never));
    const row = breeze(1);
    show([row]);
    await ask('remove', [row.key]);
    act(() => useOrgStore.setState({ currentOrgId: 'org-a', organizationsLoaded: true } as never));
    expect(dialog()).toBeInTheDocument();
  });

  it('stays when the answer of another action comes', async () => {
    let answer = () => {};
    send.mockImplementation(async (action: FindingActionName, sent: FindingRow[]) => {
      await new Promise<void>((resolve) => { answer = resolve; });
      return allSent(action, sent);
    });
    const rows = [breeze(1), breeze(2)];
    show(rows);
    await ask('quarantine', [rows[0]!.key]);
    await confirm();
    await ask('remove', [rows[1]!.key]);
    await act(async () => { answer(); });
    expect(onChanged).toHaveBeenCalledTimes(1);
    act(() => readAgain([...rows]));
    expect(dialog()).toHaveTextContent('“Threat 2” on pc-02');
  });

  it('a double click on Confirm sends once', async () => {
    const row = breeze(1);
    show([row]);
    await ask('quarantine', [row.key]);
    const button = screen.getByTestId('threat-action-confirm');
    await act(async () => { fireEvent.click(button); fireEvent.click(button); });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('the result', () => {
  it('all sent: one toast, and the list is read again', async () => {
    const rows = [breeze(1), breeze(2)];
    show(rows);
    await ask('quarantine', rows.map(({ key }) => key));
    await confirm();
    expect(showToast.mock.calls).toEqual([[{ type: 'success', message: 'Quarantine: request sent for 2 threats' }]]);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('one toast for sent, refused and not sent together, which stays until it is closed', async () => {
    const rows = [breeze(1), breeze(2), s1(3), s1(4)];
    send.mockResolvedValue({
      sent: [rows[0]!.key], refused: [{ key: rows[1]!.key, reason: 'Not yours' }],
      notSent: [{ key: rows[2]!.key, reason: 'Not found' }, { key: rows[3]!.key, reason: 'Not found' }], warnings: ['No activity id'],
    } satisfies SendResult);
    show(rows);
    await ask('quarantine', rows.map(({ key }) => key));
    await confirm();
    expect(showToast.mock.calls).toEqual([[{
      type: 'warning', duration: 0, message: 'Quarantine: request accepted for 1 of 4 threats',
      detail: 'Not yours (“Threat 2” on pc-02) · Not found (“Threat 3” on pc-03, “Threat 4” on pc-04) · No activity id',
      action: { label: 'Show all', onClick: expect.any(Function) },
    }]]);
  });

  it('the toast holds three lines: those that may have been sent come first, and all of it opens beside it', async () => {
    const rows = Array.from({ length: 7 }, (_, n) => breeze(n + 1));
    send.mockResolvedValue({
      sent: [], notSent: [], warnings: ['No activity id'],
      refused: rows.map(({ key }, n) => (n === 6 ? { key, reason: 'Unclear', mayHaveHappened: true } : { key, reason: 'Not yours' })),
    });
    show(rows);
    await ask('quarantine', rows.map(({ key }) => key));
    await confirm();
    const toast = showToast.mock.calls[0]![0];
    expect(toast.message).toBe('Quarantine: request not confirmed for 7 threats');
    expect(toast.detail).toMatch(/^Unclear \(“Threat 7” on pc-07\) · Not yours \(.*“Threat 3” on pc-03 and 3 more\)/);
    act(() => toast.action.onClick());
    const report = screen.getByTestId('threat-action-report');
    expect(within(report).getAllByRole('listitem').map((li) => li.textContent)).toEqual([7, 1, 2, 3, 4, 5, 6].map((n) => `“Threat ${n}” on pc-0${n}`));
    expect(report).toHaveTextContent('No activity id');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('threat-action-report')).toBeNull();
  });

  it('names the organization beside the toast when the rows belong to more than one', async () => {
    const org = (n: number) => ({ orgId: `org-${n}`, orgName: `Example ${n}` });
    const rows = [1, 2].map((n) => breeze(n, { title: 'Same', device: { ...device(n), hostname: 'pc' }, ...org(n) }));
    // The sent row counts as well: only one of the two is told.
    send.mockResolvedValue({ sent: [rows[0]!.key], refused: [{ key: rows[1]!.key, reason: 'Not yours' }], notSent: [] });
    show(rows);
    await ask('quarantine', rows.map(({ key }) => key));
    await confirm();
    const toast = showToast.mock.calls[0]![0];
    expect(toast.detail).toBe('Not yours (“Same” on pc)');
    act(() => toast.action.onClick());
    expect(within(screen.getByTestId('threat-action-report')).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['“Same” on pc, organization Example 2']);
  });

  it('a long name is shortened in the toast, whose buttons it would push off a phone, and whole beside it', async () => {
    const title = 'Trojan.Generic.With.A.Very.Long.Name.That.Does.Not.Break';
    const row = breeze(1, { title });
    send.mockResolvedValue({ sent: [], refused: [{ key: row.key, reason: 'Not yours' }], notSent: [] });
    show([row]);
    await ask('quarantine', [row.key]);
    await confirm();
    const toast = showToast.mock.calls[0]![0];
    expect(toast.detail).toBe('Not yours (“Trojan.Generic.With.A.V…” on pc-01)');
    act(() => toast.action.onClick());
    expect(screen.getByTestId('threat-action-report')).toHaveTextContent(`“${title}” on pc-01`);
  });

  it('a warning of the server is told although everything was sent', async () => {
    const row = s1(1);
    send.mockResolvedValue({ sent: [row.key], refused: [], notSent: [], warnings: ['No activity id'] });
    show([row]);
    await ask('kill', [row.key]);
    await confirm();
    expect(showToast.mock.calls).toEqual([[{ type: 'warning', duration: 0, message: 'Kill: request sent for 1 threat', detail: 'No activity id', action: expect.anything() }]]);
  });

  it('names rows that left the list meanwhile, and tells the result also when the list is gone', async () => {
    const rows = [breeze(1), breeze(2)];
    let finish: (result: SendResult) => void = () => {};
    send.mockImplementation(() => new Promise<SendResult>((resolve) => { finish = resolve; }));
    const { unmount } = show(rows);
    await ask('quarantine', rows.map(({ key }) => key));
    await confirm();
    known.clear();
    act(() => readAgain([]));
    unmount();
    await act(async () => finish({ sent: [rows[0]!.key], refused: [{ key: rows[1]!.key, reason: 'Not yours' }], notSent: [] }));
    // Without "Show all": the page that would open it is gone.
    expect(showToast.mock.calls).toEqual([[{
      type: 'warning', duration: 0, message: 'Quarantine: request accepted for 1 of 2 threats', detail: 'Not yours (“Threat 2” on pc-02)',
    }]]);
    // Nobody is left to read a list for.
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('after the session ended it says nothing: the sign-in redirect does', async () => {
    const row = breeze(1);
    send.mockResolvedValue({ sent: [], refused: [], notSent: [{ key: row.key, reason: 'x' }], signedOut: true });
    show([row]);
    await ask('quarantine', [row.key]);
    await confirm();
    expect(showToast).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('what was sent before the session ended is told', async () => {
    const rows = [breeze(1), breeze(2)];
    send.mockResolvedValue({ sent: [rows[0]!.key], refused: [], notSent: [{ key: rows[1]!.key, reason: 'x' }], signedOut: true });
    show(rows);
    await ask('quarantine', rows.map(({ key }) => key));
    await confirm();
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('a drawer that is closed before the answer still has the list read again', async () => {
    const row = breeze(1);
    show([row]);
    const drawerChanged = vi.fn();
    let finish: (result: SendResult) => void = () => {};
    send.mockImplementation(() => new Promise<SendResult>((resolve) => { finish = resolve; }));
    const drawer = render(<Probe row={row} changed={drawerChanged} />);
    await act(async () => { await probes.get(row)!.actions.find(({ id }) => id === 'quarantine')!.run({ mode: 'ids', ids: [row.key], facts: [] }); });
    await confirm();
    drawer.unmount();
    await act(async () => finish({ sent: [row.key], refused: [], notSent: [] }));
    expect(drawerChanged).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('a failure nobody expected is told', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const row = breeze(1);
    send.mockRejectedValue(new Error('bug'));
    show([row]);
    await ask('quarantine', [row.key]);
    await confirm();
    expect(showToast.mock.calls).toEqual([[expect.objectContaining({ type: 'error' })]]);
  });
});

describe('not twice', () => {
  const sendOne = async (action: FindingActionName, row: FindingRow) => { await ask(action, [row.key]); await confirm(); };

  it('pendingOf answers the action until the state changes, and it is not offered again', async () => {
    const row = breeze(1);
    show([row]);
    expect(hook.pendingOf(row.key)).toBeNull();
    await sendOne('quarantine', row);
    expect(hook.pendingOf(row.key)).toBe('quarantine');
    expect(verdict('quarantine', row)).toEqual({ reason: 'Already sent. If nothing changes on the device, reload the page to send it again.' });
    // The same state in a new read changes nothing.
    act(() => readAgain([breeze(1)]));
    expect(hook.pendingOf(row.key)).toBe('quarantine');
    act(() => readAgain([breeze(1, { state: 'contained' })]));
    expect(hook.pendingOf(row.key)).toBeNull();
  });

  it('another word of the source ends it, also within one state', async () => {
    const row = breeze(1);
    show([row]);
    await sendOne('quarantine', row);
    act(() => readAgain([breeze(1, { status: 'failed' })]));
    await waitFor(() => expect(hook.pendingOf(row.key)).toBeNull());
    expect(verdict('quarantine', breeze(1, { status: 'failed' }))).toBe(true);
  });

  it('another action of the row stays possible, such as Quarantine after Kill', async () => {
    const row = s1(1);
    show([row]);
    await sendOne('kill', row);
    expect(verdict('kill', row)).not.toBe(true);
    expect(verdict('quarantine', row)).toBe(true);
  });

  it('a request that may have been sent is not offered again, and is not called sent', async () => {
    const row = s1(1);
    send.mockResolvedValue({ sent: [], notSent: [], refused: [{ key: row.key, reason: 'No answer came', mayHaveHappened: true }] });
    show([row]);
    await sendOne('quarantine', row);
    expect(hook.pendingOf(row.key)).toBeNull();
    expect(verdict('quarantine', row)).toEqual({ reason: expect.stringContaining('may have been sent') });
  });

  it.each(['refused', 'notSent'] as const)('a row that was %s can be tried again', async (list) => {
    const row = s1(1);
    send.mockResolvedValue({ sent: [], refused: [], notSent: [], [list]: [{ key: row.key, reason: 'x' }] });
    show([row]);
    await sendOne('quarantine', row);
    expect(hook.pendingOf(row.key)).toBeNull();
    expect(verdict('quarantine', row)).toBe(true);
  });

  it('a request of another list or panel holds the row', () => {
    const row = breeze(1);
    show([row]);
    act(() => { claimThreatRequests([threatRequestKey(row.id)]); });
    expect(verdict('quarantine', row)).toEqual({ reason: 'A request for this threat is still being sent' });
    act(() => releaseThreatRequests([threatRequestKey(row.id)]));
    expect(verdict('quarantine', row)).toBe(true);
  });

  it('a request for the finding holds a SentinelOne row, also one that was sent for another device', () => {
    const row = s1(1);
    show([row]);
    const own = s1RequestKey({ id: row.id, deviceId: null });
    act(() => { claimThreatRequests([own]); });
    expect(verdict('quarantine', row)).toEqual({ reason: 'A request for this threat is still being sent' });
    act(() => releaseThreatRequests([own]));
    const ofDevice = s1RequestKey({ id: row.id, deviceId: row.device!.id });
    act(() => { claimThreatRequests([ofDevice]); });
    expect(verdict('quarantine', row)).toEqual({ reason: 'A request for this device is still being sent' });
    act(() => releaseThreatRequests([ofDevice]));
  });

  it('what the drawer sent, the list knows, also when the two read the row at different times', async () => {
    const [older, newer] = [breeze(1), breeze(1, { status: 'failed' })];
    show([older]);
    const list = () => hook;
    const inList = render(<Probe row={older} />);
    const drawer = render(<Probe row={newer} />);
    await act(async () => { await probes.get(newer)!.actions.find(({ id }) => id === 'quarantine')!.run({ mode: 'ids', ids: [newer.key], facts: [] }); });
    await confirm();
    expect(probes.get(older)!.pendingOf(older.key)).toBe('quarantine');
    expect(list().pendingOf(older.key)).toBe('quarantine');
    expect(verdict('quarantine', older)).not.toBe(true);
    inList.unmount();
    drawer.unmount();
  });

  it('a state that a device reached while the batch still ran is not called sent', async () => {
    const row = breeze(1);
    let finish: (result: SendResult) => void = () => {};
    send.mockImplementation(() => new Promise<SendResult>((resolve) => { finish = resolve; }));
    show([row]);
    await sendOne('quarantine', row);
    act(() => readAgain([breeze(1, { state: 'contained' })]));
    await act(async () => finish({ sent: [row.key], refused: [], notSent: [] }));
    expect(hook.pendingOf(row.key)).toBeNull();
  });

  it('a newer read in the drawer does not free the older row of the list', async () => {
    const row = s1(1);
    show([row]);
    await sendOne('kill', row);
    const drawer = render(<Probe row={s1(1, { state: 'contained' })} />);
    expect(verdict('kill', row)).not.toBe(true);
    drawer.unmount();
  });

  describe('an action that then failed on the device', () => {
    const at = (minute: number) => `2026-12-02T10:0${minute}:00.000Z`;
    const failedAt = (minute: number, action: 'quarantine' | 'kill' = 'quarantine') => ({ lastActionFailure: { action, at: at(minute) } });
    const free = (row: FindingRow) => { expect(verdict('quarantine', row)).toBe(true); expect(hook.pendingOf(row.key)).toBeNull(); };
    const held = (row: FindingRow) => { expect(verdict('quarantine', row)).not.toBe(true); expect(hook.pendingOf(row.key)).toBe('quarantine'); };
    /** Sends for the row as `before` says, reads it again as `after` says, and answers what was read. */
    const sendThenRead = async (before: Partial<FindingRow>, after: Partial<FindingRow>) => {
      show([s1(1, before)]);
      await sendOne('quarantine', s1(1, before));
      const now = s1(1, after);
      act(() => readAgain([now]));
      return now;
    };

    it('is offered again without a reload, and can be sent again', async () => {
      const row = await sendThenRead({ lastActionFailure: null }, failedAt(1));
      free(row);
      await sendOne('quarantine', row);
      expect(send).toHaveBeenCalledTimes(2);
      // The failure of the first one says nothing of the second.
      held(row);
      act(() => readAgain([s1(1, failedAt(2))]));
      free(s1(1, failedAt(2)));
    });

    it('a request without a clear answer is freed as well', async () => {
      send.mockResolvedValue({ sent: [], notSent: [], refused: [{ key: s1(1).key, reason: 'No answer came', mayHaveHappened: true }] });
      free(await sendThenRead({ lastActionFailure: null }, failedAt(1)));
    });

    it.each<[string, Partial<FindingRow>, Partial<FindingRow>]>([
      ['the failure that was there when it was sent', failedAt(2), failedAt(2)],
      ['a failure before that one', failedAt(2), failedAt(1)],
      ['a failure of another action', { lastActionFailure: null }, failedAt(1, 'kill')],
      ['no failure', { lastActionFailure: null }, { lastActionFailure: null }],
      ['a server that does not say', {}, {}],
      ['a server that did not say when it was sent: the failure can be older', {}, failedAt(1)],
      ['a time that is none', { lastActionFailure: null }, { lastActionFailure: { action: 'quarantine', at: 'soon' } }],
    ])('stays held with %s', async (_name, before, after) => {
      held(await sendThenRead(before, after));
    });

    it("the web's own clock has no say", async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2030-01-01T00:00:00Z') });
      try {
        free(await sendThenRead({ lastActionFailure: null }, failedAt(1)));
      } finally {
        vi.useRealTimers();
      }
    });

    it('stays free when a later failure of another action takes its place, also with an old reading elsewhere', async () => {
      const row = s1(1, { lastActionFailure: null });
      const drawer = render(<Probe row={row} />);
      free(await sendThenRead({ lastActionFailure: null }, failedAt(1)));
      act(() => readAgain([s1(1, failedAt(2, 'kill'))]));
      free(s1(1, failedAt(2, 'kill')));
      drawer.unmount();
    });

    it('a failure that another place had read already does not free it', async () => {
      const row = s1(1, { lastActionFailure: null });
      show([row]);
      const drawer = render(<Probe row={s1(1, failedAt(1))} />);
      await sendOne('quarantine', row);
      act(() => readAgain([s1(1, failedAt(1))]));
      held(s1(1, failedAt(1)));
      drawer.unmount();
    });
  });

  it('two open questions about one finding send once', async () => {
    const row = breeze(1);
    show([row]);
    const drawer = render(<Probe row={row} />);
    await ask('quarantine', [row.key]);
    await act(async () => { await probes.get(row)!.actions.find(({ id }) => id === 'quarantine')!.run({ mode: 'ids', ids: [row.key], facts: [] }); });
    const [first, second] = screen.getAllByTestId('threat-action-confirm');
    await act(async () => { fireEvent.click(first!); });
    await act(async () => { fireEvent.click(second!); });
    expect(send.mock.calls.filter(([, rows]) => (rows as FindingRow[]).length > 0)).toHaveLength(1);
    expect(showToast.mock.calls[1]).toEqual([expect.objectContaining({ type: 'warning', message: 'Quarantine: request not confirmed for 1 threat' })]);
    drawer.unmount();
  });
});

const probes = new Map<FindingRow, FindingActions>();
/** A second place that offers the actions of one row, as the drawer does. */
function Probe({ row, changed = onChanged }: { row: FindingRow; changed?: () => void }) {
  const mine = useFindingActions({ rowOf: (key) => (key === row.key ? row : undefined), onChanged: changed });
  probes.set(row, mine);
  return <>{mine.dialog}</>;
}
