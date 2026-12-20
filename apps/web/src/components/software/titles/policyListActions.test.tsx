import { renderHook } from '@testing-library/react';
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

import { usePolicyListTitleActions } from './policyListActions';
import { useCreatePolicyTitleAction } from './createPolicyAction';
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
    fetchMock.mockReset();
    showToastMock.mockReset();
    navigateMock.mockClear();
    runActionSpy.calls = [];
  });

  it('Approve, Deny, Clear and Create policy appear in the row menu', () => {
    const c = ctx();
    expect(actionsFor(c).map((a) => [a.id, a.label])).toEqual([
      ['approve', 'Approve'],
      ['deny', 'Deny'],
      ['clear', 'Clear Status'],
      ['createPolicy', 'Create Policy'],
    ]);
    for (const action of actionsFor(c)) expect(action.surfaces).toEqual(['row']);
    expect(SOFTWARE_TITLE_ACTION_PROVIDERS).toEqual([usePolicyListTitleActions, useCreatePolicyTitleAction]);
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
    await runOn(c, 'approve', row({ vendor: null }));
    expect(fetchMock).toHaveBeenLastCalledWith('/software-inventory/approve', {
      method: 'POST',
      body: JSON.stringify({ softwareName: 'Zoom' }),
    });
    expect(showToastMock).toHaveBeenLastCalledWith({ type: 'success', message: '"Zoom" added to allowlist' });
    await runOn(c, 'deny', row());
    expect(fetchMock).toHaveBeenLastCalledWith('/software-inventory/deny', {
      method: 'POST',
      body: JSON.stringify({ softwareName: 'Zoom', vendor: 'Zoom Video' }),
    });
    expect(showToastMock).toHaveBeenLastCalledWith({ type: 'success', message: '"Zoom" added to blocklist' });
    expect(c.refresh).toHaveBeenCalledTimes(2);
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

  it('refuses an "all matching" target, which the list never offers', async () => {
    await expect(
      byId(ctx(), 'approve').run({
        mode: 'matching',
        query: { orgId: 'org-1', sort: { by: 'name', order: 'asc' }, limit: 50, offset: 0 },
        excluded: [],
      }),
    ).rejects.toThrow('Software title actions take row ids only');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('no action sets sameOrg', () => {
    for (const action of actionsFor(ctx())) expect(action.sameOrg).toBeUndefined();
  });
});
