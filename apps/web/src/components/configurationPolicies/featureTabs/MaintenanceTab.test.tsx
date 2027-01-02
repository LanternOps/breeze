import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { maintenanceInlineSettingsSchema } from '@breeze/shared';
import MaintenanceTab from './MaintenanceTab';

const saveMock = vi.fn();
const removeMock = vi.fn();
const clearErrorMock = vi.fn();

vi.mock('./useFeatureLink', () => ({
  useFeatureLink: () => ({
    save: saveMock,
    remove: removeMock,
    saving: false,
    error: undefined,
    clearError: clearErrorMock,
  }),
}));

describe('MaintenanceTab — suppression toggles (#7212)', () => {
  const renderTab = () => render(
    <MaintenanceTab policyId="policy-1" existingLink={undefined} linkedPolicyId={null} onLinkChanged={vi.fn()} />,
  );

  it('no switch is squeezed beside a long text', () => {
    renderTab();
    for (const control of screen.getAllByRole('switch')) expect(control).toHaveClass('shrink-0');
  });

  it('describes Suppress alerts as preventing alert creation, not muting notifications', () => {
    renderTab();
    expect(screen.queryByText(/mute alert notifications/i)).toBeNull();
    expect(screen.getByText(/no new alerts are created during the window/i)).toBeTruthy();
  });

  it('exposes each suppression toggle as a labelled switch with on/off state', () => {
    renderTab();
    const alerts = screen.getByRole('switch', { name: /suppress alerts/i });
    expect(alerts.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('switch', { name: /suppress patching/i }).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(alerts);
    expect(alerts.getAttribute('aria-checked')).toBe('false');
  });
});

describe('MaintenanceTab — rebootIfPending', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saveMock.mockResolvedValue({
      id: 'link-1',
      featureType: 'maintenance',
      featurePolicyId: null,
      inlineSettings: {},
    });
  });

  it('renders the reboot-if-pending toggle', () => {
    render(
      <MaintenanceTab policyId="policy-1" existingLink={undefined} linkedPolicyId={null} onLinkChanged={vi.fn()} />,
    );
    expect(screen.getByText(/Reboot if a reboot is pending/i)).toBeTruthy();
  });

  it('defaults rebootIfPending to false in the save payload', async () => {
    render(
      <MaintenanceTab policyId="policy-1" existingLink={undefined} linkedPolicyId={null} onLinkChanged={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [, payload] = saveMock.mock.calls[0] as [string | null, { inlineSettings: Record<string, unknown> }];
    expect(payload.inlineSettings.rebootIfPending).toBe(false);
  });

  it('enables rebootIfPending when the toggle is clicked', async () => {
    render(
      <MaintenanceTab policyId="policy-1" existingLink={undefined} linkedPolicyId={null} onLinkChanged={vi.fn()} />,
    );
    fireEvent.click(screen.getByTestId('maintenance-reboot-if-pending-toggle'));
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [, payload] = saveMock.mock.calls[0] as [string | null, { inlineSettings: Record<string, unknown> }];
    expect(payload.inlineSettings.rebootIfPending).toBe(true);
  });

  it('reflects an existing rebootIfPending value and keeps it on save', async () => {
    render(
      <MaintenanceTab
        policyId="policy-1"
        existingLink={{ id: 'link-1', featureType: 'maintenance', featurePolicyId: null, inlineSettings: { rebootIfPending: true } } as never}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [, payload] = saveMock.mock.calls[0] as [string | null, { inlineSettings: Record<string, unknown> }];
    expect(payload.inlineSettings.rebootIfPending).toBe(true);
  });
});

// Issue #4224: the start-time control was gated on `recurrence === 'once'`, so
// daily/weekly/monthly policies saved `windowStart` empty and the API silently
// anchored them to local midnight. These tests pin the OUTCOME — a start time
// the admin can type reaches the save payload — rather than the markup, and
// each asserts against `saveMock`'s payload (component state) rather than an
// input's `.value`, so a control that renders but never wires up would fail.
describe('MaintenanceTab — recurring start time', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saveMock.mockResolvedValue({
      id: 'link-1',
      featureType: 'maintenance',
      featurePolicyId: null,
      inlineSettings: {},
    });
  });

  const renderTab = (inlineSettings?: Record<string, unknown>) =>
    render(
      <MaintenanceTab
        policyId="policy-1"
        existingLink={
          inlineSettings
            ? ({ id: 'link-1', featureType: 'maintenance', featurePolicyId: null, inlineSettings } as never)
            : undefined
        }
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );

  const savedSettings = () => {
    const [, payload] = saveMock.mock.calls[0] as [string | null, { inlineSettings: Record<string, unknown> }];
    return payload.inlineSettings;
  };

  it('renders a start-time control for the default (weekly) recurrence', () => {
    renderTab();
    expect(screen.getByTestId('maintenance-start-time')).toBeTruthy();
  });

  it('saves an explicit midnight anchor rather than an empty windowStart', async () => {
    renderTab();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(savedSettings().windowStart).toBe('00:00');
  });

  it('sends the entered start time in the save payload', async () => {
    renderTab();
    fireEvent.change(screen.getByTestId('maintenance-start-time'), { target: { value: '01:50' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(savedSettings().windowStart).toBe('01:50');
  });

  it('hydrates a stored start time into the control and keeps it on save', async () => {
    renderTab({ recurrence: 'daily', windowStart: '03:15' });
    // The payload half of this round-trip passed even before #4224 (the tab
    // echoes unknown inlineSettings straight back), so assert the control
    // actually displays the stored value too.
    expect((screen.getByTestId('maintenance-start-time') as HTMLInputElement).value).toBe('03:15');
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(savedSettings().windowStart).toBe('03:15');
  });

  it('normalises a legacy null start time to midnight for a recurring policy', async () => {
    renderTab({ recurrence: 'daily', windowStart: null });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(savedSettings().windowStart).toBe('00:00');
  });

  it('keeps a stored start time that carries seconds', async () => {
    // The API's parser accepts "HH:MM:SS"; if the form did not, simply opening
    // the tab and saving would silently downgrade such a policy to midnight.
    renderTab({ recurrence: 'daily', windowStart: '02:45:00' });
    expect((screen.getByTestId('maintenance-start-time') as HTMLInputElement).value).toBe('02:45');
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(savedSettings().windowStart).toBe('02:45');
  });

  it('does not read a UTC instant as a local time of day when switching cadence', async () => {
    // Policies migrated by migrateToConfigPolicies store `once` windows as
    // toISOString(). Those digits are UTC, not wall-clock time in the policy's
    // timezone, so carrying them across would silently shift the window by the
    // zone's offset. Fall back to the visible midnight default instead.
    renderTab({ recurrence: 'once', windowStart: '2026-03-15T02:45:00.000Z' });
    fireEvent.change(screen.getByTestId('maintenance-recurrence'), { target: { value: 'daily' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(savedSettings().windowStart).toBe('00:00');
  });

  it('falls back to midnight when the start time is left half-entered', async () => {
    // `<input type="time">` reports "" until both segments are filled. The
    // control keeps that as typed so it does not fight the user mid-edit, so
    // the save path is what has to guarantee a usable anchor.
    renderTab({ recurrence: 'daily', windowStart: '03:15' });
    fireEvent.change(screen.getByTestId('maintenance-start-time'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(savedSettings().windowStart).toBe('00:00');
  });

  it('offers the date+time control for `once` and the time-only control otherwise', () => {
    renderTab();
    expect(screen.queryByTestId('maintenance-start-datetime')).toBeNull();

    fireEvent.change(screen.getByTestId('maintenance-recurrence'), { target: { value: 'once' } });
    expect(screen.getByTestId('maintenance-start-datetime')).toBeTruthy();
    expect(screen.queryByTestId('maintenance-start-time')).toBeNull();

    fireEvent.change(screen.getByTestId('maintenance-recurrence'), { target: { value: 'daily' } });
    expect(screen.getByTestId('maintenance-start-time')).toBeTruthy();
    expect(screen.queryByTestId('maintenance-start-datetime')).toBeNull();
  });

  it('carries the time of day over when switching from `once` to a recurring cadence', async () => {
    renderTab({ recurrence: 'once', windowStart: '2026-03-15T02:45' });
    fireEvent.change(screen.getByTestId('maintenance-recurrence'), { target: { value: 'daily' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(savedSettings().windowStart).toBe('02:45');
    expect(savedSettings().recurrence).toBe('daily');
  });

  it('clears the time-only value when switching to `once` so a stale HH:MM is not saved as a datetime', async () => {
    renderTab({ recurrence: 'daily', windowStart: '02:45' });
    fireEvent.change(screen.getByTestId('maintenance-recurrence'), { target: { value: 'once' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(savedSettings().windowStart).toBe('');
  });
});

// Issue #3361: this tab shipped its own 16-entry hardcoded timezone list, the
// same defect #2856 fixed for sites/orgs/partners. Asia/Dubai was not in it, so
// a maintenance window could not be scheduled in that zone at all. These tests
// pin the fix to the OUTCOME (an out-of-old-list zone reaches the save payload)
// rather than to TimezoneSelect's internals, so they keep their meaning if the
// picker is restyled.
describe('MaintenanceTab — timezone picker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saveMock.mockResolvedValue({
      id: 'link-1',
      featureType: 'maintenance',
      featurePolicyId: null,
      inlineSettings: {},
    });
  });

  const renderTab = () =>
    render(
      <MaintenanceTab policyId="policy-1" existingLink={undefined} linkedPolicyId={null} onLinkChanged={vi.fn()} />,
    );

  it('offers zones that were absent from the old hardcoded list', () => {
    renderTab();
    fireEvent.click(screen.getByTestId('maintenance-timezone-trigger'));
    fireEvent.change(screen.getByTestId('maintenance-timezone-search'), {
      target: { value: 'dubai' },
    });
    expect(screen.getByTestId('maintenance-timezone-option-Asia/Dubai')).toBeTruthy();
  });

  it('saves a zone picked from the full IANA list', async () => {
    renderTab();
    fireEvent.click(screen.getByTestId('maintenance-timezone-trigger'));
    fireEvent.change(screen.getByTestId('maintenance-timezone-search'), {
      target: { value: 'sao paulo' },
    });
    fireEvent.click(screen.getByTestId('maintenance-timezone-option-America/Sao_Paulo'));

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [, payload] = saveMock.mock.calls[0] as [string | null, { inlineSettings: Record<string, unknown> }];
    expect(payload.inlineSettings.timezone).toBe('America/Sao_Paulo');
  });

  it('preserves a stored zone the old list did not contain', () => {
    render(
      <MaintenanceTab
        policyId="policy-1"
        existingLink={{ id: 'link-1', featureType: 'maintenance', featurePolicyId: null, inlineSettings: { timezone: 'Africa/Nairobi' } } as never}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    expect(screen.getByTestId('maintenance-timezone-trigger').textContent).toContain('Africa/Nairobi');
  });

  // #5080: `featurePolicyId` means a standalone entity id — Maintenance
  // windows are inline settings, so it must never carry the parent CONFIG
  // policy's own id.
  it('sends featurePolicyId: null even when a parent config policy is linked', async () => {
    render(
      <MaintenanceTab policyId="policy-1" existingLink={undefined} linkedPolicyId="parent-1" onLinkChanged={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());

    const [, payload] = saveMock.mock.calls[0] as [string | null, { featurePolicyId: string | null }];
    expect(payload.featurePolicyId).toBeNull();
  });
});

// #9574: weekly / monthly windows choose their day. Before this, the scheduler
// pinned them to Sunday / the 1st and the form could only state that (#9565).
describe('MaintenanceTab — day picker (#9574)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saveMock.mockResolvedValue({ id: 'link-1', featureType: 'maintenance', featurePolicyId: null, inlineSettings: {} });
  });

  const renderTab = (inlineSettings?: Record<string, unknown>) => render(
    <MaintenanceTab
      policyId="policy-1"
      existingLink={inlineSettings
        ? ({ id: 'link-1', featureType: 'maintenance', featurePolicyId: null, inlineSettings } as never)
        : undefined}
      linkedPolicyId={null}
      onLinkChanged={vi.fn()}
    />,
  );

  const savedSettings = async () => {
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [, payload] = saveMock.mock.calls[0] as [string | null, { inlineSettings: Record<string, unknown> }];
    return payload.inlineSettings;
  };

  it('offers a weekday picker for a weekly window, defaulting to Sunday', () => {
    renderTab();
    const picker = screen.getByTestId('maintenance-day-of-week') as HTMLSelectElement;
    expect(picker.value).toBe('sun');
    expect(screen.getByRole('option', { name: 'Sunday' })).toBeTruthy();
    expect(Array.from(picker.options).map((o) => o.value)).toEqual(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
    expect(screen.queryByTestId('maintenance-day-of-month')).toBeNull();
  });

  it('saves the chosen weekday', async () => {
    renderTab();
    fireEvent.change(screen.getByTestId('maintenance-day-of-week'), { target: { value: 'wed' } });
    expect((await savedSettings()).dayOfWeek).toBe('wed');
  });

  it('offers days 1–31 for a monthly window, says what a short month does, and saves the choice', async () => {
    renderTab();
    fireEvent.change(screen.getByTestId('maintenance-recurrence'), { target: { value: 'monthly' } });
    expect(screen.queryByTestId('maintenance-day-of-week')).toBeNull();
    const picker = screen.getByTestId('maintenance-day-of-month') as HTMLSelectElement;
    expect(picker.value).toBe('1');
    expect(picker.options).toHaveLength(31);
    expect(screen.getByTestId('maintenance-day-of-month-hint')).toHaveTextContent(/last day/i);
    fireEvent.change(picker, { target: { value: '31' } });
    const saved = await savedSettings();
    expect(saved.dayOfMonth).toBe(31);
    expect(saved.recurrence).toBe('monthly');
  });

  it('shows no day picker for daily or one-off windows', () => {
    renderTab();
    fireEvent.change(screen.getByTestId('maintenance-recurrence'), { target: { value: 'daily' } });
    expect(screen.queryByTestId('maintenance-day-of-week')).toBeNull();
    expect(screen.queryByTestId('maintenance-day-of-month')).toBeNull();
    fireEvent.change(screen.getByTestId('maintenance-recurrence'), { target: { value: 'once' } });
    expect(screen.queryByTestId('maintenance-day-of-week')).toBeNull();
    expect(screen.queryByTestId('maintenance-day-of-month')).toBeNull();
  });

  it('shows a stored day and keeps it on save', async () => {
    renderTab({ recurrence: 'weekly', dayOfWeek: 'fri', dayOfMonth: 15, windowStart: '02:00', durationHours: 2, timezone: 'UTC' });
    expect((screen.getByTestId('maintenance-day-of-week') as HTMLSelectElement).value).toBe('fri');
    const saved = await savedSettings();
    expect(saved).toMatchObject({ dayOfWeek: 'fri', dayOfMonth: 15 });
  });

  it('shows Sunday / the 1st for a window saved before the day was configurable', async () => {
    renderTab({ recurrence: 'weekly', windowStart: '02:00', durationHours: 2, timezone: 'UTC' });
    expect((screen.getByTestId('maintenance-day-of-week') as HTMLSelectElement).value).toBe('sun');
    expect(await savedSettings()).toMatchObject({ dayOfWeek: 'sun', dayOfMonth: 1 });
  });
});

describe('MaintenanceTab — copy and test ids (#9634)', () => {
  const renderTab = () => render(
    <MaintenanceTab policyId="policy-1" existingLink={undefined} linkedPolicyId={null} onLinkChanged={vi.fn()} />,
  );

  it('reboot-if-pending toggle has a literal data-testid (#9634)', () => {
    renderTab();
    expect(screen.getByTestId('maintenance-reboot-if-pending-toggle')).toBeTruthy();
  });

  it('describes Suppress patching as skipping, not delaying (#9634)', () => {
    renderTab();
    expect(screen.queryByText(/delay patch installations/i)).toBeNull();
    expect(screen.getByText(/skipped and run at the next scheduled occurrence/i)).toBeTruthy();
  });

  it('points the reboot description at the patch policy reboot delay (#9634)', () => {
    renderTab();
    expect(screen.queryByText(/~5 minutes/)).toBeNull();
    expect(screen.getByText(/patch policy reboot delay/i)).toBeTruthy();
  });
});

// Nothing sends these notifications, so the form does not offer them. Saving
// replaces the whole settings object, and the API fills in a default for a
// missing field, so the stored values must go back as they were read.
describe('MaintenanceTab — notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saveMock.mockResolvedValue({ id: 'link-1', featureType: 'maintenance', featurePolicyId: null, inlineSettings: {} });
  });
  const link = (inlineSettings: Record<string, unknown>) =>
    ({ id: 'link-1', featureType: 'maintenance', featurePolicyId: null, inlineSettings }) as never;
  const saved = async () => {
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    return (saveMock.mock.calls[0] as [unknown, { inlineSettings: Record<string, unknown> }])[1].inlineSettings;
  };

  it('offers no notification setting', () => {
    render(<MaintenanceTab policyId="policy-1" existingLink={undefined} linkedPolicyId={null} onLinkChanged={vi.fn()} />);
    expect(screen.queryByText(/notify/i)).toBeNull();
    expect(screen.queryByText(/notifications/i)).toBeNull();
  });

  it('keeps the stored values when something else is changed and saved', async () => {
    render(
      <MaintenanceTab
        policyId="policy-1"
        existingLink={link({ recurrence: 'daily', windowStart: '02:00', notifyBeforeMinutes: 45, notifyOnStart: false, notifyOnEnd: false })}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('switch', { name: /suppress patching/i }));
    expect(await saved()).toMatchObject({
      suppressPatching: true, notifyBeforeMinutes: 45, notifyOnStart: false, notifyOnEnd: false,
    });
  });

  it('sends no notification setting for a new window', async () => {
    render(<MaintenanceTab policyId="policy-1" existingLink={undefined} linkedPolicyId={null} onLinkChanged={vi.fn()} />);
    expect(Object.keys(await saved()).filter((key) => key.startsWith('notify'))).toEqual([]);
  });
});

// The API refuses a "notify before" above a day. The field has no control any
// more, so a larger value stored earlier would make every save of the tab fail.
describe('MaintenanceTab — a stored "notify before" out of range', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saveMock.mockResolvedValue({ id: 'link-1', featureType: 'maintenance', featurePolicyId: null, inlineSettings: {} });
  });

  const link = (notifyBeforeMinutes: number) =>
    ({ id: 'link-1', featureType: 'maintenance', featurePolicyId: null, inlineSettings: { recurrence: 'daily', windowStart: '02:00', notifyBeforeMinutes } }) as never;

  it.each([
    [2880, 1440],
    [1440, 1440],
    [0, 0],
    [-5, 0],
  ])('%i is saved as %i, in a payload the API accepts', async (stored, saved) => {
    render(<MaintenanceTab policyId="policy-1" existingLink={link(stored)} linkedPolicyId={null} onLinkChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const { inlineSettings } = saveMock.mock.calls[0]![1] as { inlineSettings: Record<string, unknown> };
    expect(inlineSettings.notifyBeforeMinutes).toBe(saved);
    expect(maintenanceInlineSettingsSchema.safeParse(inlineSettings).success).toBe(true);
  });

  it('clamps a link that arrives after the first render too', async () => {
    const props = { policyId: 'policy-1', linkedPolicyId: null, onLinkChanged: vi.fn() };
    const { rerender } = render(<MaintenanceTab {...props} existingLink={undefined} />);
    rerender(<MaintenanceTab {...props} existingLink={link(2880)} />);
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saveMock.mock.calls[0]![1].inlineSettings.notifyBeforeMinutes).toBe(1440);
  });
});
