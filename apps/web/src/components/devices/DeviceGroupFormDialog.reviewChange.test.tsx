import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup, GroupReviewChange } from '@breeze/shared';
import { DeviceGroupFormDialog, type DeviceGroupFormGroup } from './DeviceGroupFormDialog';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useCustomFieldDefinitionsStore } from '@/stores/customFieldDefinitions';
import { showToast } from '../shared/Toast';
import { reviewListHref } from './admissions/admissionHash';
import { ReviewChangeConfirm } from './admissions/ReviewChangeConfirm';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: null, refresh: vi.fn() }),
}));

const mockFetch = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const settle = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
const webFilter: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }] };

const orgGroup: DeviceGroupFormGroup = {
  id: 'group-1', orgId: 'org-1', ownerScope: 'organization', name: 'Web servers', type: 'dynamic', filterConditions: webFilter,
};
const partnerGroup: DeviceGroupFormGroup = {
  id: 'group-p', orgId: null, ownerScope: 'partner', name: 'All web servers', type: 'dynamic', filterConditions: webFilter,
};

const enterChange: GroupReviewChange = {
  groupId: 'group-1',
  direction: 'enter',
  revision: 4,
  effect: {
    runsOnBefore: 140,
    runsOnAfter: 0,
    consumers: [{ kind: 'automation', id: 'auto-1', name: 'Nightly patching', orgId: 'org-1' }],
    consumersTotal: 1,
  },
};
const exitChange: GroupReviewChange = {
  groupId: 'group-2',
  direction: 'exit',
  revision: 7,
  effect: {
    runsOnBefore: 12,
    runsOnAfter: 140,
    consumers: [
      { kind: 'policy_assignment', id: 'pol-1', name: 'Baseline policy', orgId: 'org-1' },
      { kind: 'flow', id: 'flow-1', name: 'Onboarding flow', orgId: 'org-1' },
    ],
    consumersTotal: 58,
    consumersHidden: { automation: 3 },
  },
};
const confirmationRequired = (changes: GroupReviewChange[]) => response({
  error: 'This change moves a device group into or out of review.',
  code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED',
  changes,
}, 409);

/** PATCH answers in order; every other call answers an empty list. */
function serve(patchAnswers: Response[], extra: (url: string, init?: RequestInit) => Response | undefined = () => undefined) {
  const queue = [...patchAnswers];
  mockFetch.mockImplementation(async (url, init) => {
    if (init?.method === 'PATCH') return queue.shift() ?? response({ data: orgGroup });
    return extra(String(url), init) ?? response({ data: [], total: 0 });
  });
}

const patchBodies = () => mockFetch.mock.calls
  .filter(([, init]) => init?.method === 'PATCH')
  .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);

