import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) })),
  registerOrgIdProvider: vi.fn(),
}));

import UpdateRingForm, { type UpdateRingFormValues } from './UpdateRingForm';

// #1317: the Update Ring now owns the patch auto-approval gate. These tests
// cover the ring-level auto-approve UI (enabled toggle + severities + deferral)
// added to the ring edit form.
describe('UpdateRingForm — ring auto-approve (#1317)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('hides severity/deferral controls until auto-approve is enabled', () => {
    render(<UpdateRingForm onSubmit={vi.fn()} />);

    expect(screen.getByTestId('ring-auto-approve-section')).toBeInTheDocument();
    expect(screen.queryByTestId('ring-auto-approve-deferral')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ring-auto-approve-enabled'));

    expect(screen.getByTestId('ring-auto-approve-deferral')).toBeInTheDocument();
    expect(screen.getByTestId('ring-auto-approve-severity-critical')).toBeInTheDocument();
  });

  it('submits the typed auto-approve gate with selected severities and deferral', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);

    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), {
      target: { value: 'Pilot' },
    });
    fireEvent.click(screen.getByTestId('ring-auto-approve-enabled'));
    fireEvent.click(screen.getByTestId('ring-auto-approve-severity-critical'));
    fireEvent.click(screen.getByTestId('ring-auto-approve-severity-important'));
    fireEvent.change(screen.getByTestId('ring-auto-approve-deferral'), {
      target: { value: '7' },
    });

    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const values = onSubmit.mock.calls[0][0] as UpdateRingFormValues;
    expect(values.autoApprove).toEqual({
      enabled: true,
      severities: ['critical', 'important'],
      deferralDays: 7,
      thirdPartyApps: false,
      thirdPartyDeferralDays: 0,
      autoApproveUnrated: false,
    });
  });

  it('blocks submit when auto-approve is enabled with no severities (fail-closed)', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);

    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), {
      target: { value: 'Pilot' },
    });
    fireEvent.click(screen.getByTestId('ring-auto-approve-enabled'));
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));

    await screen.findByText(
      'Select at least one severity or enable third-party app auto-approval.'
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('hydrates the auto-approve gate from edit defaults', () => {
    render(
      <UpdateRingForm
        onSubmit={vi.fn()}
        defaultValues={{
          name: 'Broad',
          autoApprove: { enabled: true, severities: ['critical'], deferralDays: 3 },
        }}
      />
    );

    expect(screen.getByTestId('ring-auto-approve-enabled')).toBeChecked();
    expect(screen.getByTestId('ring-auto-approve-deferral')).toHaveValue(3);
  });

  // The top-level "Deferral" field was removed from the UI; the ring's fallback
  // `deferralDays` is now derived from the default rule on submit.
  it('syncs top-level deferralDays to the default rule hold on submit', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);

    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Pilot' } });
    fireEvent.click(screen.getByTestId('ring-auto-approve-enabled'));
    fireEvent.click(screen.getByTestId('ring-auto-approve-severity-critical'));
    fireEvent.change(screen.getByTestId('ring-auto-approve-deferral'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const values = onSubmit.mock.calls[0][0] as UpdateRingFormValues;
    expect(values.deferralDays).toBe(5);
    expect(values.autoApprove.deferralDays).toBe(5);
  });

  it('zeroes the fallback hold when the default rule is manual', async () => {
    const onSubmit = vi.fn();
    render(
      <UpdateRingForm
        onSubmit={onSubmit}
        defaultValues={{ name: 'Manual', deferralDays: 9, autoApprove: { enabled: false, severities: [], deferralDays: 9 } }}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const values = onSubmit.mock.calls[0][0] as UpdateRingFormValues;
    expect(values.deferralDays).toBe(0);
    expect(values.autoApprove.deferralDays).toBe(0);
  });

  it('adds an override pre-filled from the default rule and submits it in categoryRules', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);

    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Pilot' } });
    fireEvent.click(screen.getByTestId('ring-auto-approve-enabled'));
    fireEvent.click(screen.getByTestId('ring-auto-approve-severity-critical'));
    fireEvent.click(screen.getByTestId('ring-auto-approve-severity-important'));
    fireEvent.change(screen.getByTestId('ring-auto-approve-deferral'), { target: { value: '7' } });
    fireEvent.click(screen.getByRole('button', { name: /add override/i }));
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const values = onSubmit.mock.calls[0][0] as UpdateRingFormValues;
    expect(values.categoryRules).toHaveLength(1);
    expect(values.categoryRules?.[0]).toMatchObject({
      category: 'security',
      autoApprove: true,
      autoApproveSeverities: ['critical', 'important'],
      deferralDaysOverride: 7,
    });
  });

  // #2609: every form control must have an associated <label> so screen readers
  // announce a name and getByLabel(...) queries (testing-library / Playwright)
  // resolve it.
  it('associates labels with their inputs (a11y, #2609)', () => {
    render(<UpdateRingForm onSubmit={vi.fn()} />);

    // Text/number inputs in the identity + enforcement zones.
    expect(screen.getByLabelText('Name')).toBeInTheDocument();
    expect(screen.getByLabelText('Rollout order')).toBeInTheDocument();
    expect(screen.getByLabelText('Description')).toBeInTheDocument();
    expect(screen.getByLabelText('Deadline (days)')).toBeInTheDocument();
    expect(screen.getByLabelText('Reboot grace (hours)')).toBeInTheDocument();

    // The default-rule "Hold after release" input only exists once auto-approve
    // is enabled; enabling it also reveals the severities group label.
    fireEvent.click(screen.getByTestId('ring-auto-approve-enabled'));
    expect(screen.getByLabelText('Hold after release')).toBeInTheDocument();
    expect(
      screen.getByRole('group', { name: 'Auto-approve severities' })
    ).toBeInTheDocument();
  });

  it('an empty deadline says what it means, not that there is none', () => {
    render(<UpdateRingForm onSubmit={vi.fn()} />);
    expect(screen.getByLabelText('Deadline (days)')).toHaveAttribute('placeholder', 'When the hold ends');
  });

  it('submits deadlineDays as null when left blank', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);

    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Pilot' } });
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect((onSubmit.mock.calls[0][0] as UpdateRingFormValues).deadlineDays).toBeNull();
  });
});

