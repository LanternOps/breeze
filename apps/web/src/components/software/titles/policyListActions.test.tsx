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
const navigateMock = vi.hoisted(() => vi.fn(async () => 'soft'));
vi.mock('../../../lib/navigation', () => ({ navigateTo: navigateMock }));
// #14794: whether a title keeps removing, as the row's status line read it.
const keepRemovingOn = vi.hoisted(() => ({ names: new Set<string>(), inactive: false, site: null as string | null }));
vi.mock('../removal/TitleRemovalStatus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../removal/TitleRemovalStatus')>()),
  knownTitleRemovalSummary: (_orgId: string | null, title: { name: string }, siteId: string | null = null) =>
    keepRemovingOn.names.has(title.name) && siteId === keepRemovingOn.site ? { keepRemoving: true, keepRemovingInactive: keepRemovingOn.inactive } : undefined,
}));

import { SOFTWARE_TITLE_BULK_MAX } from '@breeze/shared';
import { useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { gateBulkAction } from '../../shared/list/BulkBar';
import { usePolicyListTitleActions } from './policyListActions';
import { usePolicyEditorTitleActions } from './createPolicyAction';
import { SOFTWARE_TITLE_ACTION_PROVIDERS, type SoftwareTitleActionContext } from './registry';
import { titleRowId, type SoftwareTitleRow } from './types';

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

function actionsFor(c: SoftwareTitleActionContext) {
  const list = renderHook(() => usePolicyListTitleActions(c)).result.current.actions;
  const create = renderHook(() => usePolicyEditorTitleActions(c)).result.current.actions;
  return [...list, ...create];
}

const byId = (c: SoftwareTitleActionContext, id: string) => {
  const action = actionsFor(c).find((a) => a.id === id);
  if (!action) throw new Error(`no action ${id}`);
  return action;
};

const runOn = (c: SoftwareTitleActionContext, id: string, r: SoftwareTitleRow) =>
  byId(c, id).run({ mode: 'ids', ids: [titleRowId(r)], facts: [] });

describe('software title row actions', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'write' }] } as never });
    fetchMock.mockReset();
    showToastMock.mockReset();
    navigateMock.mockClear();
    runActionSpy.calls = [];
  });

  it.each([
    ['no permission', []],
    ['only what a removal needs', [{ resource: 'devices', action: 'execute' }]],
  ])('Approve, Deny and Clear Status are not offered to a user with %s', (_name, permissions) => {
    useAuthStore.setState({ user: { permissions } as never });
    const { result } = renderHook(() => usePolicyListTitleActions(ctx()));
    expect(result.current.actions).toEqual([]);
  });

  it('Approve, Deny, Clear and Create policy appear in the row menu', () => {
    const c = ctx();
    expect(actionsFor(c).map((a) => [a.id, a.label])).toEqual([
      ['approve', 'Approve'],
      ['deny', 'Deny'],
      ['clear', 'Clear Status'],
      ['createPolicy', 'Create Policy'],
      ['addToPolicy', 'Add to existing policy'],
    ]);
    for (const action of actionsFor(c)) expect(action.surfaces).toContain('row');
    expect(SOFTWARE_TITLE_ACTION_PROVIDERS.slice(0, 2)).toEqual([usePolicyListTitleActions, usePolicyEditorTitleActions]);
  });

  it('Clear is hidden unless the row is allowed or blocked', () => {
    const clear = byId(ctx(), 'clear');
    expect(clear.visibleFor?.(row({ policyStatus: 'allowed' }))).toBe(true);
    expect(clear.visibleFor?.(row({ policyStatus: 'blocked' }))).toBe(true);
    expect(clear.visibleFor?.(row({ policyStatus: 'audit' }))).toBe(false);
    expect(clear.visibleFor?.(row({ policyStatus: 'no_policy' }))).toBe(false);
  });

  it('Clear goes through runAction', async () => {
    const c = ctx();
    fetchMock.mockResolvedValueOnce(json({ success: true }));
    await runOn(c, 'clear', row({ policyStatus: 'allowed' }));
    expect(fetchMock).toHaveBeenCalledWith('/software-inventory/clear', {
      method: 'POST',
      orgIdOverride: 'org-1',
      body: JSON.stringify({ softwareName: 'Zoom', vendor: 'Zoom Video' }),
    });
    expect(runActionSpy.calls).toHaveLength(1);
    expect(runActionSpy.calls[0]).toMatchObject({ errorFallback: 'Failed to clear status' });
    expect(showToastMock).toHaveBeenCalledWith({ type: 'success', message: '"Zoom" policy status cleared' });
    expect(c.refresh).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(json({ error: 'nope' }, 500));
    await runOn(c, 'clear', row({ policyStatus: 'blocked' }));
    expect(showToastMock).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'error', message: 'nope' }));
    expect(c.refresh).toHaveBeenCalledTimes(1);
  });

  it('each action is disabled with "Choose an organization to change its software lists" in all organizations', () => {
    const all = ctx({ scope: 'all', orgId: null });
    for (const id of ['approve', 'deny', 'clear']) expect(byId(all, id).blockedReason).toBe(CHOOSE_ORG);
    // Create policy opens the policy editor, which has its own scope choice; it is not a default-list write.
    expect(byId(all, 'createPolicy').blockedReason).toBeUndefined();
    for (const action of actionsFor(ctx())) expect(action.blockedReason).toBeUndefined();
  });

  it('Approve and Deny write the title to the default list and refresh the list', async () => {
    const c = ctx();
    fetchMock.mockResolvedValue(json({ success: true }));
    await runOn(c, 'approve', row());
    expect(fetchMock).toHaveBeenLastCalledWith('/software-inventory/approve', {
      method: 'POST',
      orgIdOverride: 'org-1',
      body: JSON.stringify({ softwareName: 'Zoom', vendor: 'Zoom Video' }),
    });
    expect(showToastMock).toHaveBeenLastCalledWith({ type: 'success', message: '"Zoom" approved and allowed' });
    await runOn(c, 'deny', row());
    expect(fetchMock).toHaveBeenLastCalledWith('/software-inventory/deny', {
      method: 'POST',
      orgIdOverride: 'org-1',
      body: JSON.stringify({ softwareName: 'Zoom', vendor: 'Zoom Video' }),
    });
    expect(showToastMock).toHaveBeenLastCalledWith({ type: 'success', message: '"Zoom" added to blocklist' });
    expect(c.refresh).toHaveBeenCalledTimes(2);
  });

  // #14797
  it('Approve says whether the title is allowed or was only taken off the blocklist', async () => {
    const c = ctx();
    fetchMock.mockResolvedValueOnce(json({ success: true, policyId: 'allow-1', approval: 'allowed' }));
    await runOn(c, 'approve', row({ policyStatus: 'blocked' }));
    expect(showToastMock).toHaveBeenLastCalledWith({ type: 'success', message: '"Zoom" approved and allowed' });

    showToastMock.mockClear();
    fetchMock.mockResolvedValueOnce(json({ success: true, policyId: 'block-1', approval: 'taken_off_blocklist', uninstallsCancelled: 3 }));
    await runOn(c, 'approve', row({ policyStatus: 'blocked' }));
    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(showToastMock).toHaveBeenCalledWith({
      type: 'success',
      message:
        '"Zoom" taken off the blocklist. It was not added to the allowlist, because another software policy decides for this organization\'s devices.',
      detail: 'Automatic uninstalls cancelled before delivery: 3.',
    });
    expect(c.refresh).toHaveBeenCalledTimes(2);
  });

  it('Approve says which other rules still cover the title, and only of one that uninstalls it that it can still be removed', async () => {
    const c = ctx();
    fetchMock.mockResolvedValueOnce(json({
      success: true, policyId: 'block-1', approval: 'taken_off_blocklist',
      stillCoveredBy: [{ name: 'Zoom*', vendor: null, removes: true }, { name: 'Zoom', vendor: 'Zoom Inc', removes: false }],
    }));
    await runOn(c, 'approve', row({ policyStatus: 'blocked' }));
    expect(showToastMock.mock.calls.slice(-2)).toEqual([
      [{ type: 'warning', message: '"Zoom" is still covered by another rule on the Default Blocklist: Zoom*. It can still be removed.' }],
      [{ type: 'warning', message: '"Zoom" is still blocked by another rule on the Default Blocklist: Zoom (Zoom Inc).' }],
    ]);

    showToastMock.mockClear();
    fetchMock.mockResolvedValueOnce(json({
      success: true, policyId: 'allow-1', approval: 'allowed', stillCoveredBy: [{ name: 'Zoom*', vendor: null, removes: false }],
    }));
    await runOn(c, 'approve', row({ policyStatus: 'blocked' }));
    expect(showToastMock).toHaveBeenCalledTimes(2);
    expect(showToastMock).toHaveBeenLastCalledWith({ type: 'warning', message: '"Zoom" is still blocked by another rule on the Default Blocklist: Zoom*.' });
  });

  it("a 409 placement refusal toasts the row's message", async () => {
    const c = ctx();
    fetchMock.mockResolvedValueOnce(
      json(
        {
          error: 'would not apply',
          code: 'SOFTWARE_POLICY_WOULD_NOT_APPLY',
          policyName: 'Default Allowlist',
          sameMode: true,
          winners: [{ policyId: 'p2', name: 'MSP Allowlist', mode: 'allowlist', partnerWide: false, configPolicyId: 'c1', configPolicyName: 'Baseline', deviceCount: 3 }],
        },
        409,
      ),
    );
    await runOn(c, 'approve', row());
    expect(showToastMock).toHaveBeenCalledTimes(1);
    const toast = showToastMock.mock.calls[0]![0] as { type: string; message: string };
    expect(toast.type).toBe('error');
    expect(toast.message).toContain('"Default Allowlist" would apply to no devices');
    expect(toast.message).toContain('Add the title to "MSP Allowlist" in Software Policies instead.');
    expect(c.refresh).not.toHaveBeenCalled();
  });

  it('the defaultConfigPolicyLink note is kept', async () => {
    const c = ctx();
    fetchMock.mockResolvedValueOnce(
      json({
        success: true,
        overrides: [{ policyId: 'p3', name: 'Old Blocklist', mode: 'blocklist', partnerWide: true, configPolicyId: 'c2', configPolicyName: null, deviceCount: 1 }],
        defaultConfigPolicyLink: { linked: false, error: 'it carries Privileged Access settings' },
      }),
    );
    await runOn(c, 'deny', row());
    const messages = showToastMock.mock.calls.map(([t]) => t as { type: string; message: string });
    expect(messages).toContainEqual({
      type: 'warning',
      message: '"Default Blocklist" now takes precedence over partner-wide "Old Blocklist" on this organization\'s devices.',
    });
    expect(messages).toContainEqual({
      type: 'warning',
      message:
        '"Default Blocklist" was saved, but it was not linked to this organization\'s default configuration policy: it carries Privileged Access settings',
    });
    expect(c.refresh).toHaveBeenCalledTimes(1);
  });

  it('Create policy opens the policy editor with the title as a blocklist entry', async () => {
    const c = ctx();
    await runOn(c, 'createPolicy', row());
    expect(c.openPolicies).toHaveBeenCalledWith({ titles: [{ name: 'Zoom', vendor: 'Zoom Video' }], mode: 'blocklist' });
    await runOn(c, 'createPolicy', row({ vendor: null }));
    expect(c.openPolicies).toHaveBeenLastCalledWith({ titles: [{ name: 'Zoom', vendor: null }], mode: 'blocklist' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a failure that is not an API answer toasts the action failure and does not refresh', async () => {
    const c = ctx();
    fetchMock.mockImplementationOnce(() => {
      throw new Error('request could not be built');
    });
    await runOn(c, 'approve', row());
    // runAction turns a thrown request into its own error toast with the fallback.
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Failed to approve' }));
    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(c.refresh).not.toHaveBeenCalled();
  });

  it('a not-linked default list is noted on its own, with no reason given', async () => {
    const c = ctx();
    fetchMock.mockResolvedValueOnce(json({ success: true, defaultConfigPolicyLink: { linked: false } }));
    await runOn(c, 'approve', row());
    const warnings = showToastMock.mock.calls.map(([t]) => t as { type: string; message: string }).filter((t) => t.type === 'warning');
    expect(warnings).toEqual([
      {
        type: 'warning',
        message: '"Default Allowlist" was saved, but it was not linked to this organization\'s default configuration policy: ',
      },
    ]);
  });

  it('no action sets sameOrg', () => {
    for (const action of actionsFor(ctx())) expect(action.sameOrg).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Bulk surface, "all matching" and the organization pin (#7947 W3).
// ---------------------------------------------------------------------------

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

type Actions = ReturnType<typeof usePolicyListTitleActions>['actions'];

function Harness({ c, onActions }: { c: SoftwareTitleActionContext; onActions: (a: Actions) => void }) {
  const provided = usePolicyListTitleActions(c);
  onActions(provided.actions);
  return <>{provided.element}</>;
}

function mountHarness(c: SoftwareTitleActionContext) {
  let current: Actions = [];
  const onActions = (a: Actions) => {
    current = a;
  };
  const view = render(<Harness c={c} onActions={onActions} />);
  return {
    action: (id: string) => {
      const found = current.find((a) => a.id === id);
      if (!found) throw new Error(`no action ${id}`);
      return found;
    },
    rerender: (next: SoftwareTitleActionContext) => view.rerender(<Harness c={next} onActions={onActions} />),
  };
}

function bulkResult(overrides: Record<string, unknown> = {}) {
  return {
    batchId: 'b-1',
    total: 2,
    succeeded: 2,
    unchanged: 0,
    skipped: 0,
    failed: 0,
    skippedReasons: {},
    results: [],
    ...overrides,
  };
}

function matchingQuery(orgId: string = ORG_A) {
  return { orgId, search: 'zo', policyStatus: ['no_policy' as const], sort: { by: 'name' as const, order: 'asc' as const }, limit: 50, offset: 0 };
}

function resolution(overrides: Record<string, unknown> = {}) {
  return {
    eligibleIds: [
      { name: 'Zoom', vendor: 'Zoom Video' },
      { name: 'Slack', vendor: null },
    ],
    eligibleCount: 2,
    maxTargets: SOFTWARE_TITLE_BULK_MAX,
    overCap: false,
    blockReason: null,
    skipped: {},
    deviceReportedFields: [],
    ...overrides,
  };
}

const bulkCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/software-inventory/bulk');

const TWO_TITLES = [titleRowId(row()), titleRowId(row({ name: 'Slack', vendor: null }))];

/** Approve or Deny of ticked titles, answered with yes. */
async function runTicked(c: SoftwareTitleActionContext, id: string, ids: string[]) {
  const h = mountHarness(c);
  await act(() => h.action(id).run({ mode: 'ids', ids, facts: [] }));
  fireEvent.click(await screen.findByTestId('software-titles-ticked-confirm-submit'));
  await waitFor(() => expect(screen.queryByTestId('software-titles-ticked-confirm')).toBeNull());
}

describe('software title bulk actions', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'write' }] } as never });
    fetchMock.mockReset();
    showToastMock.mockReset();
    runActionSpy.calls = [];
    useOrgStore.setState({
      organizations: [
        { id: ORG_A, name: 'First Org' },
        { id: ORG_B, name: 'Second Org' },
      ] as never,
    });
  });

  it('with one organization the bar offers Approve, Deny, Clear', () => {
    const bulk = actionsFor(ctx({ orgId: ORG_A })).filter((a) => a.surfaces.includes('bulk'));
    expect(bulk.map((a) => a.id)).toEqual(['approve', 'deny', 'clear', 'createPolicy', 'addToPolicy']);
    for (const action of bulk) {
      expect(action.blockedReason).toBeUndefined();
      const gate = gateBulkAction(action, {
        mode: 'ids',
        rows: new Map([[titleRowId(row()), { row: row({ policyStatus: 'allowed' }), facts: null }]]),
      });
      expect(gate.reason).toBeNull();
    }
    // The policy editor draws every title: ticked rows only, and a list a person can read (#15264).
    for (const id of ['createPolicy', 'addToPolicy']) expect(byId(ctx(), id)).toMatchObject({ matching: false, maxTargets: 100 });
  });

  it('maxTargets is SOFTWARE_TITLE_BULK_MAX', () => {
    for (const id of ['approve', 'deny', 'clear']) expect(byId(ctx(), id).maxTargets).toBe(SOFTWARE_TITLE_BULK_MAX);
  });

  it('Clear applies only to a title on a list', () => {
    const clear = byId(ctx(), 'clear');
    expect(clear.appliesTo(row({ policyStatus: 'allowed' }))).toBe(true);
    expect(clear.appliesTo(row({ policyStatus: 'blocked' }))).toBe(true);
    expect(clear.appliesTo(row({ policyStatus: 'no_policy' }))).toEqual({ reason: expect.any(String) });
    expect(clear.appliesTo(row({ policyStatus: 'audit' }))).toEqual({ reason: expect.any(String) });
  });

  it.each(['approve', 'deny', 'clear'])('%s of one title is sent for the organization of the list', async (id) => {
    fetchMock.mockResolvedValueOnce(json({ success: true }));
    await runOn(ctx({ orgId: ORG_B }), id, row({ policyStatus: 'allowed' }));
    expect(fetchMock.mock.calls).toEqual([[`/software-inventory/${id}`, expect.objectContaining({ orgIdOverride: ORG_B })]]);
  });

  it.each(['approve', 'deny', 'clear'])('%s of one title without a known organization is refused in words', async (id) => {
    const c = ctx({ orgId: null });
    await runOn(c, id, row({ policyStatus: 'allowed' }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(showToastMock).toHaveBeenCalledWith({ type: 'error', message: CHOOSE_ORG });
    expect(c.refresh).not.toHaveBeenCalled();
  });

  // F14: "all matching" asked before; ticked titles were written at once.
  it.each([
    ['approve', 'Approve 2 applications?', 'Approved titles are permitted where they are installed'],
    ['deny', 'Deny 2 applications?', 'Denied titles go on the default blocklist of the organization'],
  ])('%s of ticked titles asks first, with their names, the organization and what it means', async (id, question, meaning) => {
    useOrgStore.setState({ organizations: [{ id: ORG_A, name: 'First Org' }] as never });
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    await act(() => h.action(id).run({ mode: 'ids', ids: TWO_TITLES, facts: [] }));
    expect(fetchMock).not.toHaveBeenCalled();
    const dialog = await screen.findByTestId('software-titles-ticked-confirm');
    expect(dialog).toHaveTextContent(question);
    expect(dialog).toHaveTextContent('Zoom');
    expect(dialog).toHaveTextContent('Slack');
    expect(dialog).toHaveTextContent('Organization: First Org');
    expect(dialog).toHaveTextContent(meaning);

    // Another organization in the header changes nothing about the question that is open.
    h.rerender(ctx({ orgId: ORG_B }));
    fetchMock.mockResolvedValueOnce(json(bulkResult()));
    fireEvent.click(screen.getByTestId('software-titles-ticked-confirm-submit'));
    await waitFor(() => expect(bulkCalls()).toHaveLength(1));
    expect(bulkCalls()[0]![1]).toMatchObject({ orgIdOverride: ORG_A });
    expect(JSON.parse(bulkCalls()[0]![1].body).action).toBe(id);
    await waitFor(() => expect(screen.queryByTestId('software-titles-ticked-confirm')).toBeNull());
  });

  it('the question says for each title whose it is, that all versions are meant, and for whom it holds', async () => {
    useOrgStore.setState({ organizations: [{ id: ORG_A, name: 'First Org' }] as never });
    const h = mountHarness(ctx({ orgId: ORG_A }));
    await act(() => h.action('deny').run({ mode: 'ids', ids: TWO_TITLES, facts: [] }));
    const dialog = await screen.findByTestId('software-titles-ticked-confirm');
    expect(within(dialog).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Slack: every publisher, all versions',
      'Zoom: Zoom Video, all versions',
    ]);
    expect(dialog).toHaveTextContent('This holds for the whole organization First Org, on every device of every site.');
  });

  it('the question about all matching titles says the same', async () => {
    useOrgStore.setState({ organizations: [{ id: ORG_A, name: 'First Org' }] as never });
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(resolution()));
    await act(() => h.action('deny').run({ mode: 'matching', query: matchingQuery(), excluded: [] }));
    const dialog = await screen.findByTestId('software-titles-bulk-confirm');
    expect(dialog).toHaveTextContent('Slack: every publisher, all versions');
    expect(dialog).toHaveTextContent('Zoom: Zoom Video, all versions');
    expect(dialog).toHaveTextContent('This holds for the whole organization First Org');
    expect(dialog).toHaveTextContent('Denied titles go on the default blocklist');
  });

  it.each([['approve', 'Approve Slack?'], ['deny', 'Deny Slack?']])(
    '%s of one title without a publisher asks first: it takes every title of that name', async (id, question) => {
      const c = ctx({ orgId: ORG_A });
      const h = mountHarness(c);
      await act(() => h.action(id).run({ mode: 'ids', ids: [titleRowId(row({ name: 'Slack', vendor: null }))], facts: [] }));
      expect(fetchMock).not.toHaveBeenCalled();
      const dialog = await screen.findByTestId('software-titles-ticked-confirm');
      expect(dialog).toHaveTextContent(question);
      expect(dialog).toHaveTextContent('Slack: every publisher, all versions');
      fetchMock.mockResolvedValueOnce(json({ success: true }));
      fireEvent.click(screen.getByTestId('software-titles-ticked-confirm-submit'));
      await waitFor(() => expect(c.refresh).toHaveBeenCalledTimes(1));
      expect(fetchMock.mock.calls[0]).toEqual([`/software-inventory/${id}`, {
        method: 'POST', orgIdOverride: ORG_A, body: JSON.stringify({ softwareName: 'Slack' }),
      }]);
    });

  it('Cancel on the question about ticked titles writes nothing', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    await act(() => h.action('deny').run({ mode: 'ids', ids: TWO_TITLES, facts: [] }));
    await screen.findByTestId('software-titles-ticked-confirm');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('software-titles-ticked-confirm')).toBeNull());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a late answer to one question leaves the next one open', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    let answer!: (res: unknown) => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await act(() => h.action('approve').run({ mode: 'ids', ids: TWO_TITLES, facts: [] }));
    const submit = await screen.findByTestId('software-titles-ticked-confirm-submit');
    fireEvent.click(submit);
    fireEvent.keyDown(submit, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('software-titles-ticked-confirm')).toBeNull());
    await act(() => h.action('deny').run({ mode: 'ids', ids: TWO_TITLES, facts: [] }));
    expect(await screen.findByTestId('software-titles-ticked-confirm')).toHaveTextContent('Deny 2 applications?');
    await act(async () => { answer(json(bulkResult())); });
    await waitFor(() => expect(screen.getByTestId('software-titles-ticked-confirm-submit')).toBeEnabled());
    expect(screen.getByTestId('software-titles-ticked-confirm')).toHaveTextContent('Deny 2 applications?');
  });

  it('the question names ten titles and counts the others', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    const ids = Array.from({ length: 13 }, (_, i) => titleRowId(row({ name: `App ${String(i + 1).padStart(2, '0')}` })));
    await act(() => h.action('approve').run({ mode: 'ids', ids, facts: [] }));
    const dialog = await screen.findByTestId('software-titles-ticked-confirm');
    expect(dialog).toHaveTextContent('App 10');
    expect(dialog).not.toHaveTextContent('App 11');
    expect(dialog).toHaveTextContent('and 3 more');
  });

  it('ticked titles go in one bulk request pinned to the organization', async () => {
    const c = ctx({ orgId: ORG_A });
    fetchMock.mockResolvedValueOnce(json(bulkResult()));
    await runTicked(c, 'approve', TWO_TITLES);
    expect(bulkCalls()).toHaveLength(1);
    const [, init] = bulkCalls()[0]!;
    expect(init).toMatchObject({ method: 'POST', orgIdOverride: ORG_A });
    expect(JSON.parse(init.body)).toEqual({
      action: 'approve',
      titles: [
        { name: 'Zoom', vendor: 'Zoom Video' },
        { name: 'Slack', vendor: null },
      ],
    });
    expect(runActionSpy.calls).toHaveLength(1);
    expect(c.refresh).toHaveBeenCalledTimes(1);
  });

  it('the result toast shows succeeded, unchanged, skipped and failed counts', async () => {
    const c = ctx({ orgId: ORG_A });
    fetchMock.mockResolvedValueOnce(
      json(bulkResult({ total: 7, succeeded: 3, unchanged: 2, skipped: 1, failed: 1, skippedReasons: { NOT_FOUND: 1 } })),
    );
    await runTicked(c, 'deny', [titleRowId(row()), titleRowId(row({ name: 'Slack' }))]);
    expect(showToastMock).toHaveBeenCalledTimes(1);
    const toast = showToastMock.mock.calls[0]![0] as { type: string; message: string; detail: string };
    expect(toast.type).toBe('warning');
    expect(toast.message).toBe('3 of 7 changed');
    expect(toast.detail).toContain("1 skipped: not in this organization's inventory");
    expect(toast.detail).toContain('1 could not be changed');
    expect(toast.detail).toContain('2 already set that way');
  });

  it('GOVERNED_BY_OTHER_POLICY is named in the details', async () => {
    const c = ctx({ orgId: ORG_A });
    fetchMock.mockResolvedValueOnce(
      json(
        bulkResult({
          results: [
            { id: { name: 'Zoom', vendor: 'Zoom Video' }, outcome: 'succeeded', code: 'GOVERNED_BY_OTHER_POLICY' },
            { id: { name: 'Slack', vendor: null }, outcome: 'succeeded' },
          ],
        }),
      ),
    );
    await byId(c, 'clear').run({ mode: 'ids', ids: [titleRowId(row()), titleRowId(row({ name: 'Slack', vendor: null }))], facts: [] });
    const toast = showToastMock.mock.calls[0]![0] as { message: string; detail?: string };
    expect(toast.message).toBe('2 changed');
    expect(toast.detail).toContain('1 still governed by another software policy');
  });

  it('a bulk placement refusal toasts the reason and does not refresh', async () => {
    const c = ctx({ orgId: ORG_A });
    fetchMock.mockResolvedValueOnce(
      json({ error: 'would not apply', code: 'SOFTWARE_POLICY_WOULD_NOT_APPLY', policyName: 'Default Allowlist', sameMode: true, winners: [] }, 409),
    );
    await runTicked(c, 'approve', [titleRowId(row()), titleRowId(row({ name: 'Slack' }))]);
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(c.refresh).not.toHaveBeenCalled();
  });

  it("in all organizations the bar's actions are disabled with the OD-5 reason", () => {
    const all = ctx({ scope: 'all', orgId: null });
    for (const id of ['approve', 'deny', 'clear']) {
      const gate = gateBulkAction(byId(all, id), { mode: 'matching', selected: 40, count: null });
      expect(gate.reason).toBe(CHOOSE_ORG);
      const ids = gateBulkAction(byId(all, id), {
        mode: 'ids',
        rows: new Map([[titleRowId(row()), { row: row({ policyStatus: 'allowed' }), facts: null }]]),
      });
      expect(ids.reason).toBe(CHOOSE_ORG);
    }
  });

  it('alreadyApplied is shown in the confirmation', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(resolution({ skipped: { alreadyApplied: 5, excluded: 1 } })));
    await act(() => h.action('approve').run({ mode: 'matching', query: matchingQuery(), excluded: [titleRowId(row({ name: 'Teams' }))] }));
    const dialog = await screen.findByTestId('software-titles-bulk-confirm');
    expect(within(dialog).getByText('Approve the matching titles?')).toBeTruthy();
    expect(within(dialog).getByText('Titles to change: 2')).toBeTruthy();
    expect(within(dialog).getByText('Already set that way, skipped: 5')).toBeTruthy();
    expect(within(dialog).getByText('Unticked, skipped: 1')).toBeTruthy();
    expect(within(dialog).getByText('Organization: First Org')).toBeTruthy();
    // Nothing is written before the confirm.
    expect(bulkCalls()).toHaveLength(0);
  });

  it('the confirm sends the resolved keys, not the filter', async () => {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    fetchMock.mockResolvedValueOnce(json(resolution()));
    await act(() => h.action('approve').run({ mode: 'matching', query: matchingQuery(), excluded: [] }));
    fetchMock.mockResolvedValueOnce(json(bulkResult()));
    fireEvent.click(await screen.findByTestId('software-titles-bulk-confirm-submit'));
    await waitFor(() => expect(bulkCalls()).toHaveLength(1));
    const [, init] = bulkCalls()[0]!;
    expect(JSON.parse(init.body)).toEqual({
      action: 'approve',
      titles: [
        { name: 'Zoom', vendor: 'Zoom Video' },
        { name: 'Slack', vendor: null },
      ],
    });
    await waitFor(() => expect(c.refresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('software-titles-bulk-confirm')).toBeNull();
  });

  it('over the cap at resolution the confirm says why and cannot be pressed', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(resolution({ eligibleIds: [], eligibleCount: 1204, overCap: true })));
    await act(() => h.action('deny').run({ mode: 'matching', query: matchingQuery(), excluded: [] }));
    const dialog = await screen.findByTestId('software-titles-bulk-confirm');
    expect(within(dialog).getByText('Deny takes up to 1,000; 1,204 are eligible. Narrow the filter.')).toBeTruthy();
    const submit = screen.getByTestId('software-titles-bulk-confirm-submit');
    expect(submit.hasAttribute('disabled') || submit.getAttribute('aria-disabled') === 'true').toBe(true);
  });

  it('a resolution with no title left to change says so and cannot be confirmed', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(resolution({ eligibleIds: [], eligibleCount: 0, skipped: { alreadyApplied: 9 } })));
    await act(() => h.action('clear').run({ mode: 'matching', query: matchingQuery(), excluded: [] }));
    const dialog = await screen.findByTestId('software-titles-bulk-confirm');
    expect(within(dialog).getByText('No matching title would change.')).toBeTruthy();
    expect(within(dialog).getByText('Already set that way, skipped: 9')).toBeTruthy();
    const submit = screen.getByTestId('software-titles-bulk-confirm-submit');
    expect(submit.hasAttribute('disabled') || submit.getAttribute('aria-disabled') === 'true').toBe(true);
  });

  it('Cancel closes the confirm and writes nothing', async () => {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    fetchMock.mockResolvedValueOnce(json(resolution()));
    await act(() => h.action('approve').run({ mode: 'matching', query: matchingQuery(), excluded: [] }));
    const dialog = await screen.findByTestId('software-titles-bulk-confirm');
    expect(dialog).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('software-titles-bulk-confirm')).toBeNull());
    expect(bulkCalls()).toHaveLength(0);
    expect(c.refresh).not.toHaveBeenCalled();
  });

  it('a refused confirm toasts once, closes and does not refresh', async () => {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    fetchMock.mockResolvedValueOnce(json(resolution()));
    await act(() => h.action('deny').run({ mode: 'matching', query: matchingQuery(), excluded: [] }));
    fetchMock.mockResolvedValueOnce(json({ error: 'Organization is managed by Breeze' }, 403));
    fireEvent.click(await screen.findByTestId('software-titles-bulk-confirm-submit'));
    await waitFor(() => expect(screen.queryByTestId('software-titles-bulk-confirm')).toBeNull());
    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(c.refresh).not.toHaveBeenCalled();
  });

  it('MOVED_FROM_OTHER_LIST names the list the titles left', async () => {
    const moved = bulkResult({
      results: [
        { id: { name: 'Zoom', vendor: 'Zoom Video' }, outcome: 'succeeded', code: 'MOVED_FROM_OTHER_LIST' },
        { id: { name: 'Slack', vendor: null }, outcome: 'succeeded' },
      ],
    });
    const ids = [titleRowId(row()), titleRowId(row({ name: 'Slack', vendor: null }))];
    fetchMock.mockResolvedValueOnce(json(moved));
    await runTicked(ctx({ orgId: ORG_A }), 'approve', ids);
    expect((showToastMock.mock.calls[0]![0] as { detail: string }).detail).toContain('1 taken off "Default Blocklist"');
    fetchMock.mockResolvedValueOnce(json(moved));
    await runTicked(ctx({ orgId: ORG_A }), 'deny', ids);
    expect((showToastMock.mock.calls[1]![0] as { detail: string }).detail).toContain('1 taken off "Default Allowlist"');
  });

  // #14797
  it('a bulk Approve counts the titles allowed and the titles taken off the blocklist', async () => {
    const ids = [titleRowId(row()), titleRowId(row({ name: 'Slack', vendor: null }))];
    const detail = () => (showToastMock.mock.lastCall![0] as { detail: string }).detail;
    fetchMock.mockResolvedValueOnce(json(bulkResult({ approval: { allowed: 2, takenOffBlocklist: 0 } })));
    await runTicked(ctx({ orgId: ORG_A }), 'approve', ids);
    expect(detail()).toBe('2 approved and allowed');

    fetchMock.mockResolvedValueOnce(json(bulkResult({
      succeeded: 1, skipped: 1, skippedReasons: { ALLOWLIST_WOULD_NOT_APPLY: 1 }, approval: { allowed: 0, takenOffBlocklist: 1 },
    })));
    await runTicked(ctx({ orgId: ORG_A }), 'approve', ids);
    expect(detail()).toBe(
      '1 skipped: the Default Allowlist would apply to no devices · 1 taken off the Default Blocklist, not added to the Default Allowlist',
    );
  });

  it('a bulk request that fails before any answer toasts the action failure and does not refresh', async () => {
    const c = ctx({ orgId: ORG_A });
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await runTicked(c, 'approve', [titleRowId(row()), titleRowId(row({ name: 'Slack' }))]);
    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Failed to approve' }));
    expect(c.refresh).not.toHaveBeenCalled();
  });

  it('a written batch whose summary cannot be shown still refreshes and does not read as a failure', async () => {
    const c = ctx({ orgId: ORG_A });
    fetchMock.mockResolvedValueOnce(json(bulkResult()));
    showToastMock.mockImplementationOnce(() => {
      throw new Error('toast failed');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await runTicked(c, 'approve', [titleRowId(row()), titleRowId(row({ name: 'Slack' }))]);
    expect(showToastMock).toHaveBeenLastCalledWith({
      type: 'success',
      message: 'Saved. The summary of the changes could not be shown.',
    });
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(c.refresh).toHaveBeenCalledTimes(1);
  });

  it('a resolution that fails toasts the reason and opens nothing', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json({ error: 'Organization not found' }, 404));
    await act(() => h.action('clear').run({ mode: 'matching', query: matchingQuery(), excluded: [] }));
    expect(showToastMock).toHaveBeenCalledWith({ type: 'error', message: 'Organization not found' });
    expect(screen.queryByTestId('software-titles-bulk-confirm')).toBeNull();
  });

  it('switching organization while the confirm is open writes to the confirmed organization', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(resolution()));
    await act(() => h.action('approve').run({ mode: 'matching', query: matchingQuery(ORG_A), excluded: [] }));
    await screen.findByTestId('software-titles-bulk-confirm');
    // The switcher moves to another organization with the dialog still open.
    h.rerender(ctx({ orgId: ORG_B }));
    expect(within(screen.getByTestId('software-titles-bulk-confirm')).getByText('Organization: First Org')).toBeTruthy();
    fetchMock.mockResolvedValueOnce(json(bulkResult()));
    fireEvent.click(screen.getByTestId('software-titles-bulk-confirm-submit'));
    await waitFor(() => expect(bulkCalls()).toHaveLength(1));
    expect(bulkCalls()[0]![1]).toMatchObject({ orgIdOverride: ORG_A });
    // The resolution read was pinned the same way.
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ orgIdOverride: ORG_A });
  });
});

