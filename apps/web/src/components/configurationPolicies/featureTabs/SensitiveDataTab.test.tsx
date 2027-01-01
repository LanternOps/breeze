import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import SensitiveDataTab from './SensitiveDataTab';
import { FeatureDirtyReporterContext } from './featureEditing';
import type { FeatureLink, FeatureTabProps } from './types';

// useFeatureLink wraps the save/remove API calls; stub it so we can assert the
// payload the tab submits without hitting the network.
const saveMock = vi.fn(async () => ({ id: 'link-1' }));
const removeMock = vi.fn(async () => true);

vi.mock('./useFeatureLink', () => ({
  useFeatureLink: () => ({
    save: saveMock,
    remove: removeMock,
    saving: false,
    error: null,
    clearError: vi.fn(),
  }),
}));

const onLinkChanged = vi.fn();

const baseProps: FeatureTabProps = {
  policyId: 'policy-1',
  existingLink: undefined,
  linkedPolicyId: null,
  onLinkChanged,
};

function parentLinkWith(overrides: Record<string, unknown>): FeatureLink {
  return {
    id: 'link-parent',
    featureType: 'sensitive_data',
    featurePolicyId: null,
    inlineSettings: { workers: 4, ...overrides },
  };
}

describe('SensitiveDataTab inheritance (#5080)', () => {
  beforeEach(() => {
    saveMock.mockClear();
    removeMock.mockClear();
    onLinkChanged.mockClear();
  });

  it('shows From parent and seeds the form from parentLink when only a parent link exists', () => {
    const { container } = render(
      <SensitiveDataTab {...baseProps} parentLink={parentLinkWith({ workers: 17 })} />,
    );

    expect(screen.getByText('From parent')).toBeTruthy();
    // Distinctive setting from the parent link (workers defaults to 4).
    expect(container.textContent).toContain('17workers');
  });

  it('Change for this policy saves a copy of the inherited settings as the policy\'s own link', () => {
    render(<SensitiveDataTab {...baseProps} parentLink={parentLinkWith({ workers: 17 })} />);

    fireEvent.click(screen.getByTestId('feature-tab-change-for-policy'));
    expect(saveMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    expect(saveMock).toHaveBeenCalled();
    const [existingId, payload] = saveMock.mock.calls[0] as unknown as [
      string | null,
      { featureType: string; featurePolicyId: string | null; inlineSettings: Record<string, unknown> },
    ];
    expect(existingId).toBeNull();
    expect(payload.featureType).toBe('sensitive_data');
    expect(payload.featurePolicyId).toBeNull();
    expect(payload.inlineSettings).toMatchObject({ workers: 17 });
  });

  it('Revert to Parent removes the override', async () => {
    const existingLink: FeatureLink = {
      id: 'link-own',
      featureType: 'sensitive_data',
      featurePolicyId: null,
      inlineSettings: { workers: 8 },
    };
    render(
      <SensitiveDataTab
        {...baseProps}
        existingLink={existingLink}
        parentLink={parentLinkWith({ workers: 17 })}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /reset to parent/i }));
    // #5314: Revert to Parent now asks for confirmation first.
    fireEvent.click(screen.getByTestId('feature-tab-revert-confirm'));

    expect(removeMock).toHaveBeenCalledWith('link-own', { toParent: true });
    // The detail page's own featureLinks state must be told the override is
    // gone (#5080) — otherwise it stays stale after a successful revert.
    await waitFor(() => expect(onLinkChanged).toHaveBeenCalledWith(null, 'sensitive_data'));
  });

  it('sends featurePolicyId: null on a plain (non-inherited) save', () => {
    render(<SensitiveDataTab {...baseProps} linkedPolicyId="parent-1" />);
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));

    expect(saveMock).toHaveBeenCalled();
    const [, payload] = saveMock.mock.calls[0] as unknown as [string | null, { featurePolicyId: string | null }];
    expect(payload.featurePolicyId).toBeNull();
  });
});

