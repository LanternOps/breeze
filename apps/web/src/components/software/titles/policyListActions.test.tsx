import { orgSwitchKeptHash } from '../../../lib/orgSwitch';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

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
// The removals a status line counted as queued, by organization, title and site.
const queuedRemovals = vi.hoisted(() => new Map<string, number>());
const applyOrgSwitchMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../../lib/orgSwitch', async (original) => ({
  ...(await original<typeof import('../../../lib/orgSwitch')>()),
  applyOrgSwitch: applyOrgSwitchMock,
}));
vi.mock('../removal/TitleRemovalStatus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../removal/TitleRemovalStatus')>()),
  knownTitleRemovalSummary: (orgId: string | null, title: { name: string }, siteId: string | null = null) => {
    const queued = queuedRemovals.get(`${orgId}|${title.name}|${siteId ?? ''}`);
    if (queued !== undefined) return { keepRemoving: false, counts: { queued } };
    return keepRemovingOn.names.has(title.name) && siteId === keepRemovingOn.site ? { keepRemoving: true, keepRemovingInactive: keepRemovingOn.inactive } : undefined;
  },
}));

import { SOFTWARE_TITLE_BULK_MAX } from '@breeze/shared';
import { useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { gateBulkAction } from '../../shared/list/BulkBar';
import { usePolicyListTitleActions } from './policyListActions';
import { useCreatePolicyTitleAction } from './createPolicyAction';
import { SOFTWARE_TITLE_ACTION_PROVIDERS, type SoftwareTitleActionContext } from './registry';
import { titleRowId, type SoftwareTitleRow } from './types';
import {
  CODE_A, CODE_B, listOffRefusal, managedRefusal, notReadyRefusal, requiredRefusal, takeoverQuestion, vendorsQuestion, wouldNotApplyRefusal,
} from './listAnswers.fixture';
import { parseListHash } from '../../shared/list/useListHashState';
import { readDrawerHash, readSiteHash, SOFTWARE_APP_DEVICES_HASH_PREFIX } from '../softwareDeviceList';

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
  const create = renderHook(() => useCreatePolicyTitleAction(c)).result.current.actions;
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
    ]);
    for (const action of actionsFor(c)) expect(action.surfaces).toContain('row');
    expect(SOFTWARE_TITLE_ACTION_PROVIDERS.slice(0, 2)).toEqual([usePolicyListTitleActions, useCreatePolicyTitleAction]);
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
    expect(showToastMock).toHaveBeenLastCalledWith({ type: 'success', message: '"Zoom" denied.' });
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
        '"Zoom" is no longer denied on "Default Blocklist". The approval itself was not recorded, because this organization has no active "Default Allowlist".',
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
    // One answer, one toast: what still denies the title stands in the message, the removing rule first.
    expect(showToastMock.mock.calls).toEqual([[{
      type: 'warning',
      message: 'The denial of "Zoom" itself was taken off "Default Blocklist". The approval itself was not recorded, because this organization has no active "Default Allowlist". '
        + 'Another rule that can uninstall it still denies "Zoom": Zoom*. Another rule still denies "Zoom": Zoom (Zoom Inc).',
      duration: 0,
    }]]);

    showToastMock.mockClear();
    fetchMock.mockResolvedValueOnce(json({
      success: true, policyId: 'allow-1', approval: 'allowed', stillCoveredBy: [{ name: 'Zoom*', vendor: null, removes: false }],
    }));
    await runOn(c, 'approve', row({ policyStatus: 'blocked' }));
    expect(showToastMock.mock.calls).toEqual([[{
      type: 'warning', message: '"Zoom" approved. Another rule still denies "Zoom": Zoom*.', duration: 0,
    }]]);
  });

  it.each([
    ['one title', [row()]],
    ['many titles', [row(), row({ name: 'Slack', vendor: null })]],
  ])('Approve without a Default Allowlist says what is missing and where to create it: %s', async (_what, rows) => {
    const c = ctx({ orgId: ORG_A });
    fetchMock.mockResolvedValueOnce(json({ error: 'server text', code: 'SOFTWARE_ANSWER_NOT_STORABLE' }, 409));
    await approveTicked(c, rows);
    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: 'Nothing was saved. This organization has no "Default Allowlist". Create an allowlist with this name under Software Policies, then try again.',
    }));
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
    expect(c.openPolicies).toHaveBeenCalledWith({ name: 'Zoom', vendor: 'Zoom Video', mode: 'blocklist' });
    await runOn(c, 'createPolicy', row({ vendor: null }));
    expect(c.openPolicies).toHaveBeenLastCalledWith({ name: 'Zoom', vendor: undefined, mode: 'blocklist' });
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

  it('a not-linked default list is noted on its own after a Deny, with no reason given', async () => {
    const c = ctx();
    fetchMock.mockResolvedValueOnce(json({ success: true, defaultConfigPolicyLink: { linked: false } }));
    await runOn(c, 'deny', row());
    const warnings = showToastMock.mock.calls.map(([t]) => t as { type: string; message: string }).filter((t) => t.type === 'warning');
    expect(warnings).toEqual([
      {
        type: 'warning',
        message: '"Default Blocklist" was saved, but it was not linked to this organization\'s default configuration policy: ',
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

/** Approve of one title with a publisher runs at once; of several, or without a publisher, it asks first. */
const approveTicked = (c: SoftwareTitleActionContext, rows: SoftwareTitleRow[]) =>
  rows.length === 1 && rows[0]!.vendor ? runOn(c, 'approve', rows[0]!) : runTicked(c, 'approve', rows.map(titleRowId));

describe('software title bulk actions', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'write' }] } as never });
    fetchMock.mockReset();
    showToastMock.mockReset();
    runActionSpy.calls = [];
    useOrgStore.setState({
      currentOrgId: ORG_A,
      organizations: [
        { id: ORG_A, name: 'First Org' },
        { id: ORG_B, name: 'Second Org' },
      ] as never,
    });
  });

  it('with one organization the bar offers Approve, Deny, Clear', () => {
    const bulk = actionsFor(ctx({ orgId: ORG_A })).filter((a) => a.surfaces.includes('bulk'));
    expect(bulk.map((a) => a.id)).toEqual(['approve', 'deny', 'clear']);
    for (const action of bulk) {
      expect(action.blockedReason).toBeUndefined();
      const gate = gateBulkAction(action, {
        mode: 'ids',
        rows: new Map([[titleRowId(row()), { row: row({ policyStatus: 'allowed' }), facts: null }]]),
      });
      expect(gate.reason).toBeNull();
    }
    // Create policy opens one title in the editor: never a bulk action.
    expect(byId(ctx(), 'createPolicy').surfaces).toEqual(['row']);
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
    ['deny', 'Deny 2 applications?', 'Denied titles are blocked on the organization\'s default lists ("Default Blocklist", "Default Allowlist"), whichever of them decides a device.'],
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
    expect(dialog).toHaveTextContent(
      'Denied titles are blocked on the organization\'s default lists ("Default Blocklist", "Default Allowlist"), whichever of them decides a device. A denial wins over an approval.',
    );
  });

  it('approve of one title without a publisher asks first: it takes every title of that name', async () => {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    await act(() => h.action('approve').run({ mode: 'ids', ids: [titleRowId(row({ name: 'Slack', vendor: null }))], facts: [] }));
    expect(fetchMock).not.toHaveBeenCalled();
    const dialog = await screen.findByTestId('software-titles-ticked-confirm');
    expect(dialog).toHaveTextContent('Approve Slack?');
    expect(dialog).toHaveTextContent('Slack: every publisher, all versions');
    fetchMock.mockResolvedValueOnce(json({ success: true }));
    fireEvent.click(screen.getByTestId('software-titles-ticked-confirm-submit'));
    await waitFor(() => expect(c.refresh).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0]).toEqual(['/software-inventory/approve', {
      method: 'POST', orgIdOverride: ORG_A, body: JSON.stringify({ softwareName: 'Slack' }),
    }]);
  });

  it('deny of one title without a publisher leaves the question to the server, which names the other publishers', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(vendorsQuestion(CODE_A), 409));
    await act(async () => { await h.action('deny').run({ mode: 'ids', ids: [titleRowId(row({ vendor: null }))], facts: [] }); });
    expect(screen.queryByTestId('software-titles-ticked-confirm')).toBeNull();
    expect(screen.getByTestId('software-list-question')).toHaveTextContent('"Zoom" from Zoom Video');
  });

  it('Cancel on the question about ticked titles writes nothing', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    await act(() => h.action('deny').run({ mode: 'ids', ids: TWO_TITLES, facts: [] }));
    await screen.findByTestId('software-titles-ticked-confirm');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('software-titles-ticked-confirm')).toBeNull());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a question stays open until its answer is there, and the next one is a question of its own', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    let answer!: (res: unknown) => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await act(() => h.action('approve').run({ mode: 'ids', ids: TWO_TITLES, facts: [] }));
    const submit = await screen.findByTestId('software-titles-ticked-confirm-submit');
    fireEvent.click(submit);
    fireEvent.keyDown(submit, { key: 'Escape' });
    expect(screen.getByTestId('software-titles-ticked-confirm')).toHaveTextContent('Approve 2 applications?');
    await act(async () => { answer(json(bulkResult())); });
    await waitFor(() => expect(screen.queryByTestId('software-titles-ticked-confirm')).toBeNull());
    await act(() => h.action('deny').run({ mode: 'ids', ids: TWO_TITLES, facts: [] }));
    expect(await screen.findByTestId('software-titles-ticked-confirm')).toHaveTextContent('Deny 2 applications?');
    expect(screen.getByTestId('software-titles-ticked-confirm-submit')).not.toHaveAttribute('aria-disabled', 'true');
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
    // A title that a rule already requires stays required (`alreadyRequired`).
    expect(within(dialog).getByText('Approved titles are permitted where they are installed. Approve makes no title required; a title that was required before stays required.')).toBeTruthy();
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
    expect((showToastMock.mock.calls[0]![0] as { detail: string }).detail).toContain('1 no longer denied on "Default Blocklist"');
    fetchMock.mockResolvedValueOnce(json(moved));
    await runTicked(ctx({ orgId: ORG_A }), 'deny', ids);
    expect((showToastMock.mock.calls[1]![0] as { detail: string }).detail).toContain('1 no longer allowed on "Default Allowlist"');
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
      '1 skipped: "Default Allowlist" would apply to no devices · 1 no longer denied on "Default Blocklist", approval not recorded',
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

