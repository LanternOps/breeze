import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
const showToastMock = vi.hoisted(() => vi.fn());
vi.mock('../../shared/Toast', () => ({ showToast: showToastMock }));
const runActionSpy = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock('../../../lib/runAction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/runAction')>();
  return {
    ...actual,
    runAction: (opts: Parameters<typeof actual.runAction>[0]) => {
      runActionSpy.calls.push(opts);
      return actual.runAction(opts);
    },
  };
});
// The dialog has its own tests; here it only shows what it was opened with.
vi.mock('./SoftwareRemovalDialog', () => ({
  default: (props: { open: boolean; title: { name: string; vendor: string | null } | null; orgId: string | null; siteId?: string | null; summary?: { keepRemoving: boolean } | null }) =>
    props.open ? (
      <div data-testid="removal-dialog-stub" data-name={props.title?.name} data-vendor={props.title?.vendor ?? ''} data-org={props.orgId ?? 'all'} data-site={props.siteId ?? 'none'} data-keep={String(props.summary?.keepRemoving)} />
    ) : null,
}));

import { KEEP_REMOVING_MAX_TITLES } from '@breeze/shared';
import { useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { gateBulkAction } from '../../shared/list/BulkBar';
import type { TickedRow } from '../../shared/list/useListSelection';
import type { SoftwareTitleActionContext } from '../titles/registry';
import { titleRowId, type SoftwareTitleRow } from '../titles/types';
import { useTitleRemovalActions } from './titleRemovalActions';
import { knownTitleRemovalSummary, resetTitleRemovalSummaryForTests, TitleRemovalStatus, titleRemovalStatusLine } from './TitleRemovalStatus';
import { SOFTWARE_TITLE_STATUS_LINES } from '../titles/registry';
import { softwareRemovalTitleKey } from '@breeze/shared';

import { CODE_A, CODE_B, listOffRefusal, managedRefusal, takeoverQuestion, vendorsQuestion, wouldArmAllowlist, wouldArmBlocklist, wouldArmWholeBlocklist } from '../titles/listAnswers.fixture';

const CHOOSE_ORG = 'Choose an organization to change its software lists';

function row(overrides: Partial<SoftwareTitleRow> = {}): SoftwareTitleRow {
  return {
    name: 'Zoom',
    vendor: 'Zoom Video',
    deviceCount: 4,
    versions: [],
    firstSeen: null,
    lastSeen: null,
    policyStatus: 'no_policy',
    ...overrides,
  };
}

function ctx(overrides: Partial<SoftwareTitleActionContext> = {}): SoftwareTitleActionContext {
  return { scope: 'org', orgId: 'org-1', siteId: null, refresh: vi.fn(), openPolicies: vi.fn(), ...overrides };
}

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

function grant(...perms: Array<[string, string]>) {
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: perms.map(([resource, action]) => ({ resource, action })) },
  } as never);
}

function ticked(count: number): Map<string, TickedRow<SoftwareTitleRow>> {
  const rows = new Map<string, TickedRow<SoftwareTitleRow>>();
  for (let i = 0; i < count; i += 1) {
    const r = row({ name: `App ${i}` });
    rows.set(titleRowId(r), { row: r, facts: undefined } as unknown as TickedRow<SoftwareTitleRow>);
  }
  return rows;
}

/** Renders the provider and its element; returns the latest actions. */
function mount(c: SoftwareTitleActionContext) {
  const hook = renderHook(() => useTitleRemovalActions(c));
  const view = render(<>{hook.result.current.element}</>);
  const rerender = () => view.rerender(<>{hook.result.current.element}</>);
  const byId = (id: string) => {
    const action = hook.result.current.actions.find((a) => a.id === id);
    if (!action) throw new Error(`no action ${id}`);
    return action;
  };
  return { hook, rerender, byId };
}

/** Has the status lines read `rows` in org-1, where `kept` keep removing. */
async function readSummaries(rows: SoftwareTitleRow[], kept: SoftwareTitleRow[]) {
  const on = new Set(kept.map(titleRowId));
  useOrgStore.setState({ currentOrgId: 'org-1' } as never);
  fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
    const { titles } = JSON.parse(init.body) as { titles: Array<{ name: string; vendor?: string }> };
    return json({ data: Object.fromEntries(titles.map((t) => [softwareRemovalTitleKey(t.name, t.vendor), {
      activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: {}, automatic: {}, recentFailures: 0, refusal: null,
      keepRemoving: on.has(titleRowId({ name: t.name, vendor: t.vendor ?? null })),
    }])) });
  });
  const view = render(<>{rows.map((r) => <TitleRemovalStatus key={titleRowId(r)} row={r} />)}</>);
  await waitFor(() => expect(knownTitleRemovalSummary('org-1', rows.at(-1)!)).toBeDefined());
  view.unmount();
  useOrgStore.setState({ currentOrgId: null } as never);
  fetchMock.mockReset();
}