// Third-party app updates are no longer a patch *category* rule — they are a
// ring-level gate with its own hold, because vendors publish no severity for
// them (winget/Chocolatey/Homebrew).
describe('UpdateRingForm — third-party app auto-approve', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the third-party toggle inside the enabled auto-approve section', () => {
    render(
      <UpdateRingForm
        onSubmit={vi.fn()}
        defaultValues={{
          name: 'Pilot',
          autoApprove: {
            enabled: true,
            severities: ['critical'],
            deferralDays: 0,
            thirdPartyApps: false,
            thirdPartyDeferralDays: 0,
          },
        }}
      />
    );

    expect(screen.getByTestId('ring-third-party-section')).toBeInTheDocument();
    expect(screen.getByTestId('ring-third-party-enabled')).not.toBeChecked();
    // The hold + policy note only appear once the gate is on.
    expect(screen.queryByTestId('ring-third-party-deferral')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ring-third-party-policy-note')).not.toBeInTheDocument();
  });

  it('hides the third-party subsection while the default rule is manual', () => {
    render(<UpdateRingForm onSubmit={vi.fn()} />);

    expect(screen.queryByTestId('ring-third-party-section')).not.toBeInTheDocument();
  });

  it('shows the policy-consent note when third-party is on', () => {
    render(<UpdateRingForm onSubmit={vi.fn()} />);

    fireEvent.click(screen.getByTestId('ring-auto-approve-enabled'));
    fireEvent.click(screen.getByTestId('ring-third-party-enabled'));

    expect(screen.getByTestId('ring-third-party-policy-note')).toBeInTheDocument();
    expect(screen.getByTestId('ring-third-party-deferral')).toBeInTheDocument();
  });

  it('submits a third-party-only ring without a severity validation error', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);

    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Apps' } });
    fireEvent.click(screen.getByTestId('ring-auto-approve-enabled'));
    fireEvent.click(screen.getByTestId('ring-third-party-enabled'));
    fireEvent.change(screen.getByTestId('ring-third-party-deferral'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const values = onSubmit.mock.calls[0][0] as UpdateRingFormValues;
    expect(values.autoApprove.thirdPartyApps).toBe(true);
    expect(values.autoApprove.severities).toEqual([]);
    expect(values.autoApprove.thirdPartyDeferralDays).toBe(3);
  });

  it('still blocks enabled + no severities + third-party off', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);

    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Pilot' } });
    fireEvent.click(screen.getByTestId('ring-auto-approve-enabled'));
    expect(screen.getByTestId('ring-third-party-enabled')).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));

    await screen.findByText(
      'Select at least one severity or enable third-party app auto-approval.'
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('no longer offers third_party_app as a category override option', () => {
    render(<UpdateRingForm onSubmit={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /add override/i }));

    const select = screen.getByRole('combobox', { name: 'Category' }) as HTMLSelectElement;
    const values = Array.from(select.options).map((o) => o.value);
    expect(values).not.toContain('third_party_app');
    expect(values).toContain('security');
  });

  // The API sends `thirdPartyDeferralDays: null` for "inherit the ring hold";
  // the form always shows (and submits) a concrete number.
  it('resolves a null third-party hold to the inherited ring hold', () => {
    render(
      <UpdateRingForm
        onSubmit={vi.fn()}
        defaultValues={{
          name: 'Broad',
          autoApprove: {
            enabled: true,
            severities: ['critical'],
            deferralDays: 6,
            thirdPartyApps: true,
            thirdPartyDeferralDays: null,
          },
        }}
      />
    );

    expect(screen.getByTestId('ring-third-party-enabled')).toBeChecked();
    expect(screen.getByTestId('ring-third-party-deferral')).toHaveValue(6);
  });

  // Rings saved before the gate existed have no third-party fields at all.
  it('defaults a legacy ring without third-party fields to off', () => {
    render(
      <UpdateRingForm
        onSubmit={vi.fn()}
        defaultValues={{
          name: 'Legacy',
          autoApprove: { enabled: true, severities: ['critical'], deferralDays: 2 },
        }}
      />
    );

    expect(screen.getByTestId('ring-third-party-enabled')).not.toBeChecked();
  });
});