function signIn(permissions: Array<[string, string]> = [['devices', 'read'], ['devices', 'write'], ['devices', 'execute']]) {
  useAuthStore.setState({
    user: { canManagePartnerWide: true, permissions: permissions.map(([resource, action]) => ({ resource, action })) } as never,
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'partner-1' }))}.x` } as never,
  });
}

async function openAndSave(group: DeviceGroupFormGroup, onSaved = vi.fn()) {
  render(<DeviceGroupFormDialog open mode="edit" group={group} onClose={vi.fn()} onSaved={onSaved} />);
  await settle();
  await userEvent.click(screen.getByTestId('group-form-submit'));
  return onSaved;
}

const reviewDialog = () => screen.findByTestId('review-change-confirm');

beforeEach(() => {
  vi.clearAllMocks();
  signIn();
  useOrgStore.setState({
    currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true,
    organizations: [{ id: 'org-1', partnerId: 'partner-1', name: 'Customer One' } as never],
  });
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'loaded' as never });
});

describe('DeviceGroupFormDialog review-change confirmation', () => {
  it('lists every group a 409 names: the saved group and a group that uses it', async () => {
    serve([confirmationRequired([enterChange, exitChange])]);
    const onSaved = await openAndSave(orgGroup);

    const dialog = await reviewDialog();
    const entries = within(dialog).getAllByTestId(/^review-change-entry-/);
    expect(entries.map((entry) => entry.getAttribute('data-testid'))).toEqual([
      'review-change-entry-group-1', 'review-change-entry-group-2',
    ]);
    expect(within(entries[0]).getByText(/Web servers/)).toBeInTheDocument();
    expect(within(entries[1]).getByText('Another group that uses this one')).toBeInTheDocument();
    // The dialog explains the 409, so the generic error toast stays quiet.
    expect(showToast).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('says an entering group runs on 0 devices until members are admitted and links its review list', async () => {
    serve([confirmationRequired([enterChange])]);
    await openAndSave(orgGroup);

    const entry = within(await reviewDialog()).getByTestId('review-change-entry-group-1');
    expect(entry).toHaveTextContent('Jobs on this group will run on 0 devices until members are admitted.');
    expect(within(entry).getByRole('link', { name: /Open review list/ })).toHaveAttribute('href', reviewListHref('group-1', 'proposed'));
    expect(entry).toHaveTextContent('Nightly patching');
  });

  it('links the review list of a partner-wide group entering review', async () => {
    serve([confirmationRequired([{ ...enterChange, groupId: 'group-p' }])]);
    await openAndSave(partnerGroup);

    const entry = within(await reviewDialog()).getByTestId('review-change-entry-group-p');
    expect(entry).toHaveTextContent('Jobs on this group will run on 0 devices until members are admitted.');
    expect(within(entry).getByRole('link', { name: /Open review list/ })).toHaveAttribute('href', reviewListHref('group-p', 'proposed'));
  });

  it('links no review list of a partner-wide group for a person of one organization', async () => {
    useAuthStore.setState({ tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'organization' }))}.x` } as never });
    render(
      <ReviewChangeConfirm
        changes={[{ ...enterChange, groupId: 'group-p' }]}
        savedGroup={{ id: 'group-p', name: 'All web servers', partnerWide: true }}
        saving={false}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const entry = within(await reviewDialog()).getByTestId('review-change-entry-group-p');
    expect(within(entry).queryByRole('link', { name: /Open review list/ })).toBeNull();
  });

  it('shows a leaving group\'s device counts before and after and the consumers it affects', async () => {
    serve([confirmationRequired([exitChange])]);
    await openAndSave(orgGroup);

    const entry = within(await reviewDialog()).getByTestId('review-change-entry-group-2');
    expect(entry).toHaveTextContent('Runs on 12 admitted devices now.');
    expect(entry).toHaveTextContent('After saving, it runs on all 140 members.');
    expect(entry).toHaveTextContent('Baseline policy');
    expect(entry).toHaveTextContent('Onboarding flow');
    expect(entry).toHaveTextContent('and 3 automations you cannot see');
    // 58 in all: 2 listed, 3 hidden.
    expect(entry).toHaveTextContent('and 53 more');
  });

  it('resends the same save with every change confirmed at its revision', async () => {
    serve([confirmationRequired([enterChange, exitChange]), response({ data: { ...orgGroup, name: 'Web servers' } })]);
    const onSaved = await openAndSave(orgGroup);

    await reviewDialog();
    await userEvent.click(screen.getByTestId('review-change-confirm-submit'));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [first, second] = patchBodies();
    expect(second).toEqual({
      ...first,
      confirmReviewChange: [
        { groupId: 'group-1', direction: 'enter', revision: 4 },
        { groupId: 'group-2', direction: 'exit', revision: 7 },
      ],
    });
    expect(screen.queryByTestId('review-change-confirm')).toBeNull();
  });

  it('cancel sends nothing more and leaves the form open and unsaved', async () => {
    const onSaved = vi.fn();
    const onClose = vi.fn();
    serve([confirmationRequired([enterChange])]);
    render(<DeviceGroupFormDialog open mode="edit" group={orgGroup} onClose={onClose} onSaved={onSaved} />);
    await settle();
    await userEvent.click(screen.getByTestId('group-form-submit'));

    const dialog = await screen.findByRole('dialog', { name: 'Confirm the review change' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }));

    await waitFor(() => expect(screen.queryByTestId('review-change-confirm')).toBeNull());
    expect(patchBodies()).toHaveLength(1);
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('device-group-form-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('group-form-submit')).toBeEnabled();
  });

  it('shows the new changes when the confirmed resend is answered with another confirmation request', async () => {
    const moved = { ...exitChange, revision: 8 };
    serve([confirmationRequired([enterChange]), confirmationRequired([enterChange, moved])]);
    const onSaved = await openAndSave(orgGroup);

    await reviewDialog();
    await userEvent.click(screen.getByTestId('review-change-confirm-submit'));

    await waitFor(() => expect(screen.getByTestId('review-change-entry-group-2')).toBeInTheDocument());
    expect(screen.getByTestId('review-change-changed-again')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('review-change-confirm-submit'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(patchBodies()[2].confirmReviewChange).toEqual([
      { groupId: 'group-1', direction: 'enter', revision: 4 },
      { groupId: 'group-2', direction: 'exit', revision: 8 },
    ]);
  });

  it('closes the confirmation and says why when the confirmed revision is stale', async () => {
    serve([
      confirmationRequired([enterChange]),
      response({ error: 'A device group changed.', code: 'GROUP_REVISION_CHANGED', groupId: 'group-1', currentRevision: 5 }, 409),
    ]);
    const onSaved = await openAndSave(orgGroup);

    await reviewDialog();
    await userEvent.click(screen.getByTestId('review-change-confirm-submit'));

    await waitFor(() => expect(screen.queryByTestId('review-change-confirm')).toBeNull());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(screen.getByTestId('group-form-error')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe('DeviceGroupFormDialog removal offer after narrowing a reviewed rule', () => {
  const narrowed = { ...orgGroup, execution: { source: 'admissions', memberCount: 120, admitted: 12, proposed: 0, removalProposed: 3 } };
  const removalPage = {
    data: ['d1', 'd2', 'd3'].map((id) => ({ id })),
    nextCursor: null,
    counts: { admitted: 12, proposed: 0, removalProposed: 3, dismissed: 0, pinnedUnmatched: 0 },
    groupRevision: 9,
  };

  function serveNarrowing(group = narrowed) {
    serve([response({ data: group })], (url, init) => {
      if (url.startsWith('/groups/') && url.includes('/admissions') && !init?.method) return response(removalPage);
      if (url.endsWith('/admissions') && init?.method === 'POST') {
        return response({ results: ['d1', 'd2', 'd3'].map((deviceId) => ({ deviceId, outcome: 'ok' })), groupRevision: 9 });
      }
      return undefined;
    });
  }

  it('offers to remove the admitted devices the new rule does not match, then removes them', async () => {
    serveNarrowing();
    const onSaved = await openAndSave(orgGroup);

    const offer = await screen.findByTestId('review-removal-offer');
    expect(offer).toHaveTextContent('Also remove the 3 admitted devices the new rule does not match');
    expect(onSaved).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('review-removal-confirm'));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: 'group-1' })));

    const reads = mockFetch.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/admissions?'));
    expect(reads[0]).toContain('/groups/group-1/admissions?');
    expect(reads[0]).toContain('state=removal_proposed');
    const post = mockFetch.mock.calls.find(([url, init]) => String(url) === '/groups/group-1/admissions' && init?.method === 'POST');
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ action: 'remove', deviceIds: ['d1', 'd2', 'd3'], groupRevision: 9 });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('keeps the devices admitted when the offer is declined', async () => {
    serveNarrowing();
    const onSaved = await openAndSave(orgGroup);

    const dialog = await screen.findByRole('dialog', { name: 'Remove the devices the new rule does not match?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep them admitted' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/admissions'))).toBe(false);
  });

  it('says how many were removed when some no longer qualify, and still finishes the save', async () => {
    serve([response({ data: narrowed })], (url, init) => {
      if (url.includes('/admissions?')) return response(removalPage);
      if (url.endsWith('/admissions') && init?.method === 'POST') {
        return response({ results: [{ deviceId: 'd1', outcome: 'ok' }, { deviceId: 'd2', outcome: 'not_admitted' }, { deviceId: 'd3', outcome: 'ok' }], groupRevision: 9 });
      }
      return undefined;
    });
    const onSaved = await openAndSave(orgGroup);
    await userEvent.click(await screen.findByTestId('review-removal-confirm'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('Removed 2 of 3') }));
  });

  it('finishes the save and says the devices stay admitted when the review list cannot be read', async () => {
    serve([response({ data: narrowed })], (url) => (url.includes('/admissions?') ? response({ error: 'boom' }, 500) : undefined));
    const onSaved = await openAndSave(orgGroup);
    await userEvent.click(await screen.findByTestId('review-removal-confirm'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Could not remove the devices. They stay admitted.' }));
    expect(mockFetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('says so when no admitted device is proposed for removal any more, and sends nothing', async () => {
    serve([response({ data: narrowed })], (url) => (url.includes('/admissions?') ? response({ ...removalPage, data: [] }) : undefined));
    const onSaved = await openAndSave(orgGroup);
    await userEvent.click(await screen.findByTestId('review-removal-confirm'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'info' }));
    expect(mockFetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('reports the devices removed before a later batch failed', async () => {
    const many = Array.from({ length: 1500 }, (_, i) => `d${i}`);
    let posts = 0;
    serve([response({ data: narrowed })], (url, init) => {
      if (url.includes('/admissions?')) {
        return response({ ...removalPage, data: many.map((id) => ({ id })), counts: { ...removalPage.counts, removalProposed: 1500 } });
      }
      if (url.endsWith('/admissions') && init?.method === 'POST') {
        posts += 1;
        if (posts > 1) return response({ error: 'boom' }, 500);
        const body = JSON.parse(String(init.body)) as { deviceIds: string[] };
        return response({ results: body.deviceIds.map((deviceId) => ({ deviceId, outcome: 'ok' })), groupRevision: 9 });
      }
      return undefined;
    });
    const onSaved = await openAndSave(orgGroup);
    await userEvent.click(await screen.findByTestId('review-removal-confirm'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('Removed 1000 of 1500') }));
  });

  it('is not offered without devices:execute', async () => {
    signIn([['devices', 'read'], ['devices', 'write']]);
    serveNarrowing();
    const onSaved = await openAndSave(orgGroup);

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(screen.queryByTestId('review-removal-offer')).toBeNull();
  });

  it('is not offered for a partner-wide group', async () => {
    serveNarrowing({ ...partnerGroup, execution: narrowed.execution } as never);
    const onSaved = await openAndSave(partnerGroup);

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(screen.queryByTestId('review-removal-offer')).toBeNull();
  });
});