const NOT_KEPT = 'Keep removing is not on';

describe('Software Inventory title removal actions', () => {
  beforeEach(() => {
    resetTitleRemovalSummaryForTests();
    fetchMock.mockReset();
    showToastMock.mockReset();
    runActionSpy.calls = [];
    grant(['devices', 'execute'], ['devices', 'write'], ['devices', 'read']);
  });

  it('offers Remove from devices, Keep removing and Stop removing on the row and the bulk bar, ticked rows only', () => {
    const { hook } = mount(ctx());
    expect(hook.result.current.actions.map((a) => [a.id, a.label])).toEqual([
      ['software-remove', 'Remove from devices'],
      ['keep-removing', 'Keep removing'],
      ['stop-removing', 'Stop removing'],
    ]);
    for (const action of hook.result.current.actions) {
      expect(action.surfaces).toEqual(['row', 'bulk']);
      expect(action.matching).toBe(false);
    }
  });

  it('hides all three without devices.execute', () => {
    grant(['devices', 'write'], ['devices', 'read']);
    expect(mount(ctx()).hook.result.current.actions).toEqual([]);
  });

  it('hides Keep removing and Stop removing without devices.write', () => {
    grant(['devices', 'execute'], ['devices', 'read']);
    expect(mount(ctx()).hook.result.current.actions.map((a) => a.id)).toEqual(['software-remove']);
  });

  it('Remove from devices on a row opens the removal dialog for that title in the organization shown', async () => {
    const { hook, rerender, byId } = mount(ctx());
    await act(() => byId('software-remove').run({ mode: 'ids', ids: [titleRowId(row())], facts: [] }));
    rerender();
    const dialog = screen.getByTestId('removal-dialog-stub');
    expect(dialog).toHaveAttribute('data-name', 'Zoom');
    expect(dialog).toHaveAttribute('data-vendor', 'Zoom Video');
    expect(dialog).toHaveAttribute('data-org', 'org-1');
    expect(dialog).toHaveAttribute('data-site', 'none');
    expect(hook.result.current.element).not.toBeNull();
  });

  it('under a site, Remove from devices opens the dialog on that site (#14786)', async () => {
    const { rerender, byId } = mount(ctx({ siteId: 'site-1' }));
    await act(() => byId('software-remove').run({ mode: 'ids', ids: [titleRowId(row())], facts: [] }));
    rerender();
    const dialog = screen.getByTestId('removal-dialog-stub');
    expect(dialog).toHaveAttribute('data-org', 'org-1');
    expect(dialog).toHaveAttribute('data-site', 'site-1');
  });

  it('on the bulk bar Remove from devices takes one ticked title and says why above one', () => {
    const remove = mount(ctx()).byId('software-remove');
    expect(gateBulkAction(remove, { mode: 'ids', rows: ticked(1) }).reason).toBeNull();
    expect(gateBulkAction(remove, { mode: 'ids', rows: ticked(2) }).reason).toBe('Remove one application at a time');
  });

  it(`Keep removing and Stop removing act on up to ${KEEP_REMOVING_MAX_TITLES} ticked titles`, async () => {
    const rows = [...ticked(KEEP_REMOVING_MAX_TITLES + 1).values()].map((r) => r.row);
    await readSummaries(rows, rows);
    const { byId } = mount(ctx());
    for (const id of ['keep-removing', 'stop-removing']) {
      expect(byId(id).maxTargets).toBe(KEEP_REMOVING_MAX_TITLES);
      expect(gateBulkAction(byId(id), { mode: 'ids', rows: ticked(KEEP_REMOVING_MAX_TITLES) }).reason).toBeNull();
      expect(gateBulkAction(byId(id), { mode: 'ids', rows: ticked(KEEP_REMOVING_MAX_TITLES + 1) }).reason).not.toBeNull();
    }
  });

  it('with all organizations selected Keep and Stop removing are disabled with the reason; Remove spans organizations', async () => {
    const { rerender, byId } = mount(ctx({ scope: 'all', orgId: null }));
    expect(byId('keep-removing').blockedReason).toBe(CHOOSE_ORG);
    expect(byId('stop-removing').blockedReason).toBe(CHOOSE_ORG);
    expect(byId('software-remove').blockedReason).toBeUndefined();
    await act(() => byId('software-remove').run({ mode: 'ids', ids: [titleRowId(row())], facts: [] }));
    rerender();
    expect(screen.getByTestId('removal-dialog-stub')).toHaveAttribute('data-org', 'all');
  });

  it('Keep removing asks first, then posts the ticked titles for the organization through runAction', async () => {
    const c = ctx();
    const { rerender, byId } = mount(c);
    const titles = [row(), row({ name: 'Tool', vendor: null })];
    await act(() => byId('keep-removing').run({ mode: 'ids', ids: titles.map(titleRowId), facts: [] }));
    rerender();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('software-keep-removing-confirm')).toHaveTextContent('Keep removing 2 applications?');
    expect(screen.getByTestId('software-keep-removing-confirm')).toHaveTextContent(
      'They are denied on the organization\'s "Default Blocklist", or on its "Default Allowlist" where that list decides the devices, and uninstalled from the devices that list governs',
    );

    fetchMock.mockResolvedValueOnce(
      json({ policyId: 'p1', created: false, titles: [], enforcementTurnedOn: true, autoUninstallAlreadyOn: false }),
    );
    fireEvent.click(screen.getByTestId('software-keep-removing-confirm-submit'));
    await waitFor(() => expect(c.refresh).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith('/software-inventory/keep-removing', {
      method: 'POST',
      orgIdOverride: 'org-1',
      body: JSON.stringify({ orgId: 'org-1', titles: [{ name: 'Zoom', vendor: 'Zoom Video' }, { name: 'Tool' }] }),
    });
    expect(runActionSpy.calls).toHaveLength(1);
    expect(showToastMock).toHaveBeenCalledWith({
      type: 'success',
      message: 'Keep removing is on for 2 applications.',
      detail: 'List: "Default Blocklist". Enforcement was off on "Default Blocklist" and is now on.',
    });
  });

  async function keepOne(answer: Record<string, unknown>) {
    const { rerender, byId } = mount(ctx());
    await act(() => byId('keep-removing').run({ mode: 'ids', ids: [titleRowId(row())], facts: [] }));
    rerender();
    fetchMock.mockResolvedValueOnce(json({
      policyId: 'p1', created: false, titles: [], enforcementTurnedOn: false, autoUninstallAlreadyOn: false, ...answer,
    }));
    fireEvent.click(screen.getByTestId('software-keep-removing-confirm-submit'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalled());
    return showToastMock.mock.calls.map((call) => call[0] as { type: string; message: string; detail?: string });
  }

  it('on a Default Blocklist that is not active Keep removing warns that nothing is removed', async () => {
    const toasts = await keepOne({ enforcementTurnedOn: true, autoUninstallAlreadyOn: true, defaultBlocklistInactive: true });
    expect(toasts).toEqual([{
      type: 'warning',
      message: 'Keep removing is on for "Zoom".',
      detail: 'List: "Default Blocklist". Enforcement was off on "Default Blocklist" and is now on. "Default Blocklist" is not active: nothing is removed until it is active again.',
    }]);
  });

  it('Keep removing names the policies the list now overrides and says when the list was not linked, as Deny does', async () => {
    const toasts = await keepOne({
      overrides: [{ policyId: 'p9', name: 'Kiosk rules', mode: 'blocklist', partnerWide: false, configPolicyId: 'c1', configPolicyName: 'Kiosks', deviceCount: 3 }],
      defaultConfigPolicyLink: { linked: false, error: 'It carries other settings.' },
    });
    expect(toasts).toEqual([
      { type: 'success', message: 'Keep removing is on for "Zoom".', detail: 'List: "Default Blocklist".' },
      { type: 'warning', message: '"Default Blocklist" now takes precedence over "Kiosk rules" on this organization\'s devices.' },
      { type: 'warning', message: '"Default Blocklist" was saved, but it was not linked to this organization\'s default configuration policy: It carries other settings.' },
    ]);
  });

  it('Keep removing says on how many devices automatic uninstall had given up and starts again', async () => {
    expect(await keepOne({ devicesRestarted: 7 })).toEqual([{
      type: 'success',
      message: 'Keep removing is on for "Zoom".',
      detail: 'List: "Default Blocklist". Automatic uninstall had given up on 7 devices and starts again there.',
    }]);
  });

  it('Stop removing posts at once and says how many automatic uninstalls it cancelled', async () => {
    const c = ctx();
    await readSummaries([row()], [row()]);
    const { byId } = mount(c);
    fetchMock.mockResolvedValueOnce(
      json({ policyId: 'p1', created: false, titles: [], autoUninstallAlreadyOn: false, cancelled: 3 }),
    );
    await act(() => byId('stop-removing').run({ mode: 'ids', ids: [titleRowId(row())], facts: [] }));
    expect(fetchMock).toHaveBeenCalledWith('/software-inventory/stop-removing', {
      method: 'POST',
      orgIdOverride: 'org-1',
      body: JSON.stringify({ orgId: 'org-1', titles: [{ name: 'Zoom', vendor: 'Zoom Video' }] }),
    });
    expect(showToastMock).toHaveBeenCalledWith({
      type: 'success',
      message: 'Keep removing is off for "Zoom". It stays denied.',
      detail: 'List: "Default Blocklist". Automatic uninstalls cancelled before delivery: 3.',
    });
    expect(c.refresh).toHaveBeenCalledTimes(1);
  });

  // #15430 W5
  it('Keep removing names the Default Allowlist when the answer does', async () => {
    expect(await keepOne({ lists: ['Default Allowlist'], enforcementTurnedOn: true, autoUninstallAlreadyOn: true })).toEqual([{
      type: 'success',
      message: 'Keep removing is on for "Zoom".',
      detail: 'List: "Default Allowlist". Enforcement was off on "Default Allowlist" and is now on. '
        + 'Automatic uninstall is already on for "Default Allowlist". It covers every application that is denied there. On "Default Allowlist" it also covers every application that the list does not name, unless the list allows unknown software.',
    }]);
  });

  async function stopOne(answer: Record<string, unknown>) {
    await readSummaries([row()], [row()]);
    const { byId } = mount(ctx());
    fetchMock.mockResolvedValueOnce(json({ policyId: 'p1', created: false, titles: [{ name: 'Zoom', vendor: 'Zoom Video', outcome: 'changed' }], autoUninstallAlreadyOn: false, ...answer }));
    await act(() => byId('stop-removing').run({ mode: 'ids', ids: [titleRowId(row())], facts: [] }));
    return showToastMock.mock.calls.map((call) => call[0] as { type: string; message: string; detail?: string });
  }

  it('Stop removing names both lists that it changed', async () => {
    expect(await stopOne({ lists: ['Default Allowlist', 'Default Blocklist'], cancelled: 2 })).toEqual([{
      type: 'success',
      message: 'Keep removing is off for "Zoom". It stays denied.',
      detail: 'Lists: "Default Allowlist", "Default Blocklist". Automatic uninstalls cancelled before delivery: 2.',
    }]);
  });

  it.each([
    ['named', { autoUninstallLists: ['Default Allowlist'] }, '"Default Allowlist"', ' On "Default Allowlist" it also covers every application that the list does not name, unless the list allows unknown software.'],
    ['not named', {}, '"Default Blocklist"', ''],
  ])('Stop removing warns of a list that uninstalls everything it denies: %s', async (_what, named, list, more) => {
    expect(await stopOne({ autoUninstallAlreadyOn: true, ...named })).toEqual([{
      type: 'warning',
      message: 'Keep removing is off for "Zoom". It stays denied.',
      detail: `List: "Default Blocklist". Automatic uninstall is still on for ${list}. While the list is active and enforced, it covers every application that is denied there, also without Keep removing.${more}`,
    }]);
  });

  // Round 2: an answer with status 200 that is no object is saved, but says nothing about a list.
  it.each([
    ['no JSON', () => new Response('<html>', { status: 200 })], ['null', () => json(null)], ['a text', () => json('ok')], ['an array', () => json([])],
  ])(
    'an answer that cannot be read names no list: %s', async (_what, unreadable) => {
      await readSummaries([row()], [row()]);
      const c = ctx();
      const { rerender, byId } = mount(c);
      fetchMock.mockResolvedValueOnce(unreadable());
      await act(() => byId('stop-removing').run({ mode: 'ids', ids: [titleRowId(row())], facts: [] }));
      await act(() => byId('keep-removing').run({ mode: 'ids', ids: [titleRowId(row())], facts: [] }));
      rerender();
      fetchMock.mockResolvedValueOnce(unreadable());
      fireEvent.click(screen.getByTestId('software-keep-removing-confirm-submit'));
      const saved = { type: 'success', message: 'Saved. The summary of the changes could not be shown.' };
      await waitFor(() => expect(showToastMock.mock.calls).toEqual([[saved], [saved]]));
      expect(c.refresh).toHaveBeenCalledTimes(2);
    },
  );

  it('Stop removing that changed no list names none', async () => {
    // The server still gives the id of a list, here of an organization that may have only an allowlist.
    expect(await stopOne({ titles: [{ name: 'Zoom', vendor: 'Zoom Video', outcome: 'unchanged' }], cancelled: 0 }))
      .toEqual([{ type: 'success', message: 'Keep removing is off for "Zoom". It stays denied.' }]);
  });

  it('Stop removing that found no list names none', async () => {
    expect(await stopOne({ policyId: null, titles: [] })).toEqual([{ type: 'success', message: 'Keep removing is off for "Zoom". It stays denied.' }]);
  });

  it.each([
    ['the server\'s own words about the Default Allowlist', wouldArmAllowlist, `${wouldArmAllowlist.error} (Example Miner)`],
    ['without titles', { ...wouldArmAllowlist, titles: undefined }, wouldArmAllowlist.error],
    ['that the whole Default Blocklist uninstalls by itself', wouldArmWholeBlocklist, 'Automatic uninstall is on for "Default Blocklist", but enforcement is off. Turning on keep removing would turn enforcement on, and the list would then uninstall by itself everything that is denied on it, now or later. Edit the list in the policy editor instead.'],
    ['the page\'s words about the Default Blocklist', wouldArmBlocklist, 'Enforcement is off on "Default Blocklist", and other applications on it are set to be removed. Turning on keep removing would start removing them too. Edit the list in the policy editor instead. (Paused App)'],
  ])('a refusal that would start more shows %s', async (_what, body, message) => {
    const { rerender, byId } = mount(ctx());
    await act(() => byId('keep-removing').run({ mode: 'ids', ids: [titleRowId(row())], facts: [] }));
    rerender();
    fetchMock.mockResolvedValueOnce(json(body, 409));
    fireEvent.click(screen.getByTestId('software-keep-removing-confirm-submit'));
    await waitFor(() => expect(showToastMock.mock.calls).toEqual([[{ type: 'error', message }]]));
  });

  it("a refusal shows the server's message and leaves the list as it is", async () => {
    const c = ctx();
    await readSummaries([row()], [row()]);
    const { byId } = mount(c);
    fetchMock.mockResolvedValueOnce(json({ error: 'The server says no', code: 'KEEP_REMOVING_APPROVED' }, 409));
    await act(() => byId('stop-removing').run({ mode: 'ids', ids: [titleRowId(row())], facts: [] }));
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(JSON.stringify(showToastMock.mock.calls)).not.toContain('Keep removing is off');
    expect(c.refresh).not.toHaveBeenCalled();
  });

  it('the row menu shows Keep removing or Stop removing by what the status line read, Stop only once it is known to be on', async () => {
    resetTitleRemovalSummaryForTests();
    const { byId } = mount(ctx({ orgId: 'org-1' }));
    const on = row({ name: 'On' });
    const off = row({ name: 'Off' });
    const unknown = row({ name: 'Unknown' });
    expect(byId('keep-removing').visibleFor?.(unknown)).toBe(true);
    expect(byId('stop-removing').visibleFor?.(unknown)).toBe(false);

    useOrgStore.setState({ currentOrgId: 'org-1' } as never);
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
      const { titles } = JSON.parse(init.body) as { titles: Array<{ name: string; vendor?: string }> };
      const data = Object.fromEntries(
        titles.map((t) => [
          softwareRemovalTitleKey(t.name, t.vendor),
          { activeRunIds: [], counts: {}, keepRemoving: t.name === 'On', recentFailures: 0 },
        ]),
      );
      return json({ data });
    });
    const stable = ctx({ orgId: 'org-1' });
    const hook = renderHook(() => useTitleRemovalActions(stable));
    const before = hook.result.current.actions;
    render(<>{[on, off].map((r) => <TitleRemovalStatus key={r.name} row={r} />)}</>);
    await screen.findByTestId('software-title-removal-keep');
    // The answer re-renders the provider, so the row menus are drawn again with it.
    await waitFor(() => expect(hook.result.current.actions).not.toBe(before));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(byId('keep-removing').visibleFor?.(on)).toBe(false);
    expect(byId('stop-removing').visibleFor?.(on)).toBe(true);
    expect(byId('keep-removing').visibleFor?.(off)).toBe(true);
    expect(byId('stop-removing').visibleFor?.(off)).toBe(false);
    useOrgStore.setState({ currentOrgId: null } as never);
  });

  it('Stop removing takes only the ticked titles that keep removing, and counts only those', async () => {
    const kept = row();
    const denied = row({ name: 'Denied' });
    const none = row({ name: 'No policy' });
    await readSummaries([kept, denied, none], [kept]);
    const { byId } = mount(ctx());
    const gate = (...rows: SoftwareTitleRow[]) => gateBulkAction(byId('stop-removing'), {
      mode: 'ids', rows: new Map(rows.map((r) => [titleRowId(r), { row: r, facts: undefined } as unknown as TickedRow<SoftwareTitleRow>])),
    });
    expect(gate(denied, none)).toEqual({ eligible: 0, selected: 2, reason: NOT_KEPT });
    expect(gate(kept, denied, none)).toEqual({ eligible: 1, selected: 3, reason: null });

    fetchMock.mockResolvedValueOnce(json({ policyId: 'p1', created: false, titles: [{ name: 'Zoom', vendor: 'Zoom Video', outcome: 'changed' }], autoUninstallAlreadyOn: false, cancelled: 0 }));
    await act(() => byId('stop-removing').run({ mode: 'ids', ids: [kept, denied, none].map(titleRowId), facts: [] }));
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).titles).toEqual([{ name: 'Zoom', vendor: 'Zoom Video' }]);
    expect(showToastMock).toHaveBeenCalledWith({ type: 'success', message: 'Keep removing is off for "Zoom". It stays denied.', detail: 'List: "Default Blocklist".' });
  });

  it('hides Keep removing and Stop removing once the summary says the caller may not change them; shows both before it answers', async () => {
    resetTitleRemovalSummaryForTests();
    useOrgStore.setState({ currentOrgId: 'org-1' } as never);
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
      const { titles } = JSON.parse(init.body) as { titles: Array<{ name: string; vendor?: string }> };
      const data = Object.fromEntries(titles.map((t) => [
        softwareRemovalTitleKey(t.name, t.vendor),
        { activeRunIds: [], counts: {}, keepRemoving: false, recentFailures: 0 },
      ]));
      return json({ data, keepRemovingAllowed: false });
    });
    const stable = ctx({ orgId: 'org-1' });
    const hook = renderHook(() => useTitleRemovalActions(stable));
    const ids = () => hook.result.current.actions.map((a) => a.id);
    expect(ids()).toEqual(['software-remove', 'keep-removing', 'stop-removing']);
    render(<TitleRemovalStatus row={row()} />);
    await waitFor(() => expect(ids()).toEqual(['software-remove']));
    useOrgStore.setState({ currentOrgId: null } as never);
  });

  it('keeps Keep removing and Stop removing when the summary allows them', async () => {
    resetTitleRemovalSummaryForTests();
    useOrgStore.setState({ currentOrgId: 'org-1' } as never);
    fetchMock.mockImplementation(async () => json({ data: {}, keepRemovingAllowed: true }));
    const stable = ctx({ orgId: 'org-1' });
    const hook = renderHook(() => useTitleRemovalActions(stable));
    render(<TitleRemovalStatus row={row()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => undefined);
    expect(hook.result.current.actions.map((a) => a.id)).toEqual(['software-remove', 'keep-removing', 'stop-removing']);
    useOrgStore.setState({ currentOrgId: null } as never);
  });

  it('a title removal refuses by name has the action disabled with the reason, on the row and the bulk bar (#14796)', async () => {
    const PROTECTED = 'The Breeze agent and Breeze Assist cannot be removed from devices';
    resetTitleRemovalSummaryForTests();
    useOrgStore.setState({ currentOrgId: 'org-1' } as never);
    const refusals: Record<string, string> = { Guarded: 'protected', 'Guarded on': 'protected', 'Star *': 'wildcard' };
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
      const { titles } = JSON.parse(init.body) as { titles: Array<{ name: string; vendor?: string }> };
      return json({ data: Object.fromEntries(titles.map((t) => [softwareRemovalTitleKey(t.name, t.vendor), {
        activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: {}, automatic: {}, keepRemoving: t.name === 'Zoom' || t.name === 'Guarded on', recentFailures: 0, refusal: refusals[t.name] ?? null,
      }])) });
    });
    const stable = ctx({ orgId: 'org-1' });
    const hook = renderHook(() => useTitleRemovalActions(stable));
    const before = hook.result.current.actions;
    const [guarded, guardedOn, star, zoom] = [row({ name: 'Guarded' }), row({ name: 'Guarded on' }), row({ name: 'Star *' }), row()];
    render(<>{[guarded, guardedOn, star, zoom].map((r) => <TitleRemovalStatus key={r.name} row={r} />)}</>);
    await waitFor(() => expect(hook.result.current.actions).not.toBe(before));
    const byId = (id: string) => hook.result.current.actions.find((a) => a.id === id)!;
    const gate = (id: string, ...rows: SoftwareTitleRow[]) => gateBulkAction(byId(id), {
      mode: 'ids', rows: new Map(rows.map((r) => [titleRowId(r), { row: r, facts: undefined } as unknown as TickedRow<SoftwareTitleRow>])),
    });

    for (const id of ['software-remove', 'keep-removing']) {
      expect(byId(id).appliesTo(guarded), id).toEqual({ reason: PROTECTED });
      expect(gate(id, guarded), id).toEqual({ eligible: 0, selected: 1, reason: PROTECTED });
      expect(byId(id).appliesTo(zoom), id).toBe(true);
    }
    // A list that does have a protected title on can still be turned off.
    expect(byId('stop-removing').appliesTo(guardedOn)).toBe(true);
    expect(byId('software-remove').appliesTo(star)).toBe(true);
    expect(byId('keep-removing').appliesTo(star)).toEqual({ reason: expect.stringContaining('contains *') });
    expect(byId('stop-removing').appliesTo(star)).toEqual({ reason: NOT_KEPT });
    expect(byId('stop-removing').appliesTo(zoom)).toBe(true);
    expect(gate('keep-removing', guarded, star, zoom)).toEqual({ eligible: 1, selected: 3, reason: null });

    // What runs is what the bar counted: the refused titles are left out of the confirm.
    await act(() => byId('keep-removing').run({ mode: 'ids', ids: [guarded, star, zoom].map(titleRowId), facts: [] }));
    render(<>{hook.result.current.element}</>);
    expect(screen.getByTestId('software-keep-removing-confirm')).toHaveTextContent('Keep removing "Zoom"?');
    // The dialog is told what the line read, so it can say keep removing is on.
    await act(() => byId('software-remove').run({ mode: 'ids', ids: [titleRowId(zoom)], facts: [] }));
    render(<>{hook.result.current.element}</>);
    expect(screen.getByTestId('removal-dialog-stub')).toHaveAttribute('data-keep', 'true');
    useOrgStore.setState({ currentOrgId: null } as never);
  });

  it('the status line is registered under the badge', () => {
    expect(SOFTWARE_TITLE_STATUS_LINES).toContain(titleRemovalStatusLine);
  });
});