// #3758: unrated patches (no severity, or the 'unknown' sentinel) never
// auto-approve on severity alone. This opt-in lets an admin explicitly
// include them too.
describe('UpdateRingForm — unrated-patch opt-in (#3758)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the unrated-patches warning note and an opt-in toggle once auto-approve is enabled', () => {
    render(<UpdateRingForm onSubmit={vi.fn()} />);

    fireEvent.click(screen.getByTestId('ring-auto-approve-enabled'));

    expect(screen.getByTestId('ring-unrated-severity-note')).toHaveTextContent(/unrated patches/i);
    expect(screen.getByTestId('ring-auto-approve-unrated-toggle')).toBeInTheDocument();
    expect(screen.getByTestId('ring-auto-approve-unrated-toggle')).not.toBeChecked();
  });

  it('submits autoApproveUnrated: true when the opt-in toggle is checked', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);

    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Pilot' } });
    fireEvent.click(screen.getByTestId('ring-auto-approve-enabled'));
    fireEvent.click(screen.getByTestId('ring-auto-approve-severity-critical'));
    fireEvent.click(screen.getByTestId('ring-auto-approve-unrated-toggle'));
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const values = onSubmit.mock.calls[0][0] as UpdateRingFormValues;
    expect(values.autoApprove.autoApproveUnrated).toBe(true);
  });

  it('hydrates the opt-in toggle from edit defaults', () => {
    render(
      <UpdateRingForm
        onSubmit={vi.fn()}
        defaultValues={{
          name: 'Broad',
          autoApprove: { enabled: true, severities: ['critical'], deferralDays: 3, autoApproveUnrated: true },
        }}
      />
    );

    expect(screen.getByTestId('ring-auto-approve-unrated-toggle')).toBeChecked();
  });

  it('offers the same opt-in toggle on a category override and submits it', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);

    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Pilot' } });
    fireEvent.click(screen.getByTestId('ring-auto-approve-enabled'));
    fireEvent.click(screen.getByTestId('ring-auto-approve-severity-critical'));
    fireEvent.click(screen.getByRole('button', { name: /add override/i }));
    fireEvent.click(screen.getByTestId('ring-category-0-auto-approve-unrated-toggle'));
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const values = onSubmit.mock.calls[0][0] as UpdateRingFormValues;
    expect(values.categoryRules?.[0]).toMatchObject({ autoApproveUnrated: true });
  });

  // A legacy category override row saved before this opt-in existed has no
  // autoApproveUnrated key at all — must hydrate to an unchecked toggle, not a
  // crash or an uncontrolled-input warning.
  it('hydrates a legacy category override (no autoApproveUnrated key) to an unchecked toggle', () => {
    render(
      <UpdateRingForm
        onSubmit={vi.fn()}
        defaultValues={{
          name: 'Legacy',
          autoApprove: { enabled: true, severities: ['critical'], deferralDays: 0 },
          categoryRules: [{ category: 'security', autoApprove: true, autoApproveSeverities: ['critical'] }],
        }}
      />
    );

    expect(screen.getByTestId('ring-category-0-auto-approve-unrated-toggle')).not.toBeChecked();
  });

  // addOverride pre-fills a new override from the default rule's CURRENT
  // values (mirrors the existing autoApproveSeverities pre-fill) — cover the
  // pre-fill-true branch, not just the click-to-true branch above.
  it('pre-fills a new override from a default rule that already has the opt-in on', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);

    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Pilot' } });
    fireEvent.click(screen.getByTestId('ring-auto-approve-enabled'));
    fireEvent.click(screen.getByTestId('ring-auto-approve-severity-critical'));
    fireEvent.click(screen.getByTestId('ring-auto-approve-unrated-toggle'));
    fireEvent.click(screen.getByRole('button', { name: /add override/i }));

    expect(screen.getByTestId('ring-category-0-auto-approve-unrated-toggle')).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const values = onSubmit.mock.calls[0][0] as UpdateRingFormValues;
    expect(values.categoryRules?.[0]).toMatchObject({ autoApproveUnrated: true });
  });

  // The evaluator treats autoApproveUnrated as strictly additive: an empty
  // severity set (and third-party off) approves nothing even with the opt-in
  // on (apps/api/.../patchApprovalEvaluator.ts — "OS path" severities.length
  // === 0 short-circuit runs before the unrated check). The form must keep
  // blocking submit in that state so a save can't silently configure a
  // no-op ring — this is not a bug, but it needs a regression test so nobody
  // "fixes" the validation to exempt autoApproveUnrated later.
  it('still blocks submit when autoApproveUnrated is on but no severities are selected', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);

    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Pilot' } });
    fireEvent.click(screen.getByTestId('ring-auto-approve-enabled'));
    fireEvent.click(screen.getByTestId('ring-auto-approve-unrated-toggle'));
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));

    await screen.findByText(
      'Select at least one severity or enable third-party app auto-approval.'
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

// #8187: application rules (block / pin) moved from the config policy to the ring.
describe('UpdateRingForm — application rules (#8187)', () => {
  it('submits appRules: [] for a ring with no rules', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);
    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Pilot' } });
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect((onSubmit.mock.calls[0][0] as UpdateRingFormValues).appRules).toEqual([]);
  });

  it('includes an added block rule in the submit payload', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);
    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Pilot' } });
    expect(screen.getByTestId('ring-app-rules-section')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('app-rules-add'));
    fireEvent.change(screen.getByTestId('app-rules-manual-id'), { target: { value: 'Mozilla.Firefox' } });
    fireEvent.click(screen.getByTestId('app-rules-manual-add'));
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect((onSubmit.mock.calls[0][0] as UpdateRingFormValues).appRules).toEqual([
      expect.objectContaining({ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }),
    ]);
  });

  it('loads the stored rules of an edited ring and round-trips them', async () => {
    const onSubmit = vi.fn();
    const appRules = [
      { source: 'third_party', packageId: 'Mozilla.Firefox', displayName: 'Firefox', action: 'block' as const },
      { source: 'third_party', packageId: 'VideoLAN.VLC', displayName: 'VLC', action: 'pin' as const, pinnedVersion: '3.0.20' },
    ];
    render(<UpdateRingForm onSubmit={onSubmit} defaultValues={{ name: 'Pilot', appRules }} />);
    expect(screen.getByText('Firefox')).toBeInTheDocument();
    expect(screen.getByDisplayValue('3.0.20')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('app-rule-remove-third_party|mozilla.firefox'));
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect((onSubmit.mock.calls[0][0] as UpdateRingFormValues).appRules).toEqual([appRules[1]]);
  });

  it('blocks submit while a pinned rule has no version', async () => {
    const onSubmit = vi.fn();
    render(
      <UpdateRingForm
        onSubmit={onSubmit}
        defaultValues={{ name: 'Pilot', appRules: [{ source: 'third_party', packageId: 'A.B', action: 'pin', pinnedVersion: '' }] }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));
    await waitFor(() => expect(screen.getAllByText('Pinned applications need a version.').length).toBeGreaterThan(0));
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

// Windows feature releases (25H2 and friends) follow a per-ring policy:
// block (default), allow the newest, or pin to one release.
describe('UpdateRingForm — Windows feature updates', () => {
  const fillName = () =>
    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Pilot' } });

  it('defaults to block and submits { mode: "block" }', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);
    expect((screen.getByTestId('ring-feature-updates-mode') as HTMLSelectElement).value).toBe('block');
    expect(screen.queryByTestId('ring-feature-updates-version')).not.toBeInTheDocument();
    fillName();
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect((onSubmit.mock.calls[0][0] as UpdateRingFormValues).featureUpdates).toEqual({ mode: 'block' });
  });

  it('pin shows product + release and submits the API shape with the release upper-cased', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);
    fillName();
    fireEvent.change(screen.getByTestId('ring-feature-updates-mode'), { target: { value: 'pin' } });
    fireEvent.change(screen.getByTestId('ring-feature-updates-product'), { target: { value: 'windows-11' } });
    fireEvent.change(screen.getByTestId('ring-feature-updates-version'), { target: { value: '25h2' } });
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect((onSubmit.mock.calls[0][0] as UpdateRingFormValues).featureUpdates)
      .toEqual({ mode: 'pin', product: 'windows-11', targetVersion: '25H2' });
  });

  it('pin without a release blocks submit with a message', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);
    fillName();
    fireEvent.change(screen.getByTestId('ring-feature-updates-mode'), { target: { value: 'pin' } });
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));
    await waitFor(() => expect(screen.getByText('Enter a release like 25H2.')).toBeInTheDocument());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('allow submits { mode: "allow" } with no pin fields', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);
    fillName();
    fireEvent.change(screen.getByTestId('ring-feature-updates-mode'), { target: { value: 'allow' } });
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect((onSubmit.mock.calls[0][0] as UpdateRingFormValues).featureUpdates).toEqual({ mode: 'allow' });
  });

  it('editing a pinned ring pre-fills the pin and round-trips it', async () => {
    const onSubmit = vi.fn();
    render(
      <UpdateRingForm
        onSubmit={onSubmit}
        defaultValues={{ name: 'Pilot', featureUpdates: { mode: 'pin', product: 'windows-10', targetVersion: '22H2' } }}
      />
    );
    expect((screen.getByTestId('ring-feature-updates-mode') as HTMLSelectElement).value).toBe('pin');
    expect((screen.getByTestId('ring-feature-updates-product') as HTMLSelectElement).value).toBe('windows-10');
    expect((screen.getByTestId('ring-feature-updates-version') as HTMLInputElement).value).toBe('22H2');
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect((onSubmit.mock.calls[0][0] as UpdateRingFormValues).featureUpdates)
      .toEqual({ mode: 'pin', product: 'windows-10', targetVersion: '22H2' });
  });

  // #13529: the feature-update policy and a Feature Updates override apply to
  // Windows; the form says macOS major upgrades always need manual approval.
  const WINDOWS_ONLY = 'These apply to Windows. macOS major upgrades always need manual approval.';

  it('the feature-update section says it applies to Windows only', () => {
    render(<UpdateRingForm onSubmit={vi.fn()} />);
    expect(screen.getByTestId('ring-feature-updates-windows-only')).toHaveTextContent(WINDOWS_ONLY);
  });

  it('a Feature Updates override row carries the same note; other categories do not', () => {
    render(
      <UpdateRingForm
        onSubmit={vi.fn()}
        defaultValues={{
          name: 'Pilot',
          categoryRules: [
            { category: 'security', autoApprove: true, autoApproveSeverities: ['critical'] },
            { category: 'feature', autoApprove: true, autoApproveSeverities: ['critical'] },
          ],
        }}
      />
    );
    expect(screen.queryByTestId('ring-category-0-windows-only')).not.toBeInTheDocument();
    expect(screen.getByTestId('ring-category-1-windows-only')).toHaveTextContent(WINDOWS_ONLY);
  });
});