// ---------------------------------------------------------------------------
// #15430: what an Approve did, as one toast for one title and for many.
// ---------------------------------------------------------------------------

describe('what an Approve did', () => {
  type Shown = { type: string; message: string; detail?: string; duration?: number; action?: { label: string; onClick: () => void } };
  const SITE = '33333333-3333-4333-8333-333333333333';
  const TWO = [row(), row({ name: 'Slack', vendor: null })];
  const organizations = [
    { id: ORG_A, name: 'First Org' },
    { id: ORG_B, name: 'Second Org' },
  ] as never;

  beforeEach(() => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'write' }] } as never });
    fetchMock.mockReset();
    showToastMock.mockReset();
    navigateMock.mockClear();
    applyOrgSwitchMock.mockClear();
    queuedRemovals.clear();
    keepRemovingOn.names = new Set();
    useOrgStore.setState({ currentOrgId: ORG_A, organizations });
    window.history.replaceState(null, '', '/software-inventory');
  });

  /** The one toast of the answer; more than one, or none, fails. */
  function onlyToast(): Shown {
    expect(showToastMock).toHaveBeenCalledTimes(1);
    return showToastMock.mock.calls[0]![0] as Shown;
  }

  async function approveOne(answer: Record<string, unknown>, c = ctx({ orgId: ORG_A }), r = row()): Promise<Shown> {
    fetchMock.mockResolvedValueOnce(json({ success: true, policyId: 'p-1', approval: 'allowed', ...answer }));
    await approveTicked(c, [r]);
    expect(c.refresh).toHaveBeenCalledTimes(1);
    return onlyToast();
  }

  async function approveMany(answer: Record<string, unknown>, c = ctx({ orgId: ORG_A })): Promise<Shown> {
    fetchMock.mockResolvedValueOnce(json(bulkResult(answer)));
    await approveTicked(c, TWO);
    expect(c.refresh).toHaveBeenCalledTimes(1);
    return onlyToast();
  }

  async function approveMatching(answer: Record<string, unknown>): Promise<Shown> {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    fetchMock.mockResolvedValueOnce(json(resolution()));
    await act(() => h.action('approve').run({ mode: 'matching', query: matchingQuery(), excluded: [] }));
    fetchMock.mockResolvedValueOnce(json(bulkResult(answer)));
    fireEvent.click(await screen.findByTestId('software-titles-bulk-confirm-submit'));
    await waitFor(() => expect(c.refresh).toHaveBeenCalledTimes(1));
    return onlyToast();
  }

  describe('an answer without the new fields reads as today', () => {
    it('one title', async () => {
      expect(await approveOne({})).toEqual({ type: 'success', message: '"Zoom" approved and allowed' });
    });
    it('many titles', async () => {
      expect(await approveMany({ approval: { allowed: 2, takenOffBlocklist: 0 } })).toEqual({
        type: 'success', message: '2 changed', detail: '2 approved and allowed',
      });
    });
    it('all matching', async () => {
      expect(await approveMatching({})).toEqual({ type: 'success', message: '2 changed' });
    });
  });

  describe('the notes on the default list are part of the one toast', () => {
    const notes = {
      overrides: [{ policyId: 'p3', name: 'Old Blocklist', mode: 'blocklist', partnerWide: true, configPolicyId: 'c2', configPolicyName: null, deviceCount: 1 }],
      defaultConfigPolicyLink: { linked: false, error: 'it carries Privileged Access settings' },
    };
    const notLinked = '"Default Allowlist" was saved, but it was not linked to this organization\'s default configuration policy';
    const overridden = '"Default Allowlist" now takes precedence over partner-wide "Old Blocklist" on this organization\'s devices.';

    it('one title', async () => {
      expect(await approveOne(notes)).toEqual({
        type: 'warning',
        message: `"Zoom" approved and allowed. ${notLinked}: it carries Privileged Access settings.`,
        detail: `Organization: First Org · ${overridden}`,
        duration: 0,
      });
    });

    it('many titles', async () => {
      const shown = await approveMany(notes);
      expect(shown).toMatchObject({ type: 'warning', message: `2 changed. ${notLinked}: it carries Privileged Access settings.`, duration: 0 });
      expect(shown.detail).toContain(overridden);
    });

    it('a failed link without a reason, and one with a sentence as its reason', async () => {
      expect((await approveOne({ defaultConfigPolicyLink: { linked: false } })).message).toBe(`"Zoom" approved and allowed. ${notLinked}.`);
      showToastMock.mockClear();
      expect((await approveOne({ defaultConfigPolicyLink: { linked: false, error: 'It is locked.' } })).message)
        .toBe(`"Zoom" approved and allowed. ${notLinked}: It is locked.`);
    });

    it('policies that are only overridden are good to know, not a warning', async () => {
      expect(await approveOne({ overrides: notes.overrides, defaultConfigPolicyLink: { linked: true } })).toEqual({
        type: 'success', message: '"Zoom" approved and allowed', detail: overridden,
      });
    });
  });

  it('a field that is null does not hide what the others say', async () => {
    const none = { reach: null, waitingRemovals: null, alreadyRequired: null, alsoAllows: null, switchedOffLists: null, overrides: null, defaultConfigPolicyLink: null, uninstallsCancelled: null };
    const rules = [{ name: 'Zoom*', vendor: null, removes: true }];
    expect(await approveOne({ ...none, stillCoveredBy: rules })).toMatchObject({
      type: 'warning', message: expect.stringContaining('can uninstall it still denies "Zoom": Zoom*.'),
    });
    showToastMock.mockClear();
    expect(await approveMany({ ...none, approval: null, stillCovered: [{ title: { name: 'Zoom', vendor: null }, rules }] })).toMatchObject({
      type: 'warning', message: expect.stringContaining('1 title is still denied by another rule that can uninstall it: Zoom*.'),
    });
  });

  describe('a title that a rule still denies is not called allowed', () => {
    const rules = [{ name: 'Zoom*', vendor: null, removes: false }];

    it('one title', async () => {
      expect((await approveOne({ stillCoveredBy: rules })).message).toBe('"Zoom" approved. Another rule still denies "Zoom": Zoom*.');
    });

    it('one title that a rule also requires: that goes to the detail', async () => {
      const shown = await approveOne({ stillCoveredBy: rules, alreadyRequired: 1 });
      expect(shown.message).toBe('"Zoom" approved. Another rule still denies "Zoom": Zoom*.');
      expect(shown.detail).toContain('1 title was already allowed and required. Its rule stays.');
    });

    it('one title that was only taken off the blocklist still says so', async () => {
      const { message } = await approveOne({ approval: 'taken_off_blocklist', stillCoveredBy: rules });
      expect(message).toBe('The denial of "Zoom" itself was taken off "Default Blocklist". The approval itself was not recorded, because this organization has no active "Default Allowlist". '
        + 'Another rule still denies "Zoom": Zoom*.');
    });

    it('many titles: neither the sentence nor the count says so', async () => {
      const { message, detail } = await approveMany({
        approval: { allowed: 1, takenOffBlocklist: 1 }, stillCovered: [{ title: { name: 'Zoom', vendor: null }, rules }],
      });
      expect(message).toBe('2 changed. 1 title is still denied by another rule: Zoom*.');
      // The answer does not say which title was taken off, so the words are true for either.
      expect(detail).toBe('Organization: First Org · 1 approved · own denial taken off "Default Blocklist": 1, approval not recorded');
    });

    it.each([
      ['MOVED_FROM_OTHER_LIST', undefined, 'own denial taken off "Default Blocklist": 1 · 1 no longer denied on "Default Blocklist"'],
      ['TAKEN_OFF_BLOCKLIST', { allowed: 0, takenOffBlocklist: 2 },
        'own denial taken off "Default Blocklist": 1, approval not recorded · 1 no longer denied on "Default Blocklist", approval not recorded'],
    ])('many titles, each told apart: %s', async (code, approval, said) => {
      const { detail } = await approveMany({
        ...(approval ? { approval } : {}),
        results: [
          { id: { name: 'Zoom', vendor: 'Zoom Video' }, outcome: 'succeeded', code },
          { id: { name: 'Slack', vendor: null }, outcome: 'succeeded', code },
        ],
        // A title of the answer with no rule left counts as free.
        stillCovered: [{ title: { name: 'Zoom', vendor: 'Zoom Video' }, rules }, { title: { name: 'Slack', vendor: null }, rules: [] }],
      });
      expect(detail).toBe(`Organization: First Org · ${said}`);
    });
  });

  it('a part of the detail loses its full stop before the next one', async () => {
    expect((await approveMany({ alreadyRequired: 1, approval: { allowed: 2, takenOffBlocklist: 0 } })).detail)
      .toBe('1 title was already allowed and required. Its rule stays · 2 approved and allowed');
  });

  it('an organization keeps the full stop of its name', async () => {
    useOrgStore.setState({ organizations: [{ id: ORG_A, name: 'Example Inc.' }] as never });
    expect((await approveOne({ waitingRemovals: 1, uninstallsCancelled: 4 })).detail).toMatch(/^Organization: Example Inc\. · /);
  });

  it('a title that a rule already requires says that the rule stays', async () => {
    expect(await approveOne({ alreadyRequired: 1 })).toEqual({
      type: 'success', message: '"Zoom" approved. A rule already allows and requires it, and stays.',
    });
  });

  it.each([
    [1, '1 title was already allowed and required. Its rule stays.'],
    [1200, '1,200 titles were already allowed and required. Their rules stay.'],
  ])('many titles count the %i that a rule already requires', async (alreadyRequired, text) => {
    expect((await approveMany({ alreadyRequired })).detail).toBe(text);
  });

  it('another policy decides on devices: the policies are named, most devices first, one without a name as "another policy"', async () => {
    const shown = await approveOne({ reach: { decidedElsewhere: 1206, by: [{ name: 'MSP Allowlist', deviceCount: 1200 }, { name: null, deviceCount: 6 }] } });
    expect(shown).toEqual({
      type: 'success',
      message: '"Zoom" approved and allowed',
      detail: '1,206 devices in the organization follow another software policy, so this answer changes nothing there: "MSP Allowlist" (1,200), another policy (6).',
    });
  });

  it('one device, and no policy that the reader may see', async () => {
    const { detail } = await approveOne({ reach: { decidedElsewhere: 1, by: [{ name: null, deviceCount: 1 }] } });
    expect(detail).toBe('1 device in the organization follows another software policy, so this answer changes nothing there.');
  });

  it('many policies are cut to three, with the number of the others', async () => {
    const by = ['A', 'B', 'C', 'D', 'E'].map((name) => ({ name, deviceCount: 1 }));
    const { detail } = await approveMany({ reach: { decidedElsewhere: 5, by } });
    expect(detail).toContain('"A" (1), "B" (1), "C" (1) and 2 more.');
  });

  it('a removal that a person ordered and that waits is a warning in the message', async () => {
    expect(await approveOne({ waitingRemovals: 1 })).toEqual({
      type: 'warning',
      message: '"Zoom" approved and allowed. 1 device in the organization still waits for an uninstall of "Zoom" that a person ordered. Approve does not cancel it.',
      detail: 'Organization: First Org',
      duration: 0,
    });
    showToastMock.mockClear();
    const many = await approveMany({ waitingRemovals: 3 });
    expect(many.type).toBe('warning');
    expect(many.message).toBe('2 changed. 3 devices in the organization still wait for uninstalls that a person ordered. Approve does not cancel them.');
    expect(many.duration).toBe(0);
  });

  it.each([
    ['denied', 'The switched-off list "Default Blocklist" still holds "Zoom" as denied.', '1 of the titles as denied', '2 of the titles as denied'],
    ['approved', 'The switched-off list "Default Blocklist" still holds "Zoom" as approved.', '1 of the titles as approved', '2 of the titles as approved'],
  ])('a switched-off list that holds the title as %s is named, and is no warning', async (answer, one, manyOne, manyOther) => {
    const list = (titleCount: number) => ({ switchedOffLists: [{ name: 'Default Blocklist', answer, titleCount }] });
    const shown = await approveOne(list(1));
    expect(shown).toMatchObject({ type: 'success', message: `"Zoom" approved and allowed. ${one}`, duration: 0 });
    showToastMock.mockClear();
    expect((await approveMany(list(1))).message).toBe(`2 changed. The switched-off list "Default Blocklist" still holds ${manyOne}.`);
    showToastMock.mockClear();
    expect((await approveMany(list(2))).message).toBe(`2 changed. The switched-off list "Default Blocklist" still holds ${manyOther}.`);
  });

  it('a rule without a vendor names the other vendors it allows, and gives no total when the server cut the list', async () => {
    const title = { name: 'Slack', vendor: null };
    const of = (n: number) => ({ alsoAllows: [{ title, vendors: Array.from({ length: n }, (_, i) => `V${i + 1}`) }] });
    const slack = row({ name: 'Slack', vendor: null });
    expect((await approveOne(of(2), undefined, slack)).detail).toBe('The rule has no vendor, so it also allows "Slack" from V1, V2.');
    showToastMock.mockClear();
    expect((await approveOne(of(5), undefined, slack)).detail).toBe('The rule has no vendor, so it also allows "Slack" from V1, V2, V3 and 2 more.');
    showToastMock.mockClear();
    expect((await approveOne(of(50), undefined, slack)).detail).toBe('The rule has no vendor, so it also allows "Slack" from V1, V2, V3 and others.');
  });

  it('many titles name the ones a rule without a vendor allows more widely, and no total at the limit of 50', async () => {
    const titles = (n: number) => ({
      alsoAllows: Array.from({ length: n }, (_, i) => ({ title: { name: `T${i + 1}`, vendor: null }, vendors: ['V1', 'V2'] })),
    });
    expect((await approveMany(titles(1))).detail).toBe('Rules without a vendor also allow the same name from other vendors: T1 (V1, V2).');
    showToastMock.mockClear();
    const cut = (await approveMany(titles(50))).detail!;
    expect(cut).toBe('Rules without a vendor also allow the same name from other vendors: T1 (V1, V2), T2 (V1, V2), T3 (V1, V2) and others.');
  });

  it('many titles still denied: the titles are counted once per kind, the rule that uninstalls comes first', async () => {
    const wild = { name: 'Z*', vendor: null, removes: true };
    const shown = await approveMany({
      stillCovered: [
        { title: { name: 'Zoom', vendor: 'Zoom Video' }, rules: [{ name: 'Zoom', vendor: null, removes: false }, wild] },
        { title: { name: 'Zed', vendor: null }, rules: [wild] },
      ],
    });
    expect(shown.type).toBe('warning');
    expect(shown.message).toBe(
      '2 changed. 2 titles are still denied by another rule that can uninstall them: Z*. '
      + '1 title is still denied by another rule: Zoom.',
    );
  });

  it('with everything to say there is one toast: what still removes first, then what waits, then the list, the rest in the detail', async () => {
    const shown = await approveOne({
      alreadyRequired: 1,
      uninstallsCancelled: 4,
      reach: { decidedElsewhere: 5, by: [{ name: 'MSP Allowlist', deviceCount: 5 }] },
      waitingRemovals: 2,
      switchedOffLists: [{ name: 'Default Blocklist', answer: 'denied', titleCount: 1 }],
      alsoAllows: [{ title: { name: 'Zoom', vendor: null }, vendors: ['Zoom Inc'] }],
      stillCoveredBy: [{ name: 'Zoom', vendor: 'Zoom Inc', removes: false }, { name: 'Zoom*', vendor: null, removes: true }],
    });
    const order = [shown.message, shown.detail!].join('\n');
    const at = ['"Zoom" approved.', 'can uninstall it', '2 devices in the organization still wait', 'Another rule still denies', 'switched-off list', '\nOrganization: First Org', '"MSP Allowlist" (5)', 'from Zoom Inc', 'already allowed and required', 'cancelled before delivery: 4']
      .map((part) => order.indexOf(part));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(shown.type).toBe('warning');
  });

  it('titles skipped with the new codes say why, and what to do', async () => {
    const { type, message, detail, duration, action } = await approveMany({
      total: 5, succeeded: 2, skipped: 3, skippedReasons: { SOFTWARE_ANSWER_NOT_STORABLE: 2, SOFTWARE_DEFAULT_LIST_OFF: 1 },
    });
    expect(type).toBe('warning');
    expect([duration, action?.label]).toEqual([0, 'Show inactive policies']);
    // In the message, with what a person has to act on.
    expect(message).toBe(
      '2 of 5 changed. 2 skipped: there is no Default Allowlist; create one under Software Policies. '
      + '1 skipped: the default list that could take the answer is switched off.',
    );
    expect(detail).toBe('Organization: First Org');
  });

  it('titles skipped only because the list is switched off, beside ones taken off the blocklist', async () => {
    const { message, detail, action } = await approveMany({
      total: 3, succeeded: 1, skipped: 2, approval: { allowed: 0, takenOffBlocklist: 1 },
      skippedReasons: { SOFTWARE_DEFAULT_LIST_OFF: 1, GOVERNED_BY_OTHER_POLICY: 1 },
    });
    expect(message).toBe('1 of 3 changed. 1 skipped: the default list that could take the answer is switched off.');
    // The other reasons stay where they were.
    expect(detail).toMatch(/^Organization: First Org · 1 skipped: /);
    expect(detail).not.toContain('switched off');
    expect(action?.label).toBe('Show inactive policies');
  });

  it('"all matching" that comes to one title still says that a rule requires it', async () => {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    fetchMock.mockResolvedValueOnce(json(resolution({ eligibleIds: [{ name: 'Zoom', vendor: 'Zoom Video' }] })));
    await act(() => h.action('approve').run({ mode: 'matching', query: matchingQuery(), excluded: [] }));
    fetchMock.mockResolvedValueOnce(json(bulkResult({ total: 1, succeeded: 1, alreadyRequired: 1 })));
    fireEvent.click(await screen.findByTestId('software-titles-bulk-confirm-submit'));
    await waitFor(() => expect(c.refresh).toHaveBeenCalledTimes(1));
    expect(onlyToast().detail).toMatch(/already allowed and required/);
  });

  it.each([
    ['one title', [TWO[0]!]],
    ['many titles', TWO],
  ])('the refusal SOFTWARE_DEFAULT_LIST_OFF names the list and says what to do: %s', async (_what, rows) => {
    const c = ctx({ orgId: ORG_A });
    fetchMock.mockResolvedValueOnce(json({ error: 'server text', code: 'SOFTWARE_DEFAULT_LIST_OFF', lists: ['Default Allowlist'] }, 409));
    await approveTicked(c, rows);
    expect(onlyToast()).toMatchObject({
      type: 'error',
      message: 'Nothing was saved, because this list is switched off: "Default Allowlist". Switch it on under Software Policies, then try again.',
    });
    expect(c.refresh).not.toHaveBeenCalled();
  });

  it("a refusal without the list's name shows the server's own words", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'server text', code: 'SOFTWARE_DEFAULT_LIST_OFF' }, 409));
    await runOn(ctx({ orgId: ORG_A }), 'approve', row());
    expect(onlyToast().message).toBe('server text');
  });

  it('an answer that cannot be described is still saved: it does not read as a failure, and the list refreshes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const shown = await approveOne({ reach: { decidedElsewhere: 2, by: 'broken' } });
    expect(shown).toEqual({ type: 'success', message: 'Saved. The summary of the changes could not be shown.' });
  });

  describe('the link', () => {
    const waiting = { waitingRemovals: 2 };
    const hashOf = (href: string) => new URL(href, window.location.origin).hash;
    const lastHref = () => (navigateMock.mock.calls.at(-1) as unknown as [string])[0];

    function expectDrawer(href: string, name: string, vendor: string | null, site: string | null) {
      expect(new URL(href, window.location.origin).pathname).toBe('/software-inventory');
      const hash = hashOf(href);
      // Read with the parsers of the page it opens.
      expect(readDrawerHash(hash)).toEqual({ name, vendor });
      expect(readSiteHash(hash)).toBe(site);
      expect(parseListHash(hash, { hashPrefix: SOFTWARE_APP_DEVICES_HASH_PREFIX }).filter).toEqual({
        operator: 'AND', conditions: [{ field: 'softwareRemoval.status', operator: 'in', value: ['queued'] }],
      });
    }

    it('opens the devices on which the removal waits', async () => {
      queuedRemovals.set(`${ORG_A}|Zoom|`, 2);
      const { action, duration } = await approveOne(waiting);
      expect(action!.label).toBe('Show waiting uninstalls');
      expect(duration).toBe(0);
      action!.onClick();
      expectDrawer(lastHref(), 'Zoom', 'Zoom Video', null);
      expect(applyOrgSwitchMock).not.toHaveBeenCalled();
    });

    it('keeps the search of the list it was clicked on', async () => {
      window.history.replaceState(null, '', '/software-inventory#inventory&q=zo');
      queuedRemovals.set(`${ORG_A}|Zoom|`, 2);
      (await approveOne(waiting)).action!.onClick();
      expect(parseListHash(hashOf(lastHref())).search).toBe('zo');
      expectDrawer(lastHref(), 'Zoom', 'Zoom Video', null);
    });

    it('does not keep what narrowed the devices of another open application', async () => {
      window.history.replaceState(null, '', '/software-inventory#inventory&q=zo&app=Slack&devices.q=srv&devices.class=agent&devices.group=site');
      queuedRemovals.set(`${ORG_A}|Zoom|`, 2);
      (await approveOne(waiting)).action!.onClick();
      expectDrawer(lastHref(), 'Zoom', 'Zoom Video', null);
      expect(parseListHash(hashOf(lastHref())).search).toBe('zo');
      expect(hashOf(lastHref())).not.toMatch(/devices\.(q|class|group)=/);
    });

    it('opens the inventory from the policies tab of the same page', async () => {
      queuedRemovals.set(`${ORG_A}|Zoom|`, 2);
      const { action } = await approveOne(waiting);
      window.history.replaceState(null, '', '/software-inventory#policies&policyStatus=all');
      action!.onClick();
      expect(hashOf(lastHref())).toMatch(/^#inventory&app=Zoom/);
    });

    it('is not offered where the page would show other devices: ordered elsewhere, or outside the site in view', async () => {
      queuedRemovals.set(`${ORG_A}|Zoom|`, 1);
      expect((await approveOne(waiting)).action).toBeUndefined();
      showToastMock.mockClear();
      queuedRemovals.clear();
      expect((await approveOne(waiting)).action).toBeUndefined();
    });

    it('stays on the site in view when all of them are there', async () => {
      queuedRemovals.set(`${ORG_A}|Zoom|${SITE}`, 2);
      (await approveOne(waiting, ctx({ orgId: ORG_A, siteId: SITE }))).action!.onClick();
      expectDrawer(lastHref(), 'Zoom', 'Zoom Video', SITE);
    });

    it('of many titles is offered when one title holds all of them', async () => {
      const results = TWO.map(({ name, vendor }) => ({ id: { name, vendor }, outcome: 'succeeded' }));
      queuedRemovals.set(`${ORG_A}|Slack|`, 2);
      (await approveMany({ ...waiting, results })).action!.onClick();
      expectDrawer(lastHref(), 'Slack', null, null);
      showToastMock.mockClear();
      queuedRemovals.set(`${ORG_A}|Zoom|`, 2);
      expect((await approveMany({ ...waiting, results })).action).toBeUndefined();
    });

    it('of many titles looks at the answered ones only', async () => {
      const results = (zoom: string, slack: string) => ({
        results: [{ id: { name: 'Zoom', vendor: 'Zoom Video' }, outcome: zoom }, { id: { name: 'Slack', vendor: null }, outcome: slack }],
      });
      const one = { waitingRemovals: 1 };
      // The one that waits is Zoom's, ordered on a device's page. Slack was skipped, so its removal is not in the count.
      queuedRemovals.set(`${ORG_A}|Slack|`, 1);
      expect((await approveMany({ ...one, ...results('succeeded', 'skipped') })).action).toBeUndefined();
      showToastMock.mockClear();
      expect((await approveMany({ ...one, ...results('succeeded', 'unchanged') })).action!.label).toBe('Show waiting uninstalls');
      showToastMock.mockClear();
      // A skipped title does not stand in the way of the answered one either.
      queuedRemovals.set(`${ORG_A}|Zoom|`, 1);
      (await approveMany({ ...one, ...results('skipped', 'succeeded') })).action!.onClick();
      expectDrawer(lastHref(), 'Slack', null, null);
    });

    it('of many titles knows a title that the answer spells without its spaces', async () => {
      queuedRemovals.set(`${ORG_A}|Slack |`, 2);
      fetchMock.mockResolvedValueOnce(json(bulkResult({
        ...waiting,
        results: [{ id: { name: 'Zoom', vendor: 'Zoom Video' }, outcome: 'succeeded' }, { id: { name: 'Slack', vendor: null }, outcome: 'succeeded' }],
      })));
      const ids = [row(), row({ name: 'Slack ', vendor: null }), row({ name: 'Slack', vendor: null })].map(titleRowId);
      await runTicked(ctx({ orgId: ORG_A }), 'approve', ids);
      expect(onlyToast().action?.label).toBe('Show waiting uninstalls');
    });

    it.each([
      ['none', undefined], ['null', null], ['empty', []],
      ['of other titles', [{ id: { name: 'Zed', vendor: null }, outcome: 'succeeded' }]],
      ['without ids', [{ outcome: 'succeeded' }, {}]],
    ])('of many titles is not offered without usable results: %s', async (_what, results) => {
      queuedRemovals.set(`${ORG_A}|Slack|`, 2);
      const shown = await approveMany({ ...waiting, results });
      expect(shown.message).toContain('2 devices in the organization still wait');
      expect(shown.action).toBeUndefined();
    });

    it('goes to the switched-off policies when only such a list is named, and to the removal when both are', async () => {
      const off = { switchedOffLists: [{ name: 'Default Blocklist', answer: 'denied', titleCount: 1 }] };
      const { action } = await approveOne(off);
      expect(action!.label).toBe('Show inactive policies');
      action!.onClick();
      expect(lastHref()).toBe('/software-policies#policies&policyStatus=inactive');
      showToastMock.mockClear();
      queuedRemovals.set(`${ORG_A}|Zoom|`, 2);
      expect((await approveOne({ ...off, ...waiting })).action!.label).toBe('Show waiting uninstalls');
    });

    it('on the page it opens, an organization switch loads the page again and keeps the hash', async () => {
      const { action } = await approveOne({ switchedOffLists: [{ name: 'Default Blocklist', answer: 'denied', titleCount: 1 }] });
      // The policies list reads its organization when it mounts: a change of the hash alone would leave the other one's.
      window.history.replaceState(null, '', '/software-policies#policies&policyStatus=inactive');
      useOrgStore.setState({ currentOrgId: ORG_B });
      let kept: string | null = null;
      applyOrgSwitchMock.mockImplementationOnce(async () => { kept = orgSwitchKeptHash(); });
      action!.onClick();
      expect(applyOrgSwitchMock).toHaveBeenCalledWith(ORG_A, 'Switched to First Org');
      expect(kept).toBe('policies&policyStatus=inactive');
      await waitFor(() => expect(orgSwitchKeptHash()).toBeNull());
    });

    it('after an organization switch goes back to the organization the write went to', async () => {
      queuedRemovals.set(`${ORG_A}|Zoom|`, 2);
      const { action } = await approveOne(waiting);
      window.history.replaceState(null, '', '/devices#q=other');
      useOrgStore.setState({ currentOrgId: ORG_B });
      action!.onClick();
      expect(navigateMock).not.toHaveBeenCalled();
      const [org, message, href] = applyOrgSwitchMock.mock.calls[0] as unknown as [string, string, string];
      expect([org, message]).toEqual([ORG_A, 'Switched to First Org']);
      expectDrawer(href, 'Zoom', 'Zoom Video', null);
      expect(parseListHash(hashOf(href)).search).toBe('');
    });
  });

  it('names the default lists in the language of the page', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      const { message, detail } = await approveOne({
        switchedOffLists: [{ name: 'Default Blocklist', answer: 'denied', titleCount: 1 }],
        defaultConfigPolicyLink: { linked: false, error: 'x' },
      });
      expect(`${message} ${detail ?? ''}`).toContain('Standard-Sperrliste');
      expect(`${message} ${detail ?? ''}`).toContain('Standard-Zulassungsliste');
      // The list to create must get the name that the server looks for.
      for (const [body, name] of [
        [{ code: 'SOFTWARE_DEFAULT_LIST_OFF', lists: ['Default Allowlist'] }, 'Standard-Zulassungsliste'],
        [{ code: 'SOFTWARE_ANSWER_NOT_STORABLE' }, 'Default Allowlist'],
      ] as const) {
        showToastMock.mockClear();
        fetchMock.mockResolvedValueOnce(json({ error: 'server text', ...body }, 409));
        await runOn(ctx({ orgId: ORG_A }), 'approve', row());
        expect(onlyToast().message).toContain(name);
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('an answer that arrives after an organization switch names the organization the write went to', async () => {
    const answerAfterSwitch = (body: unknown, status = 200) => fetchMock.mockImplementationOnce(async () => {
      useOrgStore.setState({ currentOrgId: ORG_B });
      return json(body, status);
    });
    const c = ctx({ orgId: ORG_A });
    answerAfterSwitch({ success: true, approval: 'taken_off_blocklist' });
    await runOn(c, 'approve', row());
    expect(onlyToast().detail).toBe('Organization: First Org');

    showToastMock.mockClear();
    useOrgStore.setState({ currentOrgId: ORG_A });
    answerAfterSwitch(bulkResult({ approval: { allowed: 2, takenOffBlocklist: 0 } }));
    await approveTicked(c, TWO);
    expect(onlyToast().detail).toBe('Organization: First Org · 2 approved and allowed');

    showToastMock.mockClear();
    useOrgStore.setState({ currentOrgId: ORG_A });
    answerAfterSwitch({ error: 'server text', code: 'SOFTWARE_ANSWER_NOT_STORABLE' }, 409);
    await runOn(c, 'approve', row());
    expect(onlyToast().message).toMatch(/then try again\. Organization: First Org$/);
  });
});

// ---------------------------------------------------------------------------
// The two questions of a Deny (#15430, W3).
// ---------------------------------------------------------------------------

describe('the questions of a Deny', () => {
  const rowIds = (...rows: SoftwareTitleRow[]) => ({ mode: 'ids' as const, ids: rows.map(titleRowId), facts: [] });
  const ZOOM = row({ vendor: null });
  const SLACK = row({ name: 'Slack', vendor: null });
  const writes = () => fetchMock.mock.calls.filter(([url]) => url === '/software-inventory/deny' || url === '/software-inventory/bulk');
  const sent = (n: number) => JSON.parse(writes()[n]![1].body);
  const question = () => screen.queryByTestId('software-list-question');
  const yes = () => fireEvent.click(screen.getByTestId('software-list-question-confirm'));
  /** Several titles: the page first names them, and the request goes out after that yes. */
  const agree = () => act(async () => { fireEvent.click(screen.getByTestId('software-titles-ticked-confirm-submit')); });
  const deny = async (h: ReturnType<typeof mountHarness>, ...rows: SoftwareTitleRow[]) => {
    await act(async () => { await h.action('deny').run(rowIds(...rows)); });
    if (rows.length > 1) await agree();
  };

  beforeEach(() => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'write' }] } as never });
    fetchMock.mockReset();
    showToastMock.mockReset();
    window.history.replaceState(null, '', '/software-inventory');
    useOrgStore.setState({ currentOrgId: ORG_A, organizations: [{ id: ORG_A, name: 'First Org' }, { id: ORG_B, name: 'Second Org' }] as never });
  });

  it('yes repeats the same request with the code: one title', async () => {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
    await deny(h, ZOOM);
    expect(question()).toBeTruthy();
    expect(showToastMock).not.toHaveBeenCalled();
    expect(c.refresh).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(json({ success: true }));
    yes();
    await waitFor(() => expect(question()).toBeNull());
    expect(writes()).toHaveLength(2);
    expect(writes()[1]![0]).toBe(writes()[0]![0]);
    expect(writes()[1]![1].orgIdOverride).toBe(ORG_A);
    expect(sent(0)).toEqual({ softwareName: 'Zoom' });
    expect(sent(1)).toEqual({ softwareName: 'Zoom', confirm: { takeover: CODE_A } });
    expect(showToastMock.mock.calls).toEqual([[{ type: 'success', message: '"Zoom" denied.' }]]);
    expect(c.refresh).toHaveBeenCalledTimes(1);
  });

  it('yes repeats the same request with the code: many titles', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
    await deny(h, ZOOM, SLACK);
    // The question takes the place of the confirm that named the titles.
    expect(question()).toBeTruthy();
    expect(screen.queryByTestId('software-titles-ticked-confirm')).toBeNull();
    fetchMock.mockResolvedValueOnce(json(bulkResult()));
    yes();
    await waitFor(() => expect(question()).toBeNull());
    expect(sent(1)).toEqual({ ...sent(0), confirm: { takeover: CODE_A } });
    expect(sent(1).titles).toHaveLength(2);
  });

  it('all matching: the question takes the place of the confirm and repeats the resolved titles', async () => {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    fetchMock.mockResolvedValueOnce(json(resolution()));
    await act(() => h.action('deny').run({ mode: 'matching', query: matchingQuery(), excluded: [] }));
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
    fireEvent.click(await screen.findByTestId('software-titles-bulk-confirm-submit'));
    await waitFor(() => expect(question()).toBeTruthy());
    expect(screen.queryByTestId('software-titles-bulk-confirm')).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fetchMock.mockResolvedValueOnce(json(bulkResult()));
    yes();
    await waitFor(() => expect(c.refresh).toHaveBeenCalledTimes(1));
    expect(sent(1)).toEqual({ action: 'deny', titles: resolution().eligibleIds, confirm: { takeover: CODE_A } });
  });

  it('after the yes the list hears which titles are denied now, and not about the skipped ones', async () => {
    const written = vi.fn();
    const h = mountHarness(ctx({ orgId: ORG_A, written }));
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
    await deny(h, ZOOM, SLACK);
    expect(written).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(json(bulkResult({
      total: 2, succeeded: 1, skipped: 1, skippedReasons: { SOFTWARE_TITLE_REQUIRED: 1 },
      results: [
        { id: { name: 'Zoom', vendor: null }, outcome: 'changed' },
        { id: { name: 'Slack', vendor: null }, outcome: 'skipped', code: 'SOFTWARE_TITLE_REQUIRED' },
      ],
    })));
    yes();
    await waitFor(() => expect(written.mock.calls).toEqual([[{ rowIds: [titleRowId(ZOOM)] }]]));
  });

  it('a confirm stays while its Deny runs, also after Escape, and the question takes its place', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    await act(async () => { await h.action('deny').run(rowIds(ZOOM, SLACK)); });
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    await agree();
    fireEvent.keyDown(screen.getByTestId('software-titles-ticked-confirm'), { key: 'Escape' });
    expect(screen.getByTestId('software-titles-ticked-confirm')).toBeInTheDocument();
    await act(async () => { answer(json(takeoverQuestion(), 409)); });
    await waitFor(() => expect(question()).toHaveTextContent('MSP Blocklist'));
    expect(screen.queryByTestId('software-titles-ticked-confirm')).toBeNull();
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it('both questions after each other: each is answered, and the last request carries both codes', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(vendorsQuestion(CODE_A), 409));
    await deny(h, ZOOM);
    expect(question()).toHaveTextContent('"Zoom" from Zoom Video');
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(CODE_B), 409));
    yes();
    await waitFor(() => expect(question()).toHaveTextContent('MSP Blocklist'));
    expect(question()).not.toHaveTextContent('from Zoom Video');
    fetchMock.mockResolvedValueOnce(json({ success: true }));
    yes();
    await waitFor(() => expect(question()).toBeNull());
    expect(sent(1).confirm).toEqual({ otherVendors: CODE_A });
    expect(sent(2).confirm).toEqual({ otherVendors: CODE_A, takeover: CODE_B });
  });

  it('a second, different question replaces the first and needs its own yes', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(CODE_A), 409));
    await deny(h, ZOOM);
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(CODE_B, { gainedDeviceCount: 99 }), 409));
    yes();
    await waitFor(() => expect(question()).toHaveTextContent('99 more devices'));
    expect(writes()).toHaveLength(2);
    // The next key press must not answer a question nobody has read.
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fetchMock.mockResolvedValueOnce(json({ success: true }));
    yes();
    await waitFor(() => expect(question()).toBeNull());
    expect(sent(2).confirm).toEqual({ takeover: CODE_B });
  });

  it('the write goes to the organization in which it was asked', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
    await deny(h, ZOOM);
    act(() => useOrgStore.setState({ currentOrgId: ORG_B }));
    expect(question()).toHaveTextContent('Organization: First Org');
    fetchMock.mockResolvedValueOnce(json({ success: true }));
    yes();
    await waitFor(() => expect(question()).toBeNull());
    expect(writes()[1]![1].orgIdOverride).toBe(ORG_A);
  });

  it.each([
    ['filter', (h: ReturnType<typeof mountHarness>) => { void h; window.location.hash = '#inventory&q=other'; window.dispatchEvent(new Event('hashchange')); }],
    ['site', (h: ReturnType<typeof mountHarness>) => h.rerender(ctx({ orgId: ORG_A, siteId: 'site-2' }))],
    ['organization', (h: ReturnType<typeof mountHarness>) => h.rerender(ctx({ orgId: ORG_B }))],
  ])('another %s drops the question', async (_what, change) => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
    await deny(h, ZOOM);
    expect(question()).toBeTruthy();
    act(() => change(h));
    expect(question()).toBeNull();
    expect(writes()).toHaveLength(1);
  });

  it('a question that comes after the page moved on is not asked, and the person hears that nothing was saved', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    let done!: Promise<void>;
    act(() => { done = Promise.resolve(h.action('deny').run(rowIds(ZOOM))) as Promise<void>; });
    h.rerender(ctx({ orgId: ORG_B }));
    await act(async () => { answer(json(takeoverQuestion(), 409)); await done; });
    expect(question()).toBeNull();
    expect(showToastMock.mock.calls).toEqual([[expect.objectContaining({
      type: 'warning', message: 'Nothing was saved for "Zoom" in First Org: Breeze has a question first. Choose Deny there again to see it.',
    })]]);
  });

  it('the other order works too: first the takeover, then the other vendors', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(CODE_A), 409));
    await deny(h, ZOOM);
    fetchMock.mockResolvedValueOnce(json(vendorsQuestion(CODE_B), 409));
    yes();
    await waitFor(() => expect(question()).toHaveTextContent('from Zoom Video'));
    fetchMock.mockResolvedValueOnce(json({ success: true }));
    yes();
    await waitFor(() => expect(question()).toBeNull());
    expect(sent(2).confirm).toEqual({ takeover: CODE_A, otherVendors: CODE_B });
  });

  it('the second half of a double click neither answers nor closes a question that has just appeared', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(CODE_A), 409));
    // No guard is left over from the dialog of another test.
    fireEvent.mouseDown(document.body, { detail: 1 });
    await deny(h, ZOOM);
    fireEvent.click(screen.getByRole('dialog').parentElement!, { detail: 2 });
    fireEvent.click(screen.getByTestId('software-list-question-confirm'), { detail: 2 });
    expect(question()).toBeTruthy();
    expect(writes()).toHaveLength(1);
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(CODE_B, { gainedDeviceCount: 99 }), 409));
    fireEvent.click(screen.getByTestId('software-list-question-confirm'), { detail: 1 });
    // The answer takes longer than a dialog allows for a close that a click caused.
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 400);
    try {
      await waitFor(() => expect(question()).toHaveTextContent('99 more devices'));
      fireEvent.click(screen.getByTestId('software-list-question-confirm'), { detail: 2 });
      expect(writes()).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('a second press on Deny while the first is on its way sends nothing more', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    await act(async () => {
      const first = h.action('deny').run(rowIds(ZOOM));
      await h.action('deny').run(rowIds(ZOOM));
      answer(json(takeoverQuestion(), 409));
      await first;
    });
    expect(writes()).toHaveLength(1);
    expect(question()).toBeTruthy();
    expect(showToastMock).not.toHaveBeenCalled();
    // Afterwards the same titles can be denied again.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fetchMock.mockResolvedValueOnce(json({ success: true }));
    await deny(h, ZOOM);
    expect(writes()).toHaveLength(2);
  });

  it.each([
    ['it is saved', { success: true }, 200, { type: 'success', message: '"Zoom" denied.' }],
    ['another question comes', takeoverQuestion(CODE_B), 409, expect.objectContaining({ type: 'warning', message: expect.stringContaining('Nothing was saved for "Zoom" in First Org') })],
  ])('the page moves on while the yes is on its way: %s', async (_what, body, status, toast) => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
    await deny(h, ZOOM);
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    yes();
    h.rerender(ctx({ orgId: ORG_A, siteId: 'site-2' }));
    expect(question()).toBeNull();
    await act(async () => answer(json(body, status)));
    await waitFor(() => expect(showToastMock.mock.calls).toEqual([[toast]]));
    expect(question()).toBeNull();
  });

  it('the confirm of all matching stays while its request runs, also after Escape, and the question takes its place', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(resolution()));
    await act(() => h.action('deny').run({ mode: 'matching', query: matchingQuery(), excluded: [] }));
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    fireEvent.click(await screen.findByTestId('software-titles-bulk-confirm-submit'));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByTestId('software-titles-bulk-confirm')).toBeInTheDocument();
    await act(async () => answer(json(takeoverQuestion(), 409)));
    await waitFor(() => expect(question()).toHaveTextContent('MSP Blocklist'));
    expect(screen.queryByTestId('software-titles-bulk-confirm')).toBeNull();
    expect(showToastMock).not.toHaveBeenCalled();
  });

  describe('a late question does not come up over a confirm that was opened after the press', () => {
    type Harness = ReturnType<typeof mountHarness>;
    const later: Array<[string, (h: Harness) => Promise<void>, string]> = [
      ['Approve selected', (h) => act(() => h.action('approve').run(rowIds(ZOOM, SLACK))), 'software-titles-ticked-confirm'],
      ['Deny selected', (h) => act(() => h.action('deny').run(rowIds(ZOOM, SLACK))), 'software-titles-ticked-confirm'],
      ['all matching', async (h) => {
        fetchMock.mockResolvedValueOnce(json(resolution()));
        await act(() => h.action('approve').run({ mode: 'matching', query: matchingQuery(), excluded: [] }));
      }, 'software-titles-bulk-confirm'],
      ['Clear', async (h) => {
        Object.assign(keepRemovingOn, { names: new Set(['Zoom']), inactive: false, site: null });
        await act(() => h.action('clear').run(rowIds(ZOOM)));
      }, 'software-clear-keep-removing-confirm'],
    ];
    afterEach(() => { keepRemovingOn.names = new Set(); });
    it.each(later)('%s', async (_what, open, dialog) => {
      const h = mountHarness(ctx({ orgId: ORG_A }));
      let answer!: (r: Response) => void;
      fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
      let first!: Promise<unknown>;
      act(() => { first = Promise.resolve(h.action('deny').run(rowIds(ZOOM))); });
      await open(h);
      expect(screen.getByTestId(dialog)).toBeTruthy();
      await act(async () => { answer(json(takeoverQuestion(), 409)); await first; });
      expect(question()).toBeNull();
      expect(screen.getByTestId(dialog)).toBeTruthy();
      expect(showToastMock.mock.calls).toEqual([[expect.objectContaining({
        type: 'warning', message: expect.stringContaining('Nothing was saved for "Zoom" in First Org'),
      })]]);
    });

    it('a question that came while the matching titles were read gives way to their confirm, and says so', async () => {
      const h = mountHarness(ctx({ orgId: ORG_A }));
      let read!: (r: Response) => void;
      fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { read = resolve; }));
      let matching!: Promise<unknown>;
      act(() => { matching = Promise.resolve(h.action('approve').run({ mode: 'matching', query: matchingQuery(), excluded: [] })); });
      fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
      await deny(h, ZOOM);
      expect(question()).toBeTruthy();
      await act(async () => { read(json(resolution())); await matching; });
      expect(screen.getByTestId('software-titles-bulk-confirm')).toBeTruthy();
      expect(question()).toBeNull();
      expect(showToastMock.mock.calls).toEqual([[expect.objectContaining({ type: 'warning', message: expect.stringContaining('Nothing was saved for "Zoom"') })]]);
    });
  });

  it('the vendors question counts every vendor that the server counts', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    const titles = Array.from({ length: 50 }, (_, i) => ({ name: 'Zoom', vendor: `V${i}` }));
    fetchMock.mockResolvedValueOnce(json({ ...vendorsQuestion(CODE_A, titles), titleCount: 65 }, 409));
    await deny(h, ZOOM);
    expect(screen.getByTestId('software-list-question-vendors-more')).toHaveTextContent('and 15 more');
  });

  it('the takeover question counts the applications that are written, and says how many are left out', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json({ ...takeoverQuestion(), titleCount: 1 }, 409));
    await deny(h, ZOOM, SLACK);
    expect(question()).toHaveTextContent('Denying 1 application puts');
    expect(screen.getByTestId('software-list-question-left-out')).toHaveTextContent('1 of the chosen applications is left out');
  });

  it('Cancel sends nothing', async () => {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
    await deny(h, ZOOM);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(question()).toBeNull();
    expect(writes()).toHaveLength(1);
    expect(showToastMock).not.toHaveBeenCalled();
    expect(c.refresh).not.toHaveBeenCalled();
  });

  it('while the yes is on its way a second press, Cancel and Escape do nothing', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
    await deny(h, ZOOM);
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    act(() => {
      const button = screen.getByTestId('software-list-question-confirm');
      button.click();
      button.click();
    });
    yes();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(question()).toBeTruthy();
    expect(writes()).toHaveLength(2);
    await act(async () => answer(json({ success: true })));
    await waitFor(() => expect(question()).toBeNull());
  });

  it('a refusal or a failure after the yes closes the question and says why', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(takeoverQuestion(), 409));
    await deny(h, ZOOM);
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    yes();
    await waitFor(() => expect(question()).toBeNull());
    expect(showToastMock.mock.calls).toEqual([[expect.objectContaining({ type: 'error', message: 'Failed to deny' })]]);
  });

  it('an older server never asks: the request and the toast are those of today', async () => {
    const c = ctx({ orgId: ORG_A });
    const h = mountHarness(c);
    fetchMock.mockResolvedValueOnce(json({ success: true }));
    await deny(h, ZOOM);
    expect(sent(0)).not.toHaveProperty('confirm');
    expect(question()).toBeNull();
    expect(showToastMock.mock.calls).toEqual([[{ type: 'success', message: '"Zoom" denied.' }]]);
    expect(c.refresh).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no facts', { ...takeoverQuestion(), takeover: undefined }],
    ['facts without the rules that remove', { ...takeoverQuestion(), takeover: { ...takeoverQuestion().takeover, removing: undefined } }],
    ['a rule without its wait', { ...takeoverQuestion(), takeover: { ...takeoverQuestion().takeover, removing: { count: 1, rules: [{ name: 'A', vendor: null }] } } }],
    ['a policy without its devices', { ...takeoverQuestion(), takeover: { ...takeoverQuestion().takeover, displaced: [null] } }],
    ['no code', { ...takeoverQuestion(), confirmCode: undefined }],
    ['no titles', vendorsQuestion(CODE_A, [])],
  ])('a question that cannot be shown in full is not asked: %s', async (_what, body) => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(body, 409));
    await deny(h, ZOOM);
    expect(question()).toBeNull();
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: 'Nothing was saved. This answer needs a confirmation that this page could not show. Reload the page, then try again.',
    }));
  });

  it.each([
    ['a switched-off list', listOffRefusal, 'Nothing was saved, because this list is switched off: "Default Blocklist". Switch it on under Software Policies, then try again.'],
    ['a required title', requiredRefusal, 'Nothing was saved. The rule "Zoom*" requires this application. Change that rule under Software Policies first, then try again.'],
    ['a required title that the server names too', { ...requiredRefusal, titles: [{ name: 'Zoom', vendor: null }] },
      'Nothing was saved. "Zoom" cannot be denied, because the rule "Zoom*" requires it. Change that rule in its software policy or leave out the denial, then try again.'],
    ['several required titles', { ...requiredRefusal, titles: [{ name: 'Zoom', vendor: null }, { name: 'Zoom Rooms', vendor: null }] },
      'Nothing was saved. The rule "Zoom*" requires this application. Change that rule under Software Policies first, then try again.'],
    ['a required title, from a server that names no field', { ...requiredRefusal, rule: undefined }, requiredRefusal.error],
    ['a required title, with neither', { code: requiredRefusal.code }, 'Nothing was saved. Another rule requires this application. Change the rule under Software Policies first, then try again.'],
    ['managed software', managedRefusal, 'Nothing was saved. Breeze installs this application through the configuration policy "Security Baseline". Change it under Configuration Policies first, then try again.'],
    ['managed software, from a server that names no field', { ...managedRefusal, configPolicyName: undefined }, managedRefusal.error],
    ['managed software, with a name the person may not see', { ...managedRefusal, error: 'x', configPolicyName: null },
      'Nothing was saved. Breeze installs this application through a configuration policy. Change it under Configuration Policies first, then try again.'],
    ['servers still being updated', notReadyRefusal, 'Nothing was saved. Some servers are still being updated. Try again in a few minutes.'],
    ['a list that would not apply', wouldNotApplyRefusal, expect.stringContaining('"Baseline" in Configuration Policies')],
    ['an answer that cannot be stored', { error: 'x', code: 'SOFTWARE_ANSWER_NOT_STORABLE' }, 'This version cannot store this answer yet. Nothing was saved.'],
    ['an unknown code', { error: 'The list is being repaired.', code: 'SOMETHING_NEW' }, 'The list is being repaired.'],
  ])('a refusal says what it is about and where to change it: %s', async (_what, body, message) => {
    for (const rows of [[ZOOM], [ZOOM, SLACK]]) {
      showToastMock.mockReset();
      const h = mountHarness(ctx({ orgId: ORG_A }));
      fetchMock.mockResolvedValueOnce(json(body, 409));
      await deny(h, ...rows);
      expect(showToastMock.mock.calls).toEqual([[{ type: 'error', message }]]);
    }
  });

  it('in bulk the titles that are required or managed are skipped with their reason', async () => {
    const h = mountHarness(ctx({ orgId: ORG_A }));
    fetchMock.mockResolvedValueOnce(json(bulkResult({
      total: 3, succeeded: 1, skipped: 2, skippedReasons: { SOFTWARE_TITLE_REQUIRED: 1, SOFTWARE_MANAGED_BY_POLICY: 1 },
    })));
    await deny(h, ZOOM, SLACK);
    const { detail } = showToastMock.mock.calls[0]![0] as { detail: string };
    expect(detail).toContain('1 skipped: another rule requires it; change the rule under Software Policies');
    expect(detail).toContain('1 skipped: Breeze installs it through a configuration policy; change that under Configuration Policies');
  });
});