// #15430 W3
describe('the questions of Keep removing', () => {
  const yes = () => fireEvent.click(screen.getByTestId('software-list-question-confirm'));
  const question = () => screen.queryByTestId('software-list-question');
  const keepDialog = () => screen.queryByTestId('software-keep-removing-confirm');
  const sent = (n: number) => JSON.parse(fetchMock.mock.calls[n]![1].body);

  function Harness({ c, onActions }: { c: SoftwareTitleActionContext; onActions: (a: ReturnType<typeof useTitleRemovalActions>['actions']) => void }) {
    const provided = useTitleRemovalActions(c);
    onActions(provided.actions);
    return <>{provided.element}</>;
  }

  async function keep(c: SoftwareTitleActionContext, answer: unknown, status = 409) {
    let actions: ReturnType<typeof useTitleRemovalActions>['actions'] = [];
    const view = render(<Harness c={c} onActions={(a) => { actions = a; }} />);
    const ids = [row(), row({ name: 'Slack', vendor: null })].map(titleRowId);
    await act(async () => { await actions.find((a) => a.id === 'keep-removing')!.run({ mode: 'ids', ids, facts: [] }); });
    fetchMock.mockResolvedValueOnce(json(answer, status));
    await act(async () => fireEvent.click(screen.getByTestId('software-keep-removing-confirm-submit')));
    return { rerender: (next: SoftwareTitleActionContext) => view.rerender(<Harness c={next} onActions={(a) => { actions = a; }} />) };
  }

  beforeEach(() => {
    resetTitleRemovalSummaryForTests();
    fetchMock.mockReset();
    showToastMock.mockReset();
    grant(['devices', 'execute'], ['devices', 'write'], ['devices', 'read']);
    useOrgStore.setState({ currentOrgId: 'org-1', organizations: [{ id: 'org-1', name: 'First Org' }] } as never);
  });

  it('asks both questions after each other and repeats the same titles for the same organization', async () => {
    const c = ctx();
    await keep(c, vendorsQuestion(CODE_A));
    expect(question()).toHaveTextContent('This also denies and keeps removing:');
    expect(showToastMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(CODE_B), 409));
    yes();
    await waitFor(() => expect(question()).toHaveTextContent('MSP Blocklist'));
    fetchMock.mockResolvedValueOnce(json({ policyId: 'p', created: false, titles: [], autoUninstallAlreadyOn: false }));
    yes();
    await waitFor(() => expect(c.refresh).toHaveBeenCalledTimes(1));
    expect(question()).toBeNull();
    expect(keepDialog()).toBeNull();
    expect(sent(0)).not.toHaveProperty('confirm');
    expect(sent(2)).toEqual({ ...sent(0), confirm: { otherVendors: CODE_A, takeover: CODE_B } });
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init.orgIdOverride])).toEqual(Array(3).fill(['/software-inventory/keep-removing', 'org-1']));
    expect(showToastMock).toHaveBeenCalledTimes(1);
  });

  it('Cancel goes back to the titles that were chosen and sends nothing', async () => {
    await keep(ctx(), takeoverQuestion());
    const asked = screen.getByTestId('software-list-question').closest('[role="dialog"]') as HTMLElement;
    fireEvent.click(within(asked).getByRole('button', { name: 'Cancel' }));
    expect(question()).toBeNull();
    expect(keepDialog()).toHaveTextContent('Keep removing 2 applications?');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['organization', (h: Awaited<ReturnType<typeof keep>>) => h.rerender(ctx({ orgId: 'org-2' }))],
    ['site', (h: Awaited<ReturnType<typeof keep>>) => h.rerender(ctx({ siteId: 'site-2' }))],
    ['filter', () => { window.location.hash = '#inventory&q=other'; window.dispatchEvent(new Event('hashchange')); }],
  ])('another %s drops the question', async (_what, change) => {
    window.history.replaceState(null, '', '/software-inventory');
    const h = await keep(ctx(), takeoverQuestion());
    act(() => change(h));
    expect(question()).toBeNull();
  });

  it('Escape on the question closes only the question', async () => {
    await keep(ctx(), takeoverQuestion());
    fireEvent.keyDown(screen.getByTestId('software-list-question').closest('[role="dialog"]')!, { key: 'Escape' });
    expect(question()).toBeNull();
    expect(keepDialog()).toBeTruthy();
  });

  it('closed while its request runs, the question is not put over the page', async () => {
    let actions: ReturnType<typeof useTitleRemovalActions>['actions'] = [];
    render(<Harness c={ctx()} onActions={(a) => { actions = a; }} />);
    await act(async () => { await actions.find((a) => a.id === 'keep-removing')!.run({ mode: 'ids', ids: [titleRowId(row())], facts: [] }); });
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    fireEvent.click(screen.getByTestId('software-keep-removing-confirm-submit'));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await act(async () => answer(json(takeoverQuestion(), 409)));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledTimes(1));
    expect(showToastMock.mock.calls[0]![0]).toMatchObject({ type: 'warning', message: expect.stringContaining('Choose Keep removing there again') });
    expect(question()).toBeNull();
  });

  it.each([
    ['a switched-off list', listOffRefusal, 'Nothing was saved, because this list is switched off: "Default Blocklist". Switch it on under Software Policies, then try again.'],
    ['managed software', managedRefusal, 'Nothing was saved. Breeze installs this application through the configuration policy "Security Baseline". Change it under Configuration Policies first, then try again.'],
  ])('a refusal says where to change it: %s', async (_what, body, message) => {
    await keep(ctx(), body);
    expect(showToastMock.mock.calls).toEqual([[{ type: 'error', message }]]);
    expect(question()).toBeNull();
  });
});