// #9565: a new ring defaulted to rollout order 0 no matter which rings already
// existed. It now defaults to one past the highest existing order; editing a
// ring keeps its own stored order.
describe('UpdateRingForm — default rollout order (#9565)', () => {
  const orderInput = () => screen.getByLabelText(/rollout order/i) as HTMLInputElement;

  it('defaults a new ring to max(existing order) + 1', () => {
    render(<UpdateRingForm onSubmit={vi.fn()} existingRingOrders={[0, 3, 1]} />);
    expect(orderInput().value).toBe('4');
  });

  it('defaults to 0 when there are no existing rings', () => {
    render(<UpdateRingForm onSubmit={vi.fn()} existingRingOrders={[]} />);
    expect(orderInput().value).toBe('0');
  });

  it('never defaults past the schema maximum of 100', () => {
    render(<UpdateRingForm onSubmit={vi.fn()} existingRingOrders={[100]} />);
    expect(orderInput().value).toBe('100');
  });

  it('keeps an edited ring at its stored order', () => {
    render(
      <UpdateRingForm
        onSubmit={vi.fn()}
        existingRingOrders={[0, 3, 1]}
        defaultValues={{ name: 'Pilot', ringOrder: 1 }}
      />,
    );
    expect(orderInput().value).toBe('1');
  });
});

