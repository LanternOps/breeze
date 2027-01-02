import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

import PatchTab from './PatchTab';
import { FeatureDirtyReporterContext, FeatureReadOnlyContext } from './featureEditing';
import { fetchWithAuth } from '../../../stores/auth';
import { useUiStore } from '../../../stores/uiStore';

const saveMock = vi.fn();
const removeMock = vi.fn();
const clearErrorMock = vi.fn();
const hookState: { error?: string; errorDetail?: { status: number; code?: string } } = {};

// Who looks: null is a session whose token is not there yet.
const session = vi.hoisted(() => ({
  tokens: null as { accessToken: string } | null,
  user: null as { permissions?: { resource: string; action: string }[] } | null,
}));
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: typeof session) => unknown) => select(session),
  registerOrgIdProvider: vi.fn(),
}));

vi.mock('./useFeatureLink', () => ({
  useFeatureLink: () => ({
    save: saveMock,
    remove: removeMock,
    saving: false,
    error: hookState.error,
    errorDetail: hookState.errorDetail,
    clearError: clearErrorMock,
  }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const asPersonOf = (scope: string, ...actions: string[]) => {
  session.tokens = { accessToken: `x.${btoa(JSON.stringify({ scope }))}.x` };
  session.user = { permissions: actions.map((action) => ({ resource: 'devices', action })) };
};

const baseProps = {
  policyId: 'policy-1',
  existingLink: null,
  onLinkChanged: vi.fn(),
  linkedPolicyId: undefined,
  parentLink: null,
} as any;

describe('PatchTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    session.tokens = null;
    session.user = null;
    hookState.error = undefined;
    hookState.errorDetail = undefined;
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ data: [] }),
    } as unknown as Response);
    saveMock.mockResolvedValue({ id: 'link-1', featureType: 'patch', inlineSettings: {} });
  });

  // Auto-approval rules live on Update Rings, but patch *sources* are the policy's
  // own install-scope gate (evaluator source-filters on settings.sources). #1428
  // wrongly stripped this control, stranding third-party patching as unreachable —
  // it's restored as a single third-party toggle (OS is always included).
  it('renders the Patch Sources third-party toggle, off by default', async () => {
    render(<PatchTab {...baseProps} />);
    await screen.findByText('Approval Ring');
    expect(screen.getByText('Patch Sources')).toBeInTheDocument();
    const toggle = screen.getByTestId('patch-third-party-sources-toggle');
    expect(toggle).toHaveAttribute('aria-checked', 'false');
  });

  it('adds third_party to sources on save when the toggle is switched on', async () => {
    render(<PatchTab {...baseProps} />);
    fireEvent.click(await screen.findByTestId('patch-third-party-sources-toggle'));
    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [, payload] = saveMock.mock.calls[0];
    expect(payload.inlineSettings.sources).toEqual(['os', 'third_party']);
  });

  it('hydrates the third-party toggle on, and drops third_party back to [os] when switched off', async () => {
    render(
      <PatchTab
        {...baseProps}
        existingLink={{
          id: 'link-1',
          featureType: 'patch',
          featurePolicyId: null,
          inlineSettings: { sources: ['os', 'third_party'] },
        }}
      />
    );
    const toggle = await screen.findByTestId('patch-third-party-sources-toggle');
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [, payload] = saveMock.mock.calls[0];
    expect(payload.inlineSettings.sources).toEqual(['os']);
  });

  it('does not render the Automatic Approval section', async () => {
    render(<PatchTab {...baseProps} />);
    await screen.findByText('Approval Ring');
    expect(screen.queryByText('Automatic Approval')).toBeNull();
    expect(screen.queryByTestId('auto-approve-toggle')).toBeNull();
    expect(screen.queryByTestId('auto-approve-severity-critical')).toBeNull();
    expect(screen.queryByTestId('auto-approve-deferral')).toBeNull();
  });

  it('keeps the Approval Ring link and Installation Schedule', async () => {
    render(<PatchTab {...baseProps} />);
    expect(await screen.findByText('Approval Ring')).toBeInTheDocument();
    expect(screen.getByText('No ring (manual approvals only)')).toBeInTheDocument();
    expect(screen.getByText('Installation Schedule')).toBeInTheDocument();
    expect(screen.getByText('Reboot Policy')).toBeInTheDocument();
  });

  // #2609: schedule fields rendered <label> with no htmlFor/id association, so
  // screen readers announced an unnamed control and getByLabel(...) failed.
  it('associates the schedule labels with their inputs (a11y, #2609)', async () => {
    render(<PatchTab {...baseProps} />);
    await screen.findByText('Installation Schedule');

    expect(screen.getByLabelText('Frequency')).toBeInTheDocument();
    expect(screen.getByLabelText('Time')).toBeInTheDocument();

    // Weekly is the default frequency, so the Day of week select is present.
    expect(screen.getByLabelText('Day of week')).toBeInTheDocument();
  });

  it('links the policy to the selected ring on save', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [{ id: 'ring-1', name: 'Pilot', ringOrder: 1, deferralDays: 0, gracePeriodHours: 4 }],
      }),
    } as unknown as Response);

    render(<PatchTab {...baseProps} />);
    fireEvent.change(await screen.findByTestId('approval-ring-select'), { target: { value: 'ring-1' } });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [, payload] = saveMock.mock.calls[0];
    expect(payload.featurePolicyId).toBe('ring-1');
  });

  // #8187: approval and application rules live on the Update Ring. The tab
  // must never send them (since #8188 the API strips them from any write).
  const LEGACY_APPROVAL_KEYS = ['apps', 'autoApprove', 'autoApproveSeverities', 'autoApproveDeferralDays'];
  const STORED_LEGACY_INLINE = {
    sources: ['third_party'],
    autoApprove: true,
    autoApproveSeverities: ['critical'],
    autoApproveDeferralDays: 3,
    apps: [{ source: 'third_party', packageId: 'Mozilla.Firefox', displayName: 'Firefox', action: 'block' }],
  };

  it('saves without any approval or application-rule keys, even when the link stores them', async () => {
    render(
      <PatchTab
        {...baseProps}
        existingLink={{ id: 'link-1', featureType: 'patch', featurePolicyId: null, inlineSettings: STORED_LEGACY_INLINE }}
      />
    );
    fireEvent.click(await screen.findByRole('button', { name: /save/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [, payload] = saveMock.mock.calls[0];
    for (const key of LEGACY_APPROVAL_KEYS) expect(payload.inlineSettings).not.toHaveProperty(key);
    expect(payload.inlineSettings.sources).toEqual(['third_party']);
  });

  it('Change for this policy does not copy approval or application-rule keys from the parent', async () => {
    render(
      <PatchTab
        {...baseProps}
        parentLink={{ id: 'parent-link', featureType: 'patch', featurePolicyId: null, inlineSettings: STORED_LEGACY_INLINE }}
      />
    );
    fireEvent.click(await screen.findByTestId('feature-tab-change-for-policy'));
    expect(saveMock).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [linkId, payload] = saveMock.mock.calls[0];
    expect(linkId).toBeNull();
    for (const key of LEGACY_APPROVAL_KEYS) expect(payload.inlineSettings).not.toHaveProperty(key);
  });

  it('no longer renders the application-rules editor', async () => {
    render(
      <PatchTab
        {...baseProps}
        existingLink={{ id: 'link-1', featureType: 'patch', featurePolicyId: null, inlineSettings: STORED_LEGACY_INLINE }}
      />
    );
    await screen.findByText('Approval Ring');
    expect(screen.queryByText('Application Rules')).toBeNull();
    expect(screen.queryByTestId('app-rules-add')).toBeNull();
  });

  it('a ring that the server refuses says so as an alert outside the part that scrolls', async () => {
    fetchMock.mockImplementation(async (_url, init) => ((init as RequestInit | undefined)?.method === 'POST'
      ? { ok: false, status: 409, json: async () => ({ error: 'A ring with this name exists already.' }) }
      : { ok: true, status: 200, json: async () => ({ data: [] }) }) as unknown as Response);
    render(<PatchTab {...baseProps} />);
    fireEvent.click(await screen.findByTestId('patch-new-ring'));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getAllByRole('textbox')[0]!, { target: { value: 'Pilot' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /^create ring$/i }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('A ring with this name exists already.');
    const scrolls = dialog.querySelector('form')!.closest('.overflow-y-auto')!;
    expect(scrolls).not.toContainElement(alert);
    expect(alert.nextElementSibling).toBe(scrolls);
  });

  // #9565: the dropdown rendered "[2] Broad — Production (7d hold)" — an
  // unexplained bracketed rollout order and a label unlike the ring's name
  // everywhere else. Options are now the ring's name; the order and hold are
  // spelled out for the selected ring below the select.
  it('labels ring options with the ring name only and explains order and hold for the selection', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          { id: 'ring-2', name: 'Broad — Production', ringOrder: 2, deferralDays: 7, gracePeriodHours: 4 },
        ],
      }),
    } as unknown as Response);

    render(<PatchTab {...baseProps} />);
    const option = await screen.findByRole('option', { name: 'Broad — Production' });
    expect(option.textContent).toBe('Broad — Production');
    expect(screen.queryByTestId('approval-ring-details')).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId('approval-ring-select'), { target: { value: 'ring-2' } });
    const details = screen.getByTestId('approval-ring-details');
    expect(details).toHaveTextContent(/rollout order 2/i);
    expect(details).toHaveTextContent(/7-day hold/i);
  });

  it('says the linked ring owns approval, or that approval is manual without one', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [{ id: 'ring-1', name: 'Pilot', ringOrder: 1, deferralDays: 0, gracePeriodHours: 4 }],
      }),
    } as unknown as Response);
    render(<PatchTab {...baseProps} />);
    const hint = await screen.findByTestId('patch-ring-owns-approval-hint');
    expect(hint).toHaveTextContent('No ring linked — patches install only after manual approval.');

    fireEvent.change(screen.getByTestId('approval-ring-select'), { target: { value: 'ring-1' } });
    expect(screen.getByTestId('patch-ring-owns-approval-hint')).toHaveTextContent(
      'Auto-approval and application rules are set on the linked Update Ring.',
    );
  });

  it('an organization user, whom the ring list refuses, reads that access is missing, without Retry', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, json: vi.fn().mockResolvedValue({ error: 'Partner access required' }) } as unknown as Response);
    render(
      <PatchTab
        {...baseProps}
        existingLink={{ id: 'link-1', featureType: 'patch', featurePolicyId: 'ring-1', inlineSettings: STORED_LEGACY_INLINE }}
      />,
    );
    const denied = await screen.findByTestId('patch-rings-denied');
    expect(denied).toHaveTextContent('You don\'t have access to the update rings');
    expect(denied).toHaveTextContent('The ring linked to this policy is kept.');
    expect(screen.queryByText('Failed to load update rings')).toBeNull();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /new ring/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saveMock.mock.calls[0][1].featurePolicyId).toBe('ring-1');
  });

  it.each([
    ['a person of an organization', 'organization', ['read', 'write']],
    ['a person of the partner who may not read devices', 'partner', []],
  ])('does not ask for the rings as %s, and says that access is missing', async (_who, scope, actions) => {
    asPersonOf(scope, ...actions);
    render(
      <PatchTab
        {...baseProps}
        existingLink={{ id: 'link-1', featureType: 'patch', featurePolicyId: 'ring-1', inlineSettings: STORED_LEGACY_INLINE }}
      />,
    );
    const denied = await screen.findByTestId('patch-rings-denied');
    expect(denied).toHaveTextContent('You don\'t have access to the update rings');
    expect(denied).toHaveTextContent('The ring linked to this policy is kept.');
    expect(screen.queryByText('No ring (manual approvals only)')).toBeNull();
    expect(screen.queryByTestId('patch-new-ring')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saveMock.mock.calls[0][1].featurePolicyId).toBe('ring-1');
  });

  it('claims nothing about a ring to a person who may not see the rings, when the policy links none', async () => {
    asPersonOf('organization', 'read');
    render(<PatchTab {...baseProps} />);
    expect(screen.getByTestId('patch-rings-denied')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/No ring/);
  });

  it('says that access is missing also when the token comes after the page, whatever the first question brings', async () => {
    let answer: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const { rerender } = render(<PatchTab {...baseProps} />);
    asPersonOf('organization', 'read');
    rerender(<PatchTab {...baseProps} policyId="policy-2" />);
    expect(await screen.findByTestId('patch-rings-denied')).toBeInTheDocument();
    answer({ ok: false, status: 503, json: vi.fn() } as unknown as Response);
    await new Promise((done) => setTimeout(done, 20));
    expect(screen.getByTestId('patch-rings-denied')).toBeInTheDocument();
  });

  it('asks for the rings as a person of the partner who may read devices', async () => {
    asPersonOf('partner', 'read');
    render(<PatchTab {...baseProps} />);
    expect(await screen.findByTestId('approval-ring-select')).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/update-rings')).toHaveLength(1);
  });

  it('shows an error with Retry, never "No ring", when the rings cannot be read, and keeps the stored ring', async () => {
    const reporter = vi.fn();
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503, json: vi.fn() } as unknown as Response);
    render(
      <FeatureDirtyReporterContext.Provider value={reporter}>
        <PatchTab
          {...baseProps}
          existingLink={{ id: 'link-1', featureType: 'patch', featurePolicyId: 'ring-1', inlineSettings: STORED_LEGACY_INLINE }}
        />
      </FeatureDirtyReporterContext.Provider>,
    );
    const alert = await screen.findByTestId('patch-rings-error');
    expect(alert).toHaveTextContent('Failed to load update rings');
    expect(alert).toHaveTextContent('The ring linked to this policy is kept.');
    expect(screen.queryByTestId('approval-ring-select')).toBeNull();
    expect(screen.queryByText('No ring (manual approvals only)')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saveMock.mock.calls[0][1].featurePolicyId).toBe('ring-1');

    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ data: [{ id: 'ring-1', name: 'Pilot', ringOrder: 1, deferralDays: 0, gracePeriodHours: 4 }] }),
    } as unknown as Response);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('approval-ring-select')).toHaveValue('ring-1');
    expect(screen.queryByTestId('patch-rings-error')).toBeNull();
    // Reading again is not an unsaved edit.
    expect(reporter).not.toHaveBeenCalledWith(true);
  });

  it('shows a repair prompt for a link whose ring is no longer available, and lets a ring be chosen', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [{ id: 'ring-1', name: 'Pilot', ringOrder: 1, deferralDays: 0, gracePeriodHours: 4 }],
      }),
    } as unknown as Response);
    render(
      <PatchTab
        {...baseProps}
        existingLink={{ id: 'link-1', featureType: 'patch', featurePolicyId: 'gone-ring', inlineSettings: STORED_LEGACY_INLINE }}
      />
    );
    const prompt = await screen.findByTestId('patch-ring-invalid');
    expect(prompt).toHaveTextContent('The linked Update Ring is no longer available');

    fireEvent.change(screen.getByTestId('approval-ring-select'), { target: { value: 'ring-1' } });
    expect(screen.queryByTestId('patch-ring-invalid')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saveMock.mock.calls[0][1].featurePolicyId).toBe('ring-1');
  });

  // #1872: sole-patch-source enforcement toggle.
  it('renders the exclusive Windows Update toggle, off by default', async () => {
    render(<PatchTab {...baseProps} />);
    const toggle = await screen.findByTestId('patch-exclusive-windows-update-toggle');
    expect(toggle).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Manage Windows Update exclusively through Breeze')).toBeInTheDocument();
  });

  it('persists exclusiveWindowsUpdate=true in the save payload when toggled on', async () => {
    render(<PatchTab {...baseProps} />);
    fireEvent.click(await screen.findByTestId('patch-exclusive-windows-update-toggle'));
    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [, payload] = saveMock.mock.calls[0];
    expect(payload.inlineSettings.exclusiveWindowsUpdate).toBe(true);
  });

  it('hydrates the toggle from a stored exclusiveWindowsUpdate value', async () => {
    render(
      <PatchTab
        {...baseProps}
        existingLink={{
          id: 'link-1',
          featureType: 'patch',
          featurePolicyId: null,
          inlineSettings: { sources: ['os'], exclusiveWindowsUpdate: true },
        }}
      />
    );
    const toggle = await screen.findByTestId('patch-exclusive-windows-update-toggle');
    expect(toggle).toHaveAttribute('aria-checked', 'true');
  });

  // #3197: operator-configurable warning window before a patch-triggered reboot.
  it('renders the reboot delay input with the default value when reboot policy is not "never"', async () => {
    render(<PatchTab {...baseProps} />);
    const input = await screen.findByTestId('patch-reboot-delay-minutes');
    expect(input).toHaveValue(15);
  });

  it('hides the reboot delay input when reboot policy is "never"', async () => {
    render(
      <PatchTab
        {...baseProps}
        existingLink={{
          id: 'link-1',
          featureType: 'patch',
          featurePolicyId: null,
          inlineSettings: { sources: ['os'], rebootPolicy: 'never' },
        }}
      />
    );
    await screen.findByText('Reboot Policy');
    expect(screen.queryByTestId('patch-reboot-delay-minutes')).toBeNull();
  });

  it('persists rebootDelayMinutes in the save payload when changed', async () => {
    render(<PatchTab {...baseProps} />);
    fireEvent.change(await screen.findByTestId('patch-reboot-delay-minutes'), {
      target: { value: '30' },
    });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [, payload] = saveMock.mock.calls[0];
    expect(payload.inlineSettings.rebootDelayMinutes).toBe(30);
  });

  it('hydrates the reboot delay input from a stored rebootDelayMinutes value', async () => {
    render(
      <PatchTab
        {...baseProps}
        existingLink={{
          id: 'link-1',
          featureType: 'patch',
          featurePolicyId: null,
          inlineSettings: { sources: ['os'], rebootDelayMinutes: 45 },
        }}
      />
    );
    const input = await screen.findByTestId('patch-reboot-delay-minutes');
    expect(input).toHaveValue(45);
  });

  // #3207: end-user reboot deferral. Off by default — the budget fields only
  // exist once an admin opts in, so the tab cannot imply a Postpone button that
  // no device will ever show.
  it('offers the deferral toggle, off, and hides the budget fields until it is on', async () => {
    render(<PatchTab {...baseProps} />);
    const toggle = await screen.findByTestId('patch-reboot-allow-deferral-toggle');
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByTestId('patch-reboot-max-deferrals')).toBeNull();
    expect(screen.queryByTestId('patch-reboot-deferral-minutes')).toBeNull();
  });

  it('shows max deferrals and the deferral window once enabled', async () => {
    render(
      <PatchTab
        {...baseProps}
        existingLink={{
          id: 'link-1',
          featureType: 'patch',
          featurePolicyId: null,
          inlineSettings: { sources: ['os'], rebootAllowDeferral: true },
        }}
      />
    );
    expect(await screen.findByTestId('patch-reboot-max-deferrals')).toHaveValue(3);
    expect(screen.getByTestId('patch-reboot-deferral-minutes')).toHaveValue(60);
  });

  it('hides the whole deferral block when the reboot policy is never', async () => {
    render(
      <PatchTab
        {...baseProps}
        existingLink={{
          id: 'link-1',
          featureType: 'patch',
          featurePolicyId: null,
          inlineSettings: { sources: ['os'], rebootPolicy: 'never', rebootAllowDeferral: true },
        }}
      />
    );
    await screen.findByText('Reboot Policy');
    expect(screen.queryByTestId('patch-reboot-allow-deferral-toggle')).toBeNull();
    expect(screen.queryByTestId('patch-reboot-max-deferrals')).toBeNull();
  });

  it('hydrates the budget fields from stored values', async () => {
    render(
      <PatchTab
        {...baseProps}
        existingLink={{
          id: 'link-1',
          featureType: 'patch',
          featurePolicyId: null,
          inlineSettings: {
            sources: ['os'],
            rebootAllowDeferral: true,
            rebootMaxDeferrals: 2,
            rebootDeferralMinutes: 30,
          },
        }}
      />
    );
    expect(await screen.findByTestId('patch-reboot-max-deferrals')).toHaveValue(2);
    expect(screen.getByTestId('patch-reboot-deferral-minutes')).toHaveValue(30);
  });

  it('persists the deferral settings in the save payload', async () => {
    render(<PatchTab {...baseProps} />);
    fireEvent.click(await screen.findByTestId('patch-reboot-allow-deferral-toggle'));
    fireEvent.change(await screen.findByTestId('patch-reboot-max-deferrals'), {
      target: { value: '5' },
    });
    fireEvent.change(screen.getByTestId('patch-reboot-deferral-minutes'), {
      target: { value: '45' },
    });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [, payload] = saveMock.mock.calls[0];
    expect(payload.inlineSettings.rebootAllowDeferral).toBe(true);
    expect(payload.inlineSettings.rebootMaxDeferrals).toBe(5);
    expect(payload.inlineSettings.rebootDeferralMinutes).toBe(45);
  });

  it('sends deferral off by default so an untouched policy keeps today’s behaviour', async () => {
    render(<PatchTab {...baseProps} />);
    await screen.findByTestId('patch-reboot-delay-minutes');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [, payload] = saveMock.mock.calls[0];
    expect(payload.inlineSettings.rebootAllowDeferral).toBe(false);
  });

  // #5128 W3 — offline behaviour for scheduled installs.
  describe('offline behaviour (#5128 W3)', () => {
    it('renders both options with queue selected by default', async () => {
      render(<PatchTab {...baseProps} />);
      const group = await screen.findByTestId('patch-offline-behavior');
      expect(group).toHaveAttribute('role', 'radiogroup');
      expect(screen.getByText('Queue for offline devices')).toBeInTheDocument();
      expect(screen.getByText('Skip offline devices')).toBeInTheDocument();

      const queue = screen.getByTestId('patch-offline-behavior-queue') as HTMLInputElement;
      const skip = screen.getByTestId('patch-offline-behavior-skip') as HTMLInputElement;
      expect(queue.checked).toBe(true);
      expect(skip.checked).toBe(false);
    });

    it("sends offlineBehavior 'queue' on an untouched policy", async () => {
      render(<PatchTab {...baseProps} />);
      await screen.findByTestId('patch-offline-behavior');
      fireEvent.click(screen.getByRole('button', { name: /save/i }));

      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      const [, payload] = saveMock.mock.calls[0];
      expect(payload.inlineSettings.offlineBehavior).toBe('queue');
    });

    it("persists a switch to 'skip' in the save payload", async () => {
      render(<PatchTab {...baseProps} />);
      fireEvent.click(await screen.findByTestId('patch-offline-behavior-skip'));
      fireEvent.click(screen.getByRole('button', { name: /save/i }));

      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      const [, payload] = saveMock.mock.calls[0];
      expect(payload.inlineSettings.offlineBehavior).toBe('skip');
    });

    it('hydrates from a stored offlineBehavior', async () => {
      render(
        <PatchTab
          {...baseProps}
          existingLink={{
            id: 'link-1',
            featureType: 'patch',
            featurePolicyId: null,
            inlineSettings: { offlineBehavior: 'skip' },
          }}
        />
      );
      const skip = (await screen.findByTestId(
        'patch-offline-behavior-skip'
      )) as HTMLInputElement;
      expect(skip.checked).toBe(true);
    });
  });

  describe('inline ring editor', () => {
    it('creates a ring inline, refetches, and auto-selects it', async () => {
      fetchMock.mockImplementation((_url: any, opts: any) => {
        if (opts?.method === 'POST') {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: vi.fn().mockResolvedValue({ data: { id: 'ring-9' } }),
          } as unknown as Response);
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: vi.fn().mockResolvedValue({
            data: [{ id: 'ring-9', name: 'Broad', enabled: true, ringOrder: 0, deferralDays: 0, gracePeriodHours: 4 }],
          }),
        } as unknown as Response);
      });

      render(<PatchTab {...baseProps} />);
      fireEvent.click(await screen.findByRole('button', { name: /new ring/i }));
      fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Broad' } });
      fireEvent.click(screen.getByRole('button', { name: /create ring/i }));

      await waitFor(() => expect(screen.getByTestId('approval-ring-select')).toHaveValue('ring-9'));
      const postCall = fetchMock.mock.calls.find(([, o]: any) => o?.method === 'POST');
      expect(postCall?.[0]).toBe('/update-rings');
    });

    // #9565: the inline "New ring" editor defaults the rollout order to one
    // past the highest existing ring, like the /patches page.
    it('defaults a new ring to the next rollout order after the loaded rings', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({
          data: [
            { id: 'ring-1', name: 'Pilot', enabled: true, ringOrder: 1, deferralDays: 0, gracePeriodHours: 4 },
            { id: 'ring-3', name: 'Broad', enabled: true, ringOrder: 3, deferralDays: 7, gracePeriodHours: 4 },
          ],
        }),
      } as unknown as Response);

      render(<PatchTab {...baseProps} />);
      await screen.findByRole('option', { name: 'Pilot' });
      fireEvent.click(screen.getByRole('button', { name: /new ring/i }));
      expect((screen.getByLabelText(/rollout order/i) as HTMLInputElement).value).toBe('4');
    });

    // #12305: a partner lost a long ring form to one click outside the dialog.
    describe('unsaved changes guard (#12305)', () => {
      const backdrop = () => document.querySelector('.dialog-backdrop') as HTMLElement;
      const nameInput = () => screen.getByPlaceholderText('e.g. Pilot, Broad') as HTMLInputElement;
      const ringDialog = () => screen.getAllByRole('dialog')[0];
      const discardDialog = () => screen.queryByTestId('discard-ring-changes-dialog');

      beforeEach(() => useUiStore.setState({ dirtyFormCount: 0 }));

      async function openAndType() {
        render(<PatchTab {...baseProps} />);
        fireEvent.click(await screen.findByRole('button', { name: /new ring/i }));
        fireEvent.change(nameInput(), { target: { value: 'Pilot' } });
        await waitFor(() => expect(useUiStore.getState().dirtyFormCount).toBe(1));
      }

      it('still closes an untouched form on a backdrop click, with no prompt', async () => {
        render(<PatchTab {...baseProps} />);
        fireEvent.click(await screen.findByRole('button', { name: /new ring/i }));

        fireEvent.click(backdrop());

        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(discardDialog()).not.toBeInTheDocument();
      });

      it('ignores a backdrop click once the form has changes, and keeps what was typed', async () => {
        await openAndType();

        fireEvent.click(backdrop());

        expect(ringDialog()).toBeInTheDocument();
        expect(nameInput().value).toBe('Pilot');
        expect(discardDialog()).not.toBeInTheDocument();
      });

      it.each([
        ['Escape', () => fireEvent.keyDown(ringDialog(), { key: 'Escape' })],
        ['the close button', () => fireEvent.click(within(ringDialog()).getByRole('button', { name: /^close$/i }))],
        ['Cancel', () => fireEvent.click(within(ringDialog()).getByRole('button', { name: /^cancel$/i }))],
      ])('asks before %s discards changes: keep editing keeps the form, discard closes it', async (_label, dismiss) => {
        await openAndType();

        dismiss();
        const confirm = (await screen.findByTestId('discard-ring-changes-dialog')).closest('[role="dialog"]') as HTMLElement;
        fireEvent.click(within(confirm).getByRole('button', { name: /^cancel$/i }));
        await waitFor(() => expect(discardDialog()).not.toBeInTheDocument());
        expect(nameInput().value).toBe('Pilot');

        dismiss();
        fireEvent.click(await screen.findByTestId('discard-ring-changes-confirm'));
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(useUiStore.getState().dirtyFormCount).toBe(0);
      });

      it('opens an existing ring for edit as unchanged, so a backdrop click still closes it', async () => {
        const ring = {
          id: 'ring-1', name: 'Pilot', description: null, enabled: true, ringOrder: 1, deferralDays: 3,
          deadlineDays: 7, gracePeriodHours: 4,
          categoryRules: [{ category: 'security', autoApprove: true }],
          appRules: [{ source: 'third_party', packageId: 'Mozilla.Firefox', displayName: 'Firefox', action: 'block' }],
        };
        fetchMock.mockResolvedValue({
          ok: true, status: 200, json: vi.fn().mockResolvedValue({ data: [ring] }),
        } as unknown as Response);
        render(
          <PatchTab
            {...baseProps}
            existingLink={{ id: 'link-1', featureType: 'patch', featurePolicyId: 'ring-1', inlineSettings: { sources: ['os'] } }}
          />
        );
        fireEvent.click(await screen.findByTestId('patch-edit-ring'));
        expect(await screen.findByText('Firefox')).toBeInTheDocument();
        expect(useUiStore.getState().dirtyFormCount).toBe(0);

        fireEvent.click(backdrop());

        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(discardDialog()).not.toBeInTheDocument();
      });
    });

    it('shows the hold and the deadline of the ring, not a restart value that nothing uses', async () => {
      const ring = { id: 'ring-1', name: 'Pilot', description: null, enabled: true, ringOrder: 1, deferralDays: 3, deadlineDays: 7, gracePeriodHours: 4, categoryRules: [] };
      fetchMock.mockResolvedValue({
        ok: true, status: 200, json: vi.fn().mockResolvedValue({ data: [ring] }),
      } as unknown as Response);
      render(
        <PatchTab
          {...baseProps}
          existingLink={{ id: 'link-1', featureType: 'patch', featurePolicyId: 'ring-1', inlineSettings: { sources: ['os'] } }}
        />
      );
      const summary = (await screen.findByText(/^Hold:/)).parentElement!;
      expect(summary).toHaveTextContent('3d');
      expect(summary).toHaveTextContent('7d');
      expect(summary).not.toHaveTextContent(/reboot/i);
    });

    it('says when a patch is overdue if the ring has no deadline of its own', async () => {
      const ring = { id: 'ring-1', name: 'Pilot', description: null, enabled: true, ringOrder: 1, deferralDays: 3, deadlineDays: null, gracePeriodHours: 4, categoryRules: [] };
      fetchMock.mockResolvedValue({
        ok: true, status: 200, json: vi.fn().mockResolvedValue({ data: [ring] }),
      } as unknown as Response);
      render(
        <PatchTab
          {...baseProps}
          existingLink={{ id: 'link-1', featureType: 'patch', featurePolicyId: 'ring-1', inlineSettings: { sources: ['os'] } }}
        />
      );
      expect(await screen.findByText(/^Deadline:/)).toHaveTextContent(/^Deadline:\s*when the hold ends$/);
    });

    it('surfaces an error when inline ring create fails', async () => {
      fetchMock.mockImplementation((_url: any, opts: any) => {
        if (opts?.method === 'POST') {
          return Promise.resolve({ ok: false, status: 500, json: vi.fn().mockResolvedValue({}) } as unknown as Response);
        }
        return Promise.resolve({ ok: true, status: 200, json: vi.fn().mockResolvedValue({ data: [] }) } as unknown as Response);
      });

      render(<PatchTab {...baseProps} />);
      fireEvent.click(await screen.findByRole('button', { name: /new ring/i }));
      fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Broad' } });
      fireEvent.click(screen.getByRole('button', { name: /create ring/i }));

      expect(await screen.findByText('Failed to create update ring')).toBeInTheDocument();
    });

    it('does not call a just-created ring unavailable when the ring refetch fails', async () => {
      let gets = 0;
      fetchMock.mockImplementation((_url: any, opts: any) => {
        if (opts?.method === 'POST') {
          return Promise.resolve({ ok: true, status: 200, json: vi.fn().mockResolvedValue({ data: { id: 'ring-9' } }) } as unknown as Response);
        }
        gets += 1;
        if (gets > 1) return Promise.resolve({ ok: false, status: 503, json: vi.fn() } as unknown as Response);
        return Promise.resolve({ ok: true, status: 200, json: vi.fn().mockResolvedValue({ data: [] }) } as unknown as Response);
      });

      render(<PatchTab {...baseProps} />);
      fireEvent.click(await screen.findByRole('button', { name: /new ring/i }));
      fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Broad' } });
      fireEvent.click(screen.getByRole('button', { name: /create ring/i }));

      expect(await screen.findByText('Failed to load update rings')).toBeInTheDocument();
      expect(screen.queryByTestId('patch-ring-invalid')).toBeNull();
    });

    it("surfaces the server's reason when an inline ring save is rejected", async () => {
      fetchMock.mockImplementation((_url: any, opts: any) => {
        if (opts?.method === 'POST') {
          return Promise.resolve({
            ok: false,
            status: 400,
            json: vi.fn().mockResolvedValue({ error: 'Duplicate application rule: third_party|mozilla.firefox' }),
          } as unknown as Response);
        }
        return Promise.resolve({ ok: true, status: 200, json: vi.fn().mockResolvedValue({ data: [] }) } as unknown as Response);
      });

      render(<PatchTab {...baseProps} />);
      fireEvent.click(await screen.findByRole('button', { name: /new ring/i }));
      fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Broad' } });
      fireEvent.click(screen.getByRole('button', { name: /create ring/i }));

      expect(await screen.findByText('Duplicate application rule: third_party|mozilla.firefox')).toBeInTheDocument();
    });

    it("carries the edited ring's application rules in the inline ring save", async () => {
      const ring = {
        id: 'ring-1', name: 'Pilot', enabled: true, ringOrder: 1, deferralDays: 0, gracePeriodHours: 4,
        appRules: [{ source: 'third_party', packageId: 'Mozilla.Firefox', displayName: 'Firefox', action: 'block' }],
      };
      fetchMock.mockImplementation((_url: any, opts: any) => {
        if (opts?.method === 'PATCH') {
          return Promise.resolve({ ok: true, status: 200, json: vi.fn().mockResolvedValue({ data: ring }) } as unknown as Response);
        }
        return Promise.resolve({ ok: true, status: 200, json: vi.fn().mockResolvedValue({ data: [ring] }) } as unknown as Response);
      });

      render(
        <PatchTab
          {...baseProps}
          existingLink={{ id: 'link-1', featureType: 'patch', featurePolicyId: 'ring-1', inlineSettings: { sources: ['os'] } }}
        />
      );
      fireEvent.click(await screen.findByTestId('patch-edit-ring'));
      expect(await screen.findByText('Firefox')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /save ring|save changes/i }));

      await waitFor(() => expect(fetchMock.mock.calls.some(([, o]: any) => o?.method === 'PATCH')).toBe(true));
      const patchCall = fetchMock.mock.calls.find(([, o]: any) => o?.method === 'PATCH');
      expect(JSON.parse((patchCall![1] as any).body).appRules).toEqual([
        expect.objectContaining({ packageId: 'Mozilla.Firefox', action: 'block' }),
      ]);
    });
  });

  // #8030: custom restart-prompt text. Blank keeps the agent's built-in copy.
  describe('restart-prompt text', () => {
    it('renders empty title, body and button fields by default and saves them as null', async () => {
      render(<PatchTab {...baseProps} />);
      expect(await screen.findByTestId('patch-reboot-prompt-title')).toHaveValue('');
      expect(screen.getByTestId('patch-reboot-prompt-body')).toHaveValue('');
      expect(screen.getByTestId('patch-reboot-prompt-button')).toHaveValue('');

      fireEvent.click(screen.getByRole('button', { name: /save/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      const [, payload] = saveMock.mock.calls[0];
      expect(payload.inlineSettings.rebootPromptTitle).toBeNull();
      expect(payload.inlineSettings.rebootPromptBody).toBeNull();
      expect(payload.inlineSettings.rebootPromptButton).toBeNull();
    });

    it('persists custom text in the save payload', async () => {
      render(<PatchTab {...baseProps} />);
      fireEvent.change(await screen.findByTestId('patch-reboot-prompt-title'), { target: { value: 'Neustart' } });
      fireEvent.change(screen.getByTestId('patch-reboot-prompt-body'), {
        target: { value: 'Neustart in {{countdown}}.' },
      });
      fireEvent.change(screen.getByTestId('patch-reboot-prompt-button'), { target: { value: 'Jetzt' } });
      fireEvent.click(screen.getByRole('button', { name: /save/i }));

      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      const [, payload] = saveMock.mock.calls[0];
      expect(payload.inlineSettings.rebootPromptTitle).toBe('Neustart');
      expect(payload.inlineSettings.rebootPromptBody).toBe('Neustart in {{countdown}}.');
      expect(payload.inlineSettings.rebootPromptButton).toBe('Jetzt');
    });

    it('hydrates the fields from stored values', async () => {
      render(
        <PatchTab
          {...baseProps}
          existingLink={{
            id: 'link-1',
            featureType: 'patch',
            featurePolicyId: null,
            inlineSettings: { sources: ['os'], rebootPromptTitle: 'Titel', rebootPromptBody: null },
          }}
        />
      );
      expect(await screen.findByTestId('patch-reboot-prompt-title')).toHaveValue('Titel');
      expect(screen.getByTestId('patch-reboot-prompt-body')).toHaveValue('');
    });

    it('blocks save on markup or an unknown placeholder, then proceeds once fixed', async () => {
      render(<PatchTab {...baseProps} />);
      const body = await screen.findByTestId('patch-reboot-prompt-body');
      fireEvent.change(body, { target: { value: 'Restart in {{countdwon}}' } });
      fireEvent.click(screen.getByRole('button', { name: /save/i }));
      expect(await screen.findByTestId('patch-reboot-prompt-error')).toBeInTheDocument();
      expect(saveMock).not.toHaveBeenCalled();

      fireEvent.change(body, { target: { value: 'Restart in {{countdown}}' } });
      fireEvent.click(screen.getByRole('button', { name: /save/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
    });

    it('shows the prompt error once, inline, when the fields are visible', async () => {
      render(<PatchTab {...baseProps} />);
      fireEvent.change(await screen.findByTestId('patch-reboot-prompt-title'), { target: { value: '<b>x</b>' } });
      fireEvent.click(screen.getByRole('button', { name: /save/i }));
      expect(await screen.findByTestId('patch-reboot-prompt-error')).toBeInTheDocument();
      expect(screen.getAllByText(/must be plain text/i)).toHaveLength(1);
    });

    it('still blocks a save with invalid hidden text under the never policy, via the banner', async () => {
      render(
        <PatchTab
          {...baseProps}
          existingLink={{
            id: 'link-1',
            featureType: 'patch',
            featurePolicyId: null,
            inlineSettings: { sources: ['os'], rebootPolicy: 'never', rebootPromptTitle: '<b>x</b>' },
          }}
        />
      );
      await screen.findByText('Approval Ring');
      fireEvent.click(screen.getByRole('button', { name: /save/i }));
      expect(await screen.findByText(/must be plain text/i)).toBeInTheDocument();
      expect(screen.queryByTestId('patch-reboot-prompt-error')).toBeNull();
      expect(saveMock).not.toHaveBeenCalled();
    });

    it('hides the prompt-text fields when the reboot policy is never', async () => {
      render(
        <PatchTab
          {...baseProps}
          existingLink={{
            id: 'link-1',
            featureType: 'patch',
            featurePolicyId: null,
            inlineSettings: { sources: ['os'], rebootPolicy: 'never' },
          }}
        />
      );
      await screen.findByText('Approval Ring');
      expect(screen.queryByTestId('patch-reboot-prompt-title')).toBeNull();
      expect(screen.queryByTestId('reboot-prompt-preview')).toBeNull();
    });

    // #10190 W05: the card preview follows the fields as they are edited.
    it('previews the restart card from the fields being edited', async () => {
      render(<PatchTab {...baseProps} />);
      const preview = await screen.findByTestId('reboot-prompt-preview');
      expect(preview).toBeInTheDocument();
      expect(screen.getByTestId('reboot-preview-restart-now')).toHaveTextContent('Restart now');
      expect(screen.queryByTestId('reboot-preview-postpone')).toBeNull();

      fireEvent.change(screen.getByTestId('patch-reboot-prompt-button'), { target: { value: 'Restart right away' } });
      expect(screen.getByTestId('reboot-preview-restart-now')).toHaveTextContent('Restart right away');

      fireEvent.click(screen.getByTestId('patch-reboot-allow-deferral-toggle'));
      expect(screen.getByTestId('reboot-preview-postpone')).toHaveTextContent(/^Postpone until /);
    });
  });

  it('a read-only viewer gets no ring edit or create controls (#12469)', async () => {
    const ring = { id: 'ring-1', name: 'Pilot', enabled: true, ringOrder: 1, deferralDays: 0, gracePeriodHours: 4 };
    fetchMock.mockResolvedValue({
      ok: true, status: 200, json: vi.fn().mockResolvedValue({ data: [ring] }),
    } as unknown as Response);
    const link = { id: 'link-1', featureType: 'patch', featurePolicyId: 'ring-1', inlineSettings: { sources: ['os'] } };

    const editable = render(<PatchTab {...baseProps} existingLink={link} />);
    expect(await screen.findByTestId('patch-edit-ring')).toBeInTheDocument();
    expect(screen.getByTestId('patch-new-ring')).toBeInTheDocument();
    // On a narrow page the buttons go under the field, not out of the card.
    expect(screen.getByTestId('approval-ring-select')).toHaveClass('min-w-0', 'flex-1');
    expect(screen.getByTestId('patch-new-ring').parentElement).toHaveClass('flex-wrap');
    editable.unmount();

    render(
      <FeatureReadOnlyContext.Provider value={true}>
        <PatchTab {...baseProps} existingLink={link} />
      </FeatureReadOnlyContext.Provider>,
    );
    await screen.findByTestId('approval-ring-details');
    expect(screen.queryByTestId('patch-edit-ring')).toBeNull();
    expect(screen.queryByTestId('patch-new-ring')).toBeNull();
  });

  describe('ring editor and unsaved changes (#12469)', () => {
    const ring = { id: 'ring-1', name: 'Pilot', enabled: true, ringOrder: 1, deferralDays: 0, gracePeriodHours: 4 };
    const link = { id: 'link-1', featureType: 'patch', featurePolicyId: 'ring-1', inlineSettings: { sources: ['os'] } };

    it('opening the ring editor does not mark the feature dirty (#12469)', async () => {
      const reporter = vi.fn();
      fetchMock.mockResolvedValue({
        ok: true, status: 200, json: vi.fn().mockResolvedValue({ data: [ring] }),
      } as unknown as Response);
      render(
        <FeatureDirtyReporterContext.Provider value={reporter}>
          <PatchTab {...baseProps} existingLink={link} />
        </FeatureDirtyReporterContext.Provider>,
      );
      fireEvent.click(await screen.findByTestId('patch-edit-ring'));
      fireEvent.click(await screen.findByRole('button', { name: /close/i }));
      fireEvent.click(screen.getByTestId('patch-new-ring'));
      expect(reporter).not.toHaveBeenCalledWith(true);
      // A real edit on the page still reports dirty.
      fireEvent.click(screen.getByTestId('patch-third-party-sources-toggle'));
      expect(reporter).toHaveBeenCalledWith(true);
    });

    it('selecting a just-created ring marks the feature dirty (#12469)', async () => {
      const reporter = vi.fn();
      fetchMock.mockImplementation((_url: any, opts: any) => {
        if (opts?.method === 'POST') {
          return Promise.resolve({
            ok: true, status: 200, json: vi.fn().mockResolvedValue({ data: { id: 'ring-9' } }),
          } as unknown as Response);
        }
        return Promise.resolve({
          ok: true, status: 200,
          json: vi.fn().mockResolvedValue({
            data: [{ id: 'ring-9', name: 'Broad', enabled: true, ringOrder: 0, deferralDays: 0, gracePeriodHours: 4 }],
          }),
        } as unknown as Response);
      });
      render(
        <FeatureDirtyReporterContext.Provider value={reporter}>
          <PatchTab {...baseProps} />
        </FeatureDirtyReporterContext.Provider>,
      );
      fireEvent.click(await screen.findByRole('button', { name: /new ring/i }));
      fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Broad' } });
      fireEvent.click(screen.getByRole('button', { name: /create ring/i }));
      // The shell reports dirty in an effect after React commits the new selection.
      await waitFor(() => {
        expect(screen.getByTestId('approval-ring-select')).toHaveValue('ring-9');
        expect(reporter).toHaveBeenCalledWith(true);
      });
    });
  });
  describe('Suspend BitLocker before restart (#13204)', () => {
    const TOGGLE = 'patch-reboot-suspend-bitlocker-toggle';
    const ALERT = 'patch-bitlocker-execute-required';
    const stored = (extra: Record<string, unknown> = {}) => ({
      id: 'link-1',
      featureType: 'patch',
      featurePolicyId: null,
      inlineSettings: { sources: ['os'], ...extra },
    });
    const clickSave = async () => fireEvent.click(await screen.findByRole('button', { name: /^Save$/i }));

    it('is off by default and explains itself', async () => {
      render(<PatchTab {...baseProps} />);
      const toggle = await screen.findByTestId(TOGGLE);
      expect(toggle).toHaveAttribute('aria-checked', 'false');
      expect(screen.getByText('Suspend BitLocker before restart')).toBeInTheDocument();
      expect(screen.getByText(/Windows only\. For PCs with a BitLocker startup PIN or startup key/)).toBeInTheDocument();
      expect(screen.getByText('Turning this on needs the devices.execute permission and MFA.')).toBeInTheDocument();
    });

    it('saves rebootSuspendBitLocker: true once switched on', async () => {
      render(<PatchTab {...baseProps} />);
      fireEvent.click(await screen.findByTestId(TOGGLE));
      expect(screen.getByTestId(TOGGLE)).toHaveAttribute('aria-checked', 'true');
      await clickSave();
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(saveMock.mock.calls[0][1].inlineSettings.rebootSuspendBitLocker).toBe(true);
    });

    it('shows on for a loaded policy that has it on', async () => {
      render(<PatchTab {...baseProps} existingLink={stored({ rebootSuspendBitLocker: true })} />);
      expect(await screen.findByTestId(TOGGLE)).toHaveAttribute('aria-checked', 'true');
    });

    it('stays visible when the reboot policy is "never"', async () => {
      render(<PatchTab {...baseProps} existingLink={stored({ rebootPolicy: 'never' })} />);
      expect(await screen.findByTestId(TOGGLE)).toBeInTheDocument();
    });

    it('shows the alert, not the generic banner, for patch_bitlocker_execute_required', async () => {
      hookState.error = 'generic failure';
      hookState.errorDetail = { status: 403, code: 'patch_bitlocker_execute_required' };
      render(<PatchTab {...baseProps} />);
      fireEvent.click(await screen.findByTestId(TOGGLE));
      await clickSave();
      expect(await screen.findByTestId(ALERT)).toHaveTextContent(
        'Only a user with the devices.execute permission and MFA can turn on BitLocker suspension before restarts.',
      );
      expect(screen.queryByTestId('feature-tab-error')).not.toBeInTheDocument();
    });

    it('a refused save keeps the form dirty, reveals the alert and echoes it by Save (#13204)', async () => {
      hookState.error = 'generic failure';
      hookState.errorDetail = { status: 403, code: 'patch_bitlocker_execute_required' };
      const reporter = vi.fn();
      render(
        <FeatureDirtyReporterContext.Provider value={reporter}>
          <PatchTab {...baseProps} />
        </FeatureDirtyReporterContext.Provider>,
      );
      fireEvent.click(await screen.findByTestId(TOGGLE));
      await clickSave();
      const alert = await screen.findByTestId(ALERT);
      expect(alert).toHaveAttribute('data-field-error');
      await waitFor(() => expect(screen.getByTestId('save-blocked-hint')).toHaveTextContent(/devices\.execute/));
      // The shell moves focus to the field control just before the alert.
      expect(document.activeElement).not.toBe(document.body);
      expect(
        document.activeElement!.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(reporter).toHaveBeenLastCalledWith(true);
    });

    it('toggling the switch clears the refusal', async () => {
      hookState.error = 'generic failure';
      hookState.errorDetail = { status: 403, code: 'patch_bitlocker_execute_required' };
      render(<PatchTab {...baseProps} />);
      const toggle = await screen.findByTestId(TOGGLE);
      clearErrorMock.mockClear();
      fireEvent.click(toggle);
      expect(clearErrorMock).toHaveBeenCalledTimes(1);
    });

    it('keeps the generic banner for MFA_REQUIRED even when the save turns the switch on', async () => {
      hookState.error = 'MFA needed';
      hookState.errorDetail = { status: 403, code: 'MFA_REQUIRED' };
      render(<PatchTab {...baseProps} />);
      fireEvent.click(await screen.findByTestId(TOGGLE));
      await clickSave();
      expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('MFA needed');
      expect(screen.queryByTestId(ALERT)).not.toBeInTheDocument();
    });

    it('keeps the generic banner for MFA_REQUIRED when the save does not turn the switch on', async () => {
      hookState.error = 'MFA needed';
      hookState.errorDetail = { status: 403, code: 'MFA_REQUIRED' };
      render(<PatchTab {...baseProps} />);
      await clickSave();
      expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('MFA needed');
      expect(screen.queryByTestId(ALERT)).not.toBeInTheDocument();
    });

    it('shows the alert when a Remove is refused with patch_bitlocker_execute_required', async () => {
      hookState.error = 'generic failure';
      hookState.errorDetail = { status: 403, code: 'patch_bitlocker_execute_required' };
      removeMock.mockResolvedValue(false);
      render(<PatchTab {...baseProps} existingLink={stored()} />);
      fireEvent.click(await screen.findByRole('button', { name: /^Remove$/i }));
      fireEvent.click(await screen.findByTestId('feature-tab-remove-confirm'));
      await waitFor(() => expect(removeMock).toHaveBeenCalled());
      expect(await screen.findByTestId(ALERT)).toBeInTheDocument();
      expect(screen.queryByTestId('feature-tab-error')).not.toBeInTheDocument();
    });

    it('keeps the generic banner for any other refusal', async () => {
      hookState.error = 'boom';
      hookState.errorDetail = { status: 500, code: 'SOMETHING_ELSE' };
      render(<PatchTab {...baseProps} />);
      fireEvent.click(await screen.findByTestId(TOGGLE));
      await clickSave();
      expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('boom');
      expect(screen.queryByTestId(ALERT)).not.toBeInTheDocument();
    });
  });
});

// What patchSchedulerWorker.ts does, for every policy: site, organization, partner, UTC.
describe('PatchTab — the clock of the installation schedule', () => {
  it.each([['one organization', 'org-1'], ['all organizations', null]])(
    "names the time zone of each device's site in a policy of %s",
    async (_name, orgId) => {
      fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [] }) } as unknown as Response);
      render(<PatchTab {...baseProps} orgId={orgId} />);
      await screen.findByText('Approval Ring');
      expect(screen.getByTestId('patch-schedule-clock')).toHaveTextContent(
        "The time is in the time zone of each device's site. If a site has no valid time zone, that of its organization counts, then the partner's, then UTC.",
      );
      expect(screen.getByTestId('patch-schedule-time')).toHaveAccessibleDescription(/time zone of each device's site/);
    },
  );
});

describe('PatchTab: a ring that could not be saved', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('says so in the language of the page when the server gives no reason', async () => {
    fetchMock.mockImplementation(async (_url, init) => (init?.method === 'POST'
      ? new Response('{}', { status: 500 })
      : new Response(JSON.stringify({ data: [] }))));
    render(<PatchTab {...baseProps} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Neuer Ring' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getAllByRole('textbox')[0]!, { target: { value: 'Pilot' } });
    fireEvent.submit(dialog.querySelector('form')!);
    expect(await screen.findByText('Der Update-Ring konnte nicht erstellt werden')).toBeInTheDocument();
  });

  it('says so for a ring that was open for editing', async () => {
    const ring = { id: 'ring-1', name: 'Pilot', enabled: true, ringOrder: 1, deferralDays: 0, gracePeriodHours: 4 };
    fetchMock.mockImplementation(async (_url, init) => (init?.method === 'PATCH'
      ? new Response('{}', { status: 500 })
      : new Response(JSON.stringify({ data: [ring] }))));
    render(<PatchTab {...baseProps} existingLink={{ id: 'link-1', featureType: 'patch', featurePolicyId: 'ring-1', inlineSettings: { sources: ['os'] } }} />);
    fireEvent.click(await screen.findByTestId('patch-edit-ring'));
    fireEvent.submit((await screen.findByRole('dialog')).querySelector('form')!);
    expect(await screen.findByText('Der Update-Ring konnte nicht aktualisiert werden')).toBeInTheDocument();
  });
});