describe('SensitiveDataTab — the last detection class', () => {
  it('says why it cannot be cleared', () => {
    render(<SensitiveDataTab {...baseProps} existingLink={{ id: 'l', featureType: 'sensitive_data', featurePolicyId: null, inlineSettings: { detectionClasses: ['pii'] } }} />);
    const pressed = screen.getAllByRole('button', { pressed: true });
    expect(pressed).toHaveLength(1);
    fireEvent.click(pressed[0]!);
    expect(screen.getByTestId('sensitive-data-last-class')).toHaveTextContent('At least one detection class must stay selected.');
    expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(1);
  });
});

// The server starts sensitive data scans from the scan policies of /sensitive-data
// only; nothing reads the schedule of a configuration policy.
describe('SensitiveDataTab — schedule', () => {
  const stored = (inlineSettings: Record<string, unknown>): FeatureLink =>
    ({ id: 'link-own', featureType: 'sensitive_data', featurePolicyId: null, inlineSettings });
  const CRON = { scheduleType: 'cron', cron: '0 2 * * *', intervalMinutes: null, timezone: 'Asia/Tokyo' };
  const savedSettings = () =>
    (saveMock.mock.calls[0] as unknown as [string | null, { inlineSettings: Record<string, unknown> }])[1].inlineSettings;
  const pressSave = () => fireEvent.click(screen.getByRole('button', { name: /^save$/i }));

  beforeEach(() => saveMock.mockClear());

  it('offers no schedule, says that these settings start no scan, and links to the scan policies', () => {
    render(<SensitiveDataTab {...baseProps} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByTestId('sensitive-data-schedule')).toHaveTextContent(
      'The sensitive data settings of a configuration policy start no scan. Scheduled scans run only from the policies on the Sensitive Data page.',
    );
    // The form of address that SensitiveDataPage reads for its Policies tab.
    expect(screen.getByRole('link', { name: 'Open the scan policies' })).toHaveAttribute('href', '/sensitive-data#policies');
    expect(screen.queryByTestId('sensitive-data-stored-schedule')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove the schedule' })).toBeNull();
  });

  it('keeps a stored schedule as it is when something else is saved, and says that it starts nothing', () => {
    render(<SensitiveDataTab {...baseProps} existingLink={stored({ workers: 8, ...CRON })} />);
    const note = screen.getByTestId('sensitive-data-stored-schedule');
    expect(note).toHaveTextContent('A schedule is stored here. It starts no scan.');
    expect(note).toHaveTextContent('0 2 * * * (Asia/Tokyo)');

    fireEvent.click(screen.getByRole('button', { name: /^PCI/ }));
    pressSave();
    expect(savedSettings()).toMatchObject({ ...CRON, detectionClasses: ['credential', 'pci'] });
  });

  it('says an interval in words', () => {
    render(<SensitiveDataTab {...baseProps} existingLink={stored({ scheduleType: 'interval', intervalMinutes: 90 })} />);
    expect(screen.getByTestId('sensitive-data-stored-schedule')).toHaveTextContent('Every 90 minutes');
  });

  it('removes a stored schedule with the next save, and counts as an unsaved change until then', () => {
    const reportDirty = vi.fn();
    render(
      <FeatureDirtyReporterContext.Provider value={reportDirty}>
        <SensitiveDataTab {...baseProps} existingLink={stored({ workers: 8, ...CRON })} />
      </FeatureDirtyReporterContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove the schedule' }));

    expect(reportDirty).toHaveBeenLastCalledWith(true);
    expect(saveMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('sensitive-data-stored-schedule')).toBeNull();
    const notice = screen.getByText('The schedule is removed when you save.');
    expect(notice).toHaveFocus();

    pressSave();
    const settings = savedSettings();
    expect(settings).toMatchObject({ scheduleType: 'manual', workers: 8 });
    expect(settings.cron ?? null).toBeNull();
    expect(settings.intervalMinutes ?? null).toBeNull();
  });

  it('says nothing about removing once the save is through', () => {
    const { rerender } = render(<SensitiveDataTab {...baseProps} existingLink={stored(CRON)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove the schedule' }));
    rerender(<SensitiveDataTab {...baseProps} existingLink={stored({ scheduleType: 'manual', cron: null, intervalMinutes: null, timezone: 'Asia/Tokyo' })} />);
    expect(screen.queryByText('The schedule is removed when you save.')).toBeNull();
    expect(screen.queryByTestId('sensitive-data-stored-schedule')).toBeNull();
  });
});