// #12305: the hosting dialog needs to know when the form holds unsaved input,
// so a stray click or Escape does not throw it away.
describe('UpdateRingForm onDirtyChange (#12305)', () => {
  it('reports clean on mount, dirty after an edit, and clean again when the edit is undone', async () => {
    const onDirtyChange = vi.fn();
    render(<UpdateRingForm onSubmit={vi.fn()} onDirtyChange={onDirtyChange} />);
    const name = screen.getByPlaceholderText('e.g. Pilot, Broad');

    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));

    fireEvent.change(name, { target: { value: 'Pilot' } });
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));

    fireEvent.change(name, { target: { value: '' } });
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
  });
});

// #14134 (spec §8.5): the two outcome switches live in the Install enforcement zone.
describe('UpdateRingForm: outcome switches (#14134)', () => {
  const holdSwitch = () => screen.getByTestId('ring-hold-failing-versions');
  const restoreSwitch = () => screen.getByTestId('ring-restore-previous-on-missing');

  it('defaults both on for a new ring and submits both', async () => {
    const onSubmit = vi.fn();
    render(<UpdateRingForm onSubmit={onSubmit} />);
    expect(holdSwitch()).toHaveAttribute('aria-checked', 'true');
    expect(restoreSwitch()).toHaveAttribute('aria-checked', 'true');

    fireEvent.change(screen.getByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Pilot' } });
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const values = onSubmit.mock.calls[0][0] as UpdateRingFormValues;
    expect(values.holdFailingVersions).toBe(true);
    expect(values.restorePreviousOnMissing).toBe(true);
  });

  it('loads an existing ring\'s values and submits a flipped switch', async () => {
    const onSubmit = vi.fn();
    render(
      <UpdateRingForm
        onSubmit={onSubmit}
        defaultValues={{ name: 'Broad', holdFailingVersions: false, restorePreviousOnMissing: true }}
      />,
    );
    expect(holdSwitch()).toHaveAttribute('aria-checked', 'false');
    expect(restoreSwitch()).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(restoreSwitch());
    expect(restoreSwitch()).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByRole('button', { name: /save ring/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const values = onSubmit.mock.calls[0][0] as UpdateRingFormValues;
    expect(values.holdFailingVersions).toBe(false);
    expect(values.restorePreviousOnMissing).toBe(false);
  });

  it('treats a ring that omits the fields as on', () => {
    render(<UpdateRingForm onSubmit={vi.fn()} defaultValues={{ name: 'Old' }} />);
    expect(holdSwitch()).toHaveAttribute('aria-checked', 'true');
    expect(restoreSwitch()).toHaveAttribute('aria-checked', 'true');
  });

  it('marks the form dirty when a switch flips', () => {
    const onDirtyChange = vi.fn();
    render(<UpdateRingForm onSubmit={vi.fn()} onDirtyChange={onDirtyChange} />);
    fireEvent.click(holdSwitch());
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  });
});

describe('UpdateRingForm indefinitely held warning (#13079)', () => {
  const warning = () => screen.queryByTestId('ring-held-indefinitely-warning');
  const saved = {
    name: 'Broad',
    autoApprove: { enabled: true, severities: ['critical' as const], deferralDays: 7, thirdPartyApps: false, thirdPartyDeferralDays: 0, autoApproveUnrated: false },
  };
  const pastDebounce = () => new Promise((resolve) => setTimeout(resolve, 700));

  it('shows how many pending patches the hold would never release', async () => {
    const previewHeld = vi.fn().mockResolvedValue({ patchCount: 12, deviceCount: 4 });
    render(<UpdateRingForm defaultValues={saved} previewHeld={previewHeld} />);

    await waitFor(() => expect(warning()).toBeInTheDocument());
    expect(warning()).toHaveTextContent('Pending patches with no release date: 12 (devices waiting: 4)');
    expect(previewHeld).toHaveBeenCalledTimes(1);
  });

  it('asks again with the unsaved hold, and drops the warning when the hold goes to 0', async () => {
    const previewHeld = vi.fn().mockResolvedValue({ patchCount: 2, deviceCount: 1 });
    render(<UpdateRingForm defaultValues={saved} previewHeld={previewHeld} />);
    await waitFor(() => expect(warning()).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('ring-auto-approve-deferral'), { target: { value: '30' } });
    await waitFor(() => expect(previewHeld).toHaveBeenCalledTimes(2));
    expect(previewHeld.mock.calls[1][0]).toMatchObject({ deferralDays: 30, autoApprove: { deferralDays: 30 } });
    await waitFor(() => expect(warning()).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('ring-auto-approve-deferral'), { target: { value: '0' } });
    await waitFor(() => expect(warning()).not.toBeInTheDocument());
    await pastDebounce();
    expect(previewHeld).toHaveBeenCalledTimes(2);
  });

  it('asks for a category override that holds, though the default rule does not', async () => {
    const previewHeld = vi.fn().mockResolvedValue({ patchCount: 1, deviceCount: 1 });
    render(
      <UpdateRingForm
        defaultValues={{
          ...saved,
          autoApprove: { ...saved.autoApprove, deferralDays: 0 },
          categoryRules: [{ category: 'security', autoApprove: true, autoApproveSeverities: ['critical'], deferralDaysOverride: 5 }],
        }}
        previewHeld={previewHeld}
      />,
    );
    await waitFor(() => expect(warning()).toBeInTheDocument());
  });

  it('does not ask when the ring approves manually, whatever hold it had stored', async () => {
    const previewHeld = vi.fn().mockResolvedValue({ patchCount: 9, deviceCount: 9 });
    render(<UpdateRingForm defaultValues={{ ...saved, autoApprove: { ...saved.autoApprove, enabled: false } }} previewHeld={previewHeld} />);
    await pastDebounce();
    expect(previewHeld).not.toHaveBeenCalled();
  });

  it('ignores an answer for settings that have changed since', async () => {
    let answerFirst: (held: { patchCount: number; deviceCount: number }) => void = () => {};
    const previewHeld = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve; }))
      .mockResolvedValue({ patchCount: 0, deviceCount: 0 });
    render(<UpdateRingForm defaultValues={saved} previewHeld={previewHeld} />);
    await waitFor(() => expect(previewHeld).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('ring-auto-approve-severity-low'));
    await waitFor(() => expect(previewHeld).toHaveBeenCalledTimes(2));
    answerFirst({ patchCount: 50, deviceCount: 50 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(warning()).not.toBeInTheDocument();
  });

  it('shows no warning and no notice when nothing is held', async () => {
    const previewHeld = vi.fn().mockResolvedValue({ patchCount: 0, deviceCount: 0 });
    render(<UpdateRingForm defaultValues={saved} previewHeld={previewHeld} />);
    await waitFor(() => expect(previewHeld).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(warning()).not.toBeInTheDocument();
    expect(screen.queryByTestId('ring-held-preview-failed')).toBeNull();
  });

  it('says that the count failed, and Retry asks again', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const previewHeld = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ patchCount: 3, deviceCount: 1 });
    render(<UpdateRingForm defaultValues={saved} previewHeld={previewHeld} />);
    expect(await screen.findByTestId('ring-held-preview-failed', undefined, { timeout: 2000 })).toBeInTheDocument();
    expect(warning()).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ring-held-preview-retry'));
    await waitFor(() => expect(warning()).toBeInTheDocument());
    expect(screen.queryByTestId('ring-held-preview-failed')).toBeNull();
    errSpy.mockRestore();
  });

  it('a refused count says that access is missing, without Retry', async () => {
    const previewHeld = vi.fn().mockRejectedValue({ kind: 'forbidden', retryable: false });
    render(<UpdateRingForm defaultValues={saved} previewHeld={previewHeld} />);
    expect(await screen.findByTestId('ring-held-preview-denied', undefined, { timeout: 2000 })).toHaveTextContent(/permission/i);
    expect(screen.queryByTestId('ring-held-preview-retry')).toBeNull();
  });

  it('other settings take the notice away', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const previewHeld = vi.fn().mockRejectedValue(new Error('offline'));
    render(<UpdateRingForm defaultValues={saved} previewHeld={previewHeld} />);
    await screen.findByTestId('ring-held-preview-failed', undefined, { timeout: 2000 });
    fireEvent.change(screen.getByTestId('ring-auto-approve-deferral'), { target: { value: '0' } });
    await waitFor(() => expect(screen.queryByTestId('ring-held-preview-failed')).toBeNull());
    errSpy.mockRestore();
  });
});

describe('UpdateRingForm — says what a field really does', () => {
  it.each([
    ['Rollout order', /only sets the place of the ring in the list/i],
    ['Deadline (days)', /counts as overdue.*Nothing is installed/i],
    ['Reboot grace (hours)', /not used yet/i],
  ])('%s', (label, text) => {
    render(<UpdateRingForm onSubmit={vi.fn()} />);
    expect(screen.getByLabelText(label)).toHaveAccessibleDescription(text);
  });
});