// ---------------------------------------------------------------------------
// #14794: Clear on a title that keeps removing asks first, and every Clear
// toast says how many automatic uninstalls it cancelled.
// ---------------------------------------------------------------------------

describe('Clear on a title with keep removing on', () => {
  const CANCELLED_DETAIL = 'Automatic uninstalls cancelled before delivery: 2.';

  beforeEach(() => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'write' }] } as never });
    fetchMock.mockReset();
    showToastMock.mockReset();
    runActionSpy.calls = [];
    keepRemovingOn.names = new Set(['Zoom']);
    keepRemovingOn.inactive = false;
    keepRemovingOn.site = null;
    useOrgStore.setState({ organizations: [{ id: ORG_A, name: 'First Org' }] as never });
  });

  it('a row Clear asks first, says what ends, and writes only on confirm', async () => {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    await act(async () => {
      await h.action('clear').run({ mode: 'ids', ids: [titleRowId(row({ policyStatus: 'blocked' }))], facts: [] });
    });
    expect(fetchMock).not.toHaveBeenCalled();
    const dialog = await screen.findByTestId('software-clear-keep-removing-confirm');
    expect(within(dialog).getByText('Clear the status of "Zoom"?')).toBeInTheDocument();
    expect(dialog).toHaveTextContent('Keep removing ends');
    expect(dialog).toHaveTextContent('automatic uninstalls that no device has picked up yet are cancelled');

    fetchMock.mockResolvedValueOnce(json({ success: true, cleared: true, uninstallsCancelled: 2 }));
    fireEvent.click(screen.getByTestId('software-clear-keep-removing-confirm-submit'));
    await waitFor(() => expect(c.refresh).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith('/software-inventory/clear', {
      method: 'POST',
      orgIdOverride: ORG_A,
      body: JSON.stringify({ softwareName: 'Zoom', vendor: 'Zoom Video' }),
    });
    expect(showToastMock).toHaveBeenCalledWith({
      type: 'success',
      message: '"Zoom" policy status cleared',
      detail: CANCELLED_DETAIL,
    });
    expect(screen.queryByTestId('software-clear-keep-removing-confirm')).not.toBeInTheDocument();
  });

  it('a confirmed Clear the API refuses toasts once, closes and does not refresh', async () => {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    await act(async () => {
      await h.action('clear').run({ mode: 'ids', ids: [titleRowId(row({ policyStatus: 'blocked' }))], facts: [] });
    });
    await screen.findByTestId('software-clear-keep-removing-confirm');
    fetchMock.mockResolvedValueOnce(json({ error: 'nope' }, 500));
    fireEvent.click(screen.getByTestId('software-clear-keep-removing-confirm-submit'));
    await waitFor(() => expect(screen.queryByTestId('software-clear-keep-removing-confirm')).not.toBeInTheDocument());
    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'nope' }));
    expect(c.refresh).not.toHaveBeenCalled();
  });

  it('Cancel closes the confirm and writes nothing', async () => {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    await act(async () => {
      await h.action('clear').run({ mode: 'ids', ids: [titleRowId(row({ policyStatus: 'blocked' }))], facts: [] });
    });
    await screen.findByTestId('software-clear-keep-removing-confirm');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('software-clear-keep-removing-confirm')).not.toBeInTheDocument());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(c.refresh).not.toHaveBeenCalled();
  });

  it('a Clear does not say that keep removing ends on a deactivated list, which it leaves as it is', async () => {
    keepRemovingOn.inactive = true;
    const c = ctx({ orgId: ORG_A });
    fetchMock.mockResolvedValueOnce(json({ success: true, cleared: true }));
    await runOn(c, 'clear', row({ policyStatus: 'allowed' }));
    await waitFor(() => expect(c.refresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('software-clear-keep-removing-confirm')).not.toBeInTheDocument();
  });

  it('a title without keep removing clears at once, and the toast still counts what was cancelled', async () => {
    keepRemovingOn.names = new Set();
    const c = ctx({ orgId: ORG_A });
    fetchMock.mockResolvedValueOnce(json({ success: true, cleared: true, uninstallsCancelled: 2 }));
    await runOn(c, 'clear', row({ policyStatus: 'blocked' }));
    expect(showToastMock).toHaveBeenCalledWith({
      type: 'success',
      message: '"Zoom" policy status cleared',
      detail: CANCELLED_DETAIL,
    });
    expect(c.refresh).toHaveBeenCalledTimes(1);
  });

  it('a bulk Clear with any ticked title that keeps removing confirms once for the batch', async () => {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    await act(async () => {
      await h.action('clear').run({
        mode: 'ids',
        ids: [titleRowId(row({ policyStatus: 'blocked' })), titleRowId(row({ name: 'Slack', vendor: null, policyStatus: 'allowed' }))],
        facts: [],
      });
    });
    expect(fetchMock).not.toHaveBeenCalled();
    const dialog = await screen.findByTestId('software-clear-keep-removing-confirm');
    expect(within(dialog).getByText('Clear the status of 2 applications?')).toBeInTheDocument();

    fetchMock.mockResolvedValueOnce(json(bulkResult({ uninstallsCancelled: 2 })));
    fireEvent.click(screen.getByTestId('software-clear-keep-removing-confirm-submit'));
    await waitFor(() => expect(c.refresh).toHaveBeenCalledTimes(1));
    expect(bulkCalls()).toHaveLength(1);
    expect(JSON.parse(bulkCalls()[0]![1].body)).toEqual({
      action: 'clear',
      titles: [
        { name: 'Zoom', vendor: 'Zoom Video' },
        { name: 'Slack', vendor: null },
      ],
    });
    const toast = showToastMock.mock.calls[0]![0] as { detail?: string };
    expect(toast.detail).toContain(CANCELLED_DETAIL);
  });

  it('the "all matching" Clear confirm says so when a resolved title keeps removing', async () => {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    fetchMock.mockResolvedValueOnce(json(resolution()));
    await act(() => h.action('clear').run({ mode: 'matching', query: matchingQuery(), excluded: [] }));
    expect(await screen.findByTestId('software-titles-bulk-confirm')).toHaveTextContent('Keep removing ends');
  });

  it.each([
    ['titles of other pages that keep removing', 3, true],
    ['none that does', 0, false],
  ])('the "all matching" Clear confirm goes by the server\'s count: %s', async (_name, keepRemovingCount, warns) => {
    keepRemovingOn.names = new Set();
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json({ ...resolution(), keepRemovingCount }));
    await act(() => h.action('clear').run({ mode: 'matching', query: matchingQuery(), excluded: [] }));
    const dialog = await screen.findByTestId('software-titles-bulk-confirm');
    if (warns) expect(dialog).toHaveTextContent('Keep removing ends');
    else expect(dialog).not.toHaveTextContent('Keep removing ends');
  });

  it('switching organization while the question about one title is open writes to the organization it was asked for', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    await act(async () => {
      await h.action('clear').run({ mode: 'ids', ids: [titleRowId(row({ policyStatus: 'blocked' }))], facts: [] });
    });
    await screen.findByTestId('software-clear-keep-removing-confirm');
    h.rerender(ctx({ orgId: ORG_B }));
    fetchMock.mockResolvedValueOnce(json({ success: true, cleared: true }));
    fireEvent.click(screen.getByTestId('software-clear-keep-removing-confirm-submit'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0]).toEqual(['/software-inventory/clear', expect.objectContaining({ orgIdOverride: ORG_A })]);
  });

  it('on a site view Clear asks too, for one title and for all matching', async () => {
    keepRemovingOn.site = 'site-1';
    const h = mountHarness(ctx({ orgId: ORG_A, siteId: 'site-1' }));
    await act(async () => {
      await h.action('clear').run({ mode: 'ids', ids: [titleRowId(row({ policyStatus: 'blocked' }))], facts: [] });
    });
    await screen.findByTestId('software-clear-keep-removing-confirm');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(json(resolution()));
    await act(() => h.action('clear').run({ mode: 'matching', query: { ...matchingQuery(), siteId: 'site-1' }, excluded: [] }));
    expect(await screen.findByTestId('software-titles-bulk-confirm')).toHaveTextContent('Keep removing ends');
  });

  it('Approve and Deny of one title never ask, keep removing or not', async () => {
    const c = ctx({ orgId: ORG_A });
    fetchMock.mockResolvedValue(json({ success: true }));
    await runOn(c, 'approve', row({ policyStatus: 'blocked' }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
