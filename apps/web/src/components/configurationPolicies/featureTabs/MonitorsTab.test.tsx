import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import MonitorsTab from './MonitorsTab';
import { FeatureDirtyReporterContext, FeatureReadOnlyContext } from './featureEditing';

// Ledger requests and lifecycle behavior are covered by ConversionLedger.test.tsx.
// Somebody with every permission; what the others see is in the permission tests.
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../monitoring/conversion/ConversionLedger', () => ({ default: () => null }));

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

// The tab fetches the monitor catalog on mount (GET /monitor-definitions).
const { fetchWithAuthMock } = vi.hoisted(() => ({
  fetchWithAuthMock: vi.fn(async () => ({
    ok: true,
    json: async () => ({
      data: [
        { id: 'm1', name: 'High CPU', kind: 'cpu', severity: 'warning', enabled: true },
        { id: 'm2', name: 'Disk full', kind: 'disk', severity: 'critical', enabled: true },
      ],
    }),
  })),
}));
vi.mock('../../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), useAuthStore: () => undefined,
  fetchWithAuth: fetchWithAuthMock,
}));

import type { FeatureTabProps } from './types';

const baseProps: FeatureTabProps = {
  policyId: 'policy-1',
  existingLink: undefined,
  linkedPolicyId: null,
  onLinkChanged: vi.fn(),
};

function inlineSettingsFromCall(call: unknown[]): Record<string, unknown> | undefined {
  for (const arg of call) {
    if (arg && typeof arg === 'object' && 'inlineSettings' in (arg as object)) {
      return (arg as { inlineSettings: Record<string, unknown> }).inlineSettings;
    }
  }
  return undefined;
}

function clickSave() {
  const saveButton = screen
    .getAllByRole('button')
    .find((b) => /^save$/i.test((b.textContent ?? '').trim())) as HTMLButtonElement;
  fireEvent.click(saveButton);
}

beforeEach(() => {
  saveMock.mockClear();
  removeMock.mockClear();
  fetchWithAuthMock.mockClear();
  vi.mocked(baseProps.onLinkChanged).mockClear();
});

describe('MonitorsTab', () => {
  describe('monitors that could not be loaded', () => {
    const select = () => screen.getByTestId('monitors-tab-attach-select');

    it.each([
      ['a server fault', async () => ({ ok: false, status: 500, json: async () => ({}) })],
      ['a network error', async () => { throw new TypeError('Failed to fetch'); }],
      ['an answer without a list', async () => ({ ok: true, status: 200, json: async () => ({}) })],
    ])('%s is said in the choice, with a Retry beside it', async (_name, failure) => {
      fetchWithAuthMock.mockImplementationOnce(failure as never);
      render(<MonitorsTab {...baseProps} existingLink={{ id: 'l', featureType: 'monitors', featurePolicyId: null, inlineSettings: { items: [{ monitorId: 'm1', enabled: true }] } } as never} policyId={undefined as never} />);
      const notice = await screen.findByTestId('monitors-tab-catalog-failed');
      expect(select()).toHaveTextContent('Failed to load monitors');
      expect(select()).not.toHaveTextContent('No more monitors available to attach');
      expect(screen.queryByTestId('monitors-tab-item-deleted-m1')).toBeNull();
      fireEvent.click(notice.querySelector('button')!);
      await waitFor(() => expect(select()).toHaveTextContent('Disk full'));
      expect(screen.queryByTestId('monitors-tab-catalog-failed')).toBeNull();
      expect(screen.getByTestId('monitors-tab-item-link-m1')).toHaveTextContent('High CPU');
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
    });

    it('a refusal says that access is missing, without Retry', async () => {
      fetchWithAuthMock.mockImplementationOnce((async () => ({ ok: false, status: 403, json: async () => ({}) })) as never);
      render(<MonitorsTab {...baseProps} policyId={undefined as never} />);
      expect((await screen.findByTestId('monitors-tab-catalog-denied')).querySelector('button')).toBeNull();
      expect(select()).not.toHaveTextContent('No more monitors available to attach');
    });
  });

  it('attaches an existing monitor from the picker and saves it', async () => {
    render(<MonitorsTab {...baseProps} />);

    const select = await screen.findByTestId('monitors-tab-attach-select');
    await waitFor(() => expect(select.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(select, { target: { value: 'm1' } });

    expect(await screen.findByTestId('monitors-tab-item-m1')).toBeTruthy();

    clickSave();

    expect(saveMock).toHaveBeenCalled();
    const inline = inlineSettingsFromCall(saveMock.mock.calls[0]);
    expect(inline).not.toHaveProperty('checkIntervalSeconds');
    expect(inline?.items).toEqual([
      { monitorId: 'm1', enabled: true, overrides: undefined, sortOrder: 0 },
    ]);
    const call = saveMock.mock.calls[0] as unknown as [
      string | null,
      { featureType: string; featurePolicyId: string | null },
    ];
    expect(call[0]).toBeNull();
    expect(call[1].featureType).toBe('monitors');
    expect(call[1].featurePolicyId).toBeNull();
  });

  it('reflects a disabled toggle and a value override in the saved payload', async () => {
    render(<MonitorsTab {...baseProps} />);

    const select = await screen.findByTestId('monitors-tab-attach-select');
    await waitFor(() => expect(select.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(select, { target: { value: 'm1' } });
    await screen.findByTestId('monitors-tab-item-m1');

    fireEvent.click(screen.getByTestId('monitors-tab-item-enabled-m1'));
    fireEvent.change(screen.getByTestId('monitors-tab-item-override-m1'), {
      target: { value: '95' },
    });

    clickSave();

    expect(saveMock).toHaveBeenCalled();
    const inline = inlineSettingsFromCall(saveMock.mock.calls[0]);
    expect(inline?.items).toEqual([
      { monitorId: 'm1', enabled: false, overrides: { value: 95 }, sortOrder: 0 },
    ]);
  });

  // Regression for #6493: deleting a monitor definition that's attached to a
  // policy used to leave the Monitors tab rendering the orphaned item as a
  // bare UUID with no indication anything was wrong. Once the catalog fetch
  // finishes and an attached monitorId isn't in it, the row must render as an
  // explicit "deleted" state (not a bare UUID) with a working remove action.
  it('renders an attached monitor no longer in the catalog as deleted, not a bare UUID', async () => {
    const deletedMonitorId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const existingLink = {
      id: 'link-1',
      featureType: 'monitors' as const,
      featurePolicyId: null,
      inlineSettings: { items: [{ monitorId: deletedMonitorId, enabled: true, sortOrder: 0 }] },
    };
    render(<MonitorsTab {...baseProps} existingLink={existingLink} />);

    const row = await screen.findByTestId(`monitors-tab-item-${deletedMonitorId}`);
    // The bug: the row used to fall back to rendering the raw UUID as its title.
    expect(row.textContent).not.toContain(deletedMonitorId);
    expect(row.textContent).toContain('Monitor deleted');
    expect(screen.getByTestId(`monitors-tab-item-deleted-${deletedMonitorId}`)).toBeTruthy();

    // Still removable via the existing detach control.
    fireEvent.click(screen.getByTestId(`monitors-tab-item-detach-${deletedMonitorId}`));
    clickSave();
    await waitFor(() => expect(saveMock).toHaveBeenCalledWith('link-1', expect.objectContaining({
      inlineSettings: { items: [], inheritance: 'cumulative' },
    })));
    expect(removeMock).not.toHaveBeenCalled();
  });

  // #12307: the monitor definition must be reachable from the policy tab.
  it('links each attached monitor name to its editor, but not a deleted one', async () => {
    const deletedMonitorId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    render(<MonitorsTab {...baseProps} existingLink={{
      id: 'link-1', featureType: 'monitors', featurePolicyId: null,
      inlineSettings: { items: [{ monitorId: 'm1', enabled: true }, { monitorId: deletedMonitorId, enabled: true }] },
    }} />);

    const link = await screen.findByTestId('monitors-tab-item-link-m1');
    expect(link.getAttribute('href')).toBe('/alerts/monitors/m1');
    expect(link.textContent).toBe('High CPU');
    await screen.findByTestId(`monitors-tab-item-deleted-${deletedMonitorId}`);
    expect(screen.queryByTestId(`monitors-tab-item-link-${deletedMonitorId}`)).toBeNull();
  });

  it('explains that monitor definitions live under Alerts, Monitors', async () => {
    render(<MonitorsTab {...baseProps} />);
    expect((await screen.findByTestId('monitors-tab-help')).textContent).toMatch(/Alerts.*Monitors/);
  });

  it.each(['cumulative', 'replace'] as const)('last detachment saves an empty %s link', async (inheritance) => {
    render(<MonitorsTab {...baseProps} existingLink={{ id: 'link-1', featureType: 'monitors',
      featurePolicyId: null, inlineSettings: {
        items: [{ monitorId: 'm1', enabled: true, sortOrder: 0 }], inheritance, checkIntervalSeconds: 60,
      } }} />);
    await screen.findByTestId('monitors-tab-item-m1');
    fireEvent.click(screen.getByTestId('monitors-tab-item-detach-m1'));
    clickSave();
    await waitFor(() => expect(saveMock).toHaveBeenCalledWith('link-1', {
      featureType: 'monitors', featurePolicyId: null,
      inlineSettings: { items: [], inheritance },
    }));
    expect(removeMock).not.toHaveBeenCalled();
  });

  it('renders an inherited parent row as inherited without submitting it until Change for this policy and Save are used', async () => {
    const parentLink = {
      id: 'parent-link-1',
      featureType: 'monitors' as const,
      featurePolicyId: null,
      inlineSettings: { items: [{ monitorId: 'm2', enabled: true, sortOrder: 0 }], checkIntervalSeconds: 90 },
    };
    render(<MonitorsTab {...baseProps} parentLink={parentLink} />);

    // Nothing is saved just by rendering the inherited state.
    expect(saveMock).not.toHaveBeenCalled();

    const row = await screen.findByTestId('monitors-tab-item-m2');
    expect(row.textContent).toContain('Inherited');

    // No Save button while fully inherited — only Change for this policy is available.
    expect(
      screen.queryAllByRole('button').find((b) => /^save$/i.test((b.textContent ?? '').trim())),
    ).toBeUndefined();

    fireEvent.click(screen.getByTestId('feature-tab-change-for-policy'));
    expect(saveMock).not.toHaveBeenCalled();
    clickSave();

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const call = saveMock.mock.calls[0] as unknown as [string | null, unknown];
    expect(call[0]).toBeNull();
    const inline = inlineSettingsFromCall(saveMock.mock.calls[0]);
    expect(inline?.items).toEqual([
      { monitorId: 'm2', enabled: true, overrides: undefined, sortOrder: 0 },
    ]);
    expect(inline?.inheritance).toBe('cumulative');
    expect(inline).not.toHaveProperty('checkIntervalSeconds');
  });

  it('sends featurePolicyId: null even when a linked config policy is set', async () => {
    render(<MonitorsTab {...baseProps} linkedPolicyId="parent-1" />);

    const select = await screen.findByTestId('monitors-tab-attach-select');
    await waitFor(() => expect(select.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(select, { target: { value: 'm1' } });
    await screen.findByTestId('monitors-tab-item-m1');

    clickSave();

    expect(saveMock).toHaveBeenCalled();
    const call = saveMock.mock.calls[0] as unknown as [unknown, { featurePolicyId: string | null }];
    expect(call[1].featurePolicyId).toBeNull();
  });
});

const ownMonitorsLink = { id: 'link-1', featureType: 'monitors' as const, featurePolicyId: null, inlineSettings: { items: [{ monitorId: 'm1', enabled: true }], checkIntervalSeconds: 60 } };

describe('MonitorsTab — check interval on monitors (W05d)', () => {
  it('saves the check interval on a new monitors link exactly once', async () => {
    render(<MonitorsTab {...baseProps} />);
    fireEvent.change(await screen.findByTestId('monitors-tab-check-interval'), { target: { value: '120' } });
    clickSave();
    await waitFor(() => expect(saveMock).toHaveBeenCalledWith(null, {
      featureType: 'monitors', featurePolicyId: null,
      inlineSettings: { items: [], inheritance: 'cumulative', checkIntervalSeconds: 120 },
    }));
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(removeMock).not.toHaveBeenCalled();
  });

  it('reads the existing monitors interval and saves it with attachments', async () => {
    render(<MonitorsTab {...baseProps} existingLink={{ ...ownMonitorsLink,
      inlineSettings: { ...ownMonitorsLink.inlineSettings, checkIntervalSeconds: 45 } }} />);
    const input = await screen.findByTestId('monitors-tab-check-interval') as HTMLInputElement;
    expect(input.value).toBe('45');
    fireEvent.change(input, { target: { value: '120' } });
    clickSave();
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
    expect(saveMock).toHaveBeenCalledWith('link-1', {
      featureType: 'monitors', featurePolicyId: null,
      inlineSettings: { items: [{ monitorId: 'm1', enabled: true, overrides: undefined, sortOrder: 0 }],
        inheritance: 'cumulative', checkIntervalSeconds: 120 },
    });
  });

  it.each(['cumulative', 'replace'] as const)('Save preserves an already-empty %s link and its settings', async inheritance => {
    render(<MonitorsTab {...baseProps} existingLink={{ id: 'link-1', featureType: 'monitors',
      featurePolicyId: null, inlineSettings: { items: [], inheritance, checkIntervalSeconds: 60 } }} />);
    await screen.findByTestId('monitors-tab-check-interval');
    clickSave();
    await waitFor(() => expect(saveMock).toHaveBeenCalledWith('link-1', {
      featureType: 'monitors', featurePolicyId: null,
      inlineSettings: { items: [], inheritance },
    }));
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(removeMock).not.toHaveBeenCalled();
  });

  it('does not create an absent empty cumulative link at the default interval', async () => {
    render(<MonitorsTab {...baseProps} />);
    await screen.findByTestId('monitors-tab-check-interval');
    clickSave();
    expect(saveMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
  });

  it.each(['cumulative', 'replace'] as const)('Remove clears %s attachments and returns to cumulative without pinning the interval', async inheritance => {
    render(<MonitorsTab {...baseProps} existingLink={{ ...ownMonitorsLink,
      inlineSettings: { ...ownMonitorsLink.inlineSettings, inheritance, checkIntervalSeconds: 45 } }} />);
    await screen.findByTestId('monitors-tab-item-m1');
    fireEvent.click(screen.getByRole('button', { name: /^remove$/i }));
    fireEvent.click(await screen.findByTestId('feature-tab-remove-confirm'));
    await waitFor(() => expect(saveMock).toHaveBeenCalledWith('link-1', {
      featureType: 'monitors', featurePolicyId: null,
      inlineSettings: { items: [], inheritance: 'cumulative' },
    }, { successMessage: 'Removed from this policy', removing: true }));
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(removeMock).not.toHaveBeenCalled();
    expect(baseProps.onLinkChanged).toHaveBeenCalledWith({ id: 'link-1' }, 'monitors');
    expect(screen.queryByTestId('monitors-tab-item-m1')).toBeNull();
  });

  it('Remove validates the interval before clearing attachments', async () => {
    render(<MonitorsTab {...baseProps} existingLink={ownMonitorsLink} />);
    fireEvent.change(await screen.findByTestId('monitors-tab-check-interval'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: /^remove$/i }));
    fireEvent.click(await screen.findByTestId('feature-tab-remove-confirm'));
    expect(await screen.findByText(/between 10 and 3600/i)).toBeInTheDocument();
    expect(saveMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('monitors-tab-item-m1')).toBeInTheDocument();
  });

  it('Change for this policy does not pin or validate an unedited inherited interval', async () => {
    render(<MonitorsTab {...baseProps} parentLink={{ ...ownMonitorsLink,
      inlineSettings: { ...ownMonitorsLink.inlineSettings, checkIntervalSeconds: 5 } }} />);
    await screen.findByTestId('monitors-tab-check-interval');
    fireEvent.click(screen.getByTestId('feature-tab-change-for-policy'));
    expect(saveMock).not.toHaveBeenCalled();
    clickSave();
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(inlineSettingsFromCall(saveMock.mock.calls[0])).not.toHaveProperty('checkIntervalSeconds');
    expect(removeMock).not.toHaveBeenCalled();
  });

  it('shows parent interval as inherited despite an own replacement attachment link', async () => {
    render(<MonitorsTab {...baseProps} existingLink={{ ...ownMonitorsLink,
      inlineSettings: { items: [], inheritance: 'replace' } }} parentLink={{ ...ownMonitorsLink,
      id: 'parent-link', inlineSettings: { items: [], checkIntervalSeconds: 30 } }} />);
    expect(await screen.findByTestId('monitors-tab-check-interval')).toHaveValue(30);
    expect(screen.getByTestId('monitors-tab-check-interval-inherited')).toHaveTextContent('Inherited');
    clickSave();
    expect(inlineSettingsFromCall(saveMock.mock.calls[0])).not.toHaveProperty('checkIntervalSeconds');
  });

  it('gives an explicit own interval precedence over the parent interval', async () => {
    render(<MonitorsTab {...baseProps} existingLink={ownMonitorsLink} parentLink={{ ...ownMonitorsLink,
      id: 'parent-link', inlineSettings: { items: [], checkIntervalSeconds: 30 } }} />);
    expect(await screen.findByTestId('monitors-tab-check-interval')).toHaveValue(60);
    expect(screen.queryByTestId('monitors-tab-check-interval-inherited')).toBeNull();
  });

  it('can pin the inherited interval by editing away and back to the shown value', async () => {
    render(<MonitorsTab {...baseProps} existingLink={{ ...ownMonitorsLink,
      inlineSettings: { items: [] } }} parentLink={{ ...ownMonitorsLink,
      id: 'parent-link', inlineSettings: { items: [], checkIntervalSeconds: 30 } }} />);
    const input = await screen.findByTestId('monitors-tab-check-interval');
    fireEvent.change(input, { target: { value: '31' } });
    fireEvent.change(input, { target: { value: '30' } });
    clickSave();
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
    expect(inlineSettingsFromCall(saveMock.mock.calls[0])).toHaveProperty('checkIntervalSeconds', 30);
    clickSave();
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2));
    expect(inlineSettingsFromCall(saveMock.mock.calls[1])).not.toHaveProperty('checkIntervalSeconds');
  });

  it('can pin the default interval on an empty new link after editing', async () => {
    render(<MonitorsTab {...baseProps} />);
    const input = await screen.findByTestId('monitors-tab-check-interval');
    fireEvent.change(input, { target: { value: '61' } });
    fireEvent.change(input, { target: { value: '60' } });
    clickSave();
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
    expect(inlineSettingsFromCall(saveMock.mock.calls[0])).toHaveProperty('checkIntervalSeconds', 60);
  });

  it.each([true, false])('Revert reflects whether the server retained the interval link (%s)', async kept => {
    const retained = { ...ownMonitorsLink, inlineSettings: { items: [], inheritance: 'cumulative', checkIntervalSeconds: 30 } };
    fetchWithAuthMock.mockImplementationOnce((async () => ({ ok: true, json: async () => ({ data: [] }) })) as never)
      .mockImplementationOnce((async () => ({ ok: true, json: async () => ({ data: kept ? [retained] : [] }) })) as never);
    // Reset to parent needs a parent that has the feature (#12263).
    const parentMonitors = { id: 'link-parent', featureType: 'monitors' as const, featurePolicyId: null, inlineSettings: { items: [] } };
    const view = render(<MonitorsTab {...baseProps} existingLink={retained} parentLink={parentMonitors} linkedPolicyId="parent-policy" />);
    fireEvent.change(await screen.findByTestId('monitors-tab-check-interval'), { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: /reset to parent/i }));
    fireEvent.click(await screen.findByTestId('feature-tab-revert-confirm'));
    await waitFor(() => expect(baseProps.onLinkChanged).toHaveBeenCalledWith(kept ? retained : null, 'monitors'));
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/configuration-policies/policy-1/features');
    if (kept) expect(baseProps.onLinkChanged).not.toHaveBeenCalledWith(null, 'monitors');
    view.rerender(<MonitorsTab {...baseProps} existingLink={kept ? { ...retained } : undefined} linkedPolicyId="parent-policy" />);
    expect(screen.getByTestId('monitors-tab-check-interval')).toHaveValue(kept ? 30 : 60);
    clickSave();
    if (kept) expect(inlineSettingsFromCall(saveMock.mock.calls[0])).not.toHaveProperty('checkIntervalSeconds');
    else expect(saveMock).not.toHaveBeenCalled();
  });

  it.each(['5', '3601', '60.5', ''])('refuses invalid interval %s without saving anything', async value => {
    render(<MonitorsTab {...baseProps} existingLink={ownMonitorsLink} />);
    fireEvent.change(await screen.findByTestId('monitors-tab-check-interval'), { target: { value } });
    clickSave();
    expect(await screen.findByText(/between 10 and 3600/i)).toBeInTheDocument();
    expect(saveMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
  });
});

describe('MonitorsTab — Change for this policy (#12470)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('MonitorsTab creates its own link from inherited values on Save, even when the parent attaches no monitor', async () => {
    const parentLink = { id: 'link-parent', featureType: 'monitors' as const, featurePolicyId: null, inlineSettings: { items: [], inheritance: 'cumulative', checkIntervalSeconds: 30 } };
    render(<MonitorsTab {...baseProps} parentLink={parentLink} linkedPolicyId="parent-policy" />);
    fireEvent.click(await screen.findByTestId('feature-tab-change-for-policy'));
    expect(saveMock).not.toHaveBeenCalled();
    clickSave();
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
    expect((saveMock.mock.calls[0] as unknown[])[0]).toBeNull();
  });
});

describe('MonitorsTab — inheritance switch (W05c2)', () => {
  const parentLink = { id: 'link-parent', featureType: 'monitors' as const, featurePolicyId: null, inlineSettings: { items: [{ monitorId: 'm2', enabled: true }] } };

  it('defaults to cumulative and saves the choice with the items', async () => {
    render(<MonitorsTab {...baseProps} existingLink={ownMonitorsLink} />);
    const cumulative = (await screen.findByTestId('monitors-tab-inheritance-cumulative')) as HTMLInputElement;
    expect(cumulative.checked).toBe(true);
    fireEvent.click(screen.getByTestId('monitors-tab-inheritance-replace'));
    clickSave();
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(inlineSettingsFromCall(saveMock.mock.calls[0] as unknown[])).toEqual({
      items: [{ monitorId: 'm1', enabled: true, overrides: undefined, sortOrder: 0 }],
      inheritance: 'replace',
    });
  });

  it('saves an empty replacement so inherited monitors stay suppressed', async () => {
    render(<MonitorsTab {...baseProps} existingLink={{ ...ownMonitorsLink,
      inlineSettings: { items: [], inheritance: 'replace' } }} parentLink={parentLink} />);
    await screen.findByTestId('monitors-tab-inheritance-replace');
    clickSave();
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(inlineSettingsFromCall(saveMock.mock.calls[0])).toEqual({ items: [], inheritance: 'replace' });
    expect(removeMock).not.toHaveBeenCalled();
  });
  it('seeds the switch from the saved link', async () => {
    render(<MonitorsTab {...baseProps} existingLink={{ ...ownMonitorsLink, inlineSettings: { ...ownMonitorsLink.inlineSettings, inheritance: 'replace' } }} parentLink={parentLink} />);
    expect(((await screen.findByTestId('monitors-tab-inheritance-replace')) as HTMLInputElement).checked).toBe(true);
  });

  it('lists the parent monitors being ignored while replacing', async () => {
    render(<MonitorsTab {...baseProps} existingLink={{ ...ownMonitorsLink, inlineSettings: { ...ownMonitorsLink.inlineSettings, inheritance: 'replace' } }} parentLink={parentLink} />);
    const ignored = await screen.findByTestId('monitors-tab-ignored-inherited');
    await waitFor(() => expect(ignored.textContent).toContain('Disk full')); // m2's catalog name
  });

  it('shows no ignored list in cumulative mode', async () => {
    render(<MonitorsTab {...baseProps} existingLink={ownMonitorsLink} parentLink={parentLink} />);
    await screen.findByTestId('monitors-tab-inheritance-cumulative');
    expect(screen.queryByTestId('monitors-tab-ignored-inherited')).toBeNull();
  });
});

vi.mock('../../monitoring/conversion/NeedsConversionPanel', () => ({
  default: (p: { hasLegacyRows: boolean; readOnly?: boolean; onChanged: () => void }) => (
    <div data-testid="needs-conversion-panel" data-legacy={String(p.hasLegacyRows)} data-read-only={String(p.readOnly)}>
      <button type="button" data-testid="needs-conversion-panel-changed" onClick={p.onChanged}>changed</button>
    </div>
  ),
}));
describe('MonitorsTab — conversion after legacy feature retirement', () => {
  it('a conversion action does not mark the feature dirty (#12469)', async () => {
    const reporter = vi.fn();
    render(
      <FeatureDirtyReporterContext.Provider value={reporter}>
        <MonitorsTab {...baseProps} siblingLinks={[]} />
      </FeatureDirtyReporterContext.Provider>,
    );
    fireEvent.click(await screen.findByTestId('needs-conversion-panel-changed'));
    expect(reporter).not.toHaveBeenCalledWith(true);
  });

  it('a read-only viewer reads what waits for conversion, outside the locked form, and is offered no control (#12469)', async () => {
    render(
      <FeatureReadOnlyContext.Provider value>
        <MonitorsTab {...baseProps} siblingLinks={[]} />
      </FeatureReadOnlyContext.Provider>,
    );
    const panel = await screen.findByTestId('needs-conversion-panel');
    expect(panel).toHaveAttribute('data-read-only', 'true');
    // In the locked form Retry and "more" could not be pressed.
    expect(panel.closest('fieldset')).toBeNull();
  });

  it('a person who may change the policy gets the panel with its controls', async () => {
    render(<MonitorsTab {...baseProps} siblingLinks={[]} />);
    expect(await screen.findByTestId('needs-conversion-panel')).toHaveAttribute('data-read-only', 'false');
  });

  it('checks conversion state even when retired feature links are absent', async () => {
    render(<MonitorsTab {...baseProps} siblingLinks={[]} />);
    expect(await screen.findByTestId('needs-conversion-panel')).toHaveAttribute('data-legacy', 'true');
  });

  it('includes an automation-only policy using the canonical singular feature type', async () => {
    render(<MonitorsTab {...baseProps} siblingLinks={[{ id: 'workflow', featureType: 'automation', featurePolicyId: null,
      inlineSettings: { items: [{ triggerType: 'event', eventType: 'alert.triggered' }] } }]} />);
    expect(await screen.findByTestId('needs-conversion-panel')).toHaveAttribute('data-legacy', 'true');
  });

  it('refetches active policy links after conversion and clears removed automation links', async () => {
    const monitorsAfter = { id: 'link-new', featureType: 'monitors', featurePolicyId: null, inlineSettings: { items: [] } };
    fetchWithAuthMock
      .mockImplementationOnce((async () => ({ ok: true, json: async () => ({ data: [] }) })) as never)
      .mockImplementationOnce((async (url: string) => ({
        ok: true,
        json: async () => ({ data: url === '/configuration-policies/policy-1/features' ? [monitorsAfter] : [] }),
      })) as never);
    render(<MonitorsTab {...baseProps} siblingLinks={[]} />);
    fireEvent.click(await screen.findByTestId('needs-conversion-panel-changed'));
    await waitFor(() => expect(baseProps.onLinkChanged).toHaveBeenCalledTimes(2));
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/configuration-policies/policy-1/features');
    expect(baseProps.onLinkChanged).toHaveBeenCalledWith(monitorsAfter, 'monitors');
    expect(baseProps.onLinkChanged).toHaveBeenCalledWith(null, 'automation');
  });
});

describe('MonitorsTab — monitor catalog after conversion (#6888)', () => {
  it('refetches the monitor-definition list when the conversion panel reports a change', async () => {
    const converted = { id: 'm-new', name: 'Converted CPU', kind: 'cpu', severity: 'warning', enabled: true };
    let catalogReads = 0;
    fetchWithAuthMock.mockImplementation((async (url: string) => {
      if (url === '/monitor-definitions') {
        catalogReads += 1;
        return { ok: true, json: async () => ({ data: catalogReads > 1 ? [converted] : [] }) };
      }
      return { ok: true, json: async () => ({ data: [] }) };
    }) as never);
    const link = { id: 'link-1', featureType: 'monitors' as const, featurePolicyId: null,
      inlineSettings: { items: [{ monitorId: 'm-new', enabled: true }] } };
    render(<MonitorsTab {...baseProps} existingLink={link} siblingLinks={[]} />);
    const row = await screen.findByTestId('monitors-tab-item-m-new');
    await waitFor(() => expect(row.textContent).toContain('Monitor deleted'));
    fireEvent.click(await screen.findByTestId('needs-conversion-panel-changed'));
    await waitFor(() => expect(screen.getByTestId('monitors-tab-item-m-new').textContent).toContain('Converted CPU'));
    expect(screen.queryByTestId('monitors-tab-item-deleted-m-new')).toBeNull();
  });

  it('clears an earlier catalog load error once the refetch succeeds', async () => {
    fetchWithAuthMock
      .mockImplementationOnce((async () => ({ ok: false, json: async () => ({}) })) as never)
      .mockImplementation((async () => ({ ok: true, json: async () => ({ data: [] }) })) as never);
    render(<MonitorsTab {...baseProps} siblingLinks={[]} />);
    await screen.findByText('Failed to load monitors');
    fireEvent.click(await screen.findByTestId('needs-conversion-panel-changed'));
    await waitFor(() => expect(screen.queryByText('Failed to load monitors')).toBeNull());
  });
});

describe('MonitorsTab — partner-owned policy (#8372)', () => {
  const rows = [
    { id: 'org-mon', name: 'Org CPU', kind: 'cpu', severity: 'warning', enabled: true, orgId: 'org-1', partnerId: null },
    { id: 'wide-mon', name: 'Wide Disk', kind: 'disk', severity: 'critical', enabled: true, orgId: null, partnerId: 'p-1' },
  ];
  const useRows = () =>
    fetchWithAuthMock.mockImplementation((async () => ({ ok: true, json: async () => ({ data: rows }) })) as never);

  const optionValues = (select: HTMLElement) =>
    Array.from(select.querySelectorAll('option')).map((o) => (o as HTMLOptionElement).value).filter(Boolean);

  it('offers only partner-wide monitors on a partner-owned policy', async () => {
    useRows();
    render(<MonitorsTab {...baseProps} orgId={null} />);
    const select = await screen.findByTestId('monitors-tab-attach-select');
    await waitFor(() => expect(optionValues(select)).toEqual(['wide-mon']));
  });

  it('offers an org policy its own monitors, not those of another organization', async () => {
    fetchWithAuthMock.mockImplementation((async () => ({ ok: true, json: async () => ({ data: [
      ...rows, { ...rows[0], id: 'other-mon', name: 'Other CPU', orgId: 'org-2' },
    ] }) })) as never);
    render(<MonitorsTab {...baseProps} orgId="org-1" />);
    const select = await screen.findByTestId('monitors-tab-attach-select');
    await waitFor(() => expect(optionValues(select)).toEqual(['org-mon', 'wide-mon']));
  });

  it('keeps resolving the name of an already-attached org monitor on a partner policy', async () => {
    useRows();
    const link = { id: 'link-1', featureType: 'monitors' as const, featurePolicyId: null,
      inlineSettings: { items: [{ monitorId: 'org-mon', enabled: true }] } };
    render(<MonitorsTab {...baseProps} orgId={null} existingLink={link} />);
    const item = await screen.findByTestId('monitors-tab-item-org-mon');
    await waitFor(() => expect(item.textContent).toContain('Org CPU'));
    expect(optionValues(screen.getByTestId('monitors-tab-attach-select'))).toEqual(['wide-mon']);
  });

});

describe('MonitorsTab — override value', () => {
  const link = (overrides?: Record<string, unknown>): NonNullable<FeatureTabProps['existingLink']> => ({
    id: 'l', featureType: 'monitors', featurePolicyId: null,
    inlineSettings: { items: [{ monitorId: 'm1', enabled: true }, { monitorId: 'm9', enabled: true, overrides }] },
  });
  beforeEach(() => {
    fetchWithAuthMock.mockImplementation(async () => ({
      ok: true,
      json: async () => ({ data: [
        { id: 'm1', name: 'High CPU', kind: 'cpu', severity: 'warning', enabled: true },
        { id: 'm9', name: 'Offline', kind: 'offline', severity: 'critical', enabled: true },
      ] }),
    }));
  });

  it('is offered only for a kind of monitor that uses it', async () => {
    render(<MonitorsTab {...baseProps} existingLink={link()} />);
    expect(await screen.findByTestId('monitors-tab-item-override-m1')).toBeInTheDocument();
    expect(screen.queryByTestId('monitors-tab-item-override-m9')).toBeNull();
  });

  it('a value stored on a kind that ignores it is said to have no effect and can be cleared', async () => {
    render(<MonitorsTab {...baseProps} existingLink={link({ value: 5 })} />);
    expect(await screen.findByTestId('monitors-tab-item-override-ignored-m9')).toHaveTextContent(
      'This kind of monitor does not use an override value. Clear it to remove it.',
    );
    fireEvent.change(screen.getByTestId('monitors-tab-item-override-m9'), { target: { value: '' } });
    expect(screen.queryByTestId('monitors-tab-item-override-m9')).toBeNull();
  });

  describe.each([
    ['disk_runway', 'withinDays', 'Projected to fill within (days)', 1, 365, 45, 30, 14],
    ['time_sync', 'consecutiveSnapshots', 'Consecutive snapshots', 1, 10, 3, 2, 4],
  ] as const)('%s', (kind, key, label, min, max, own, standard, typed) => {
    const field = () => screen.getByLabelText<HTMLInputElement>(label);
    const useMonitor = (condition: Record<string, unknown> | null) =>
      fetchWithAuthMock.mockImplementation(async () => ({
        ok: true,
        json: async () => ({ data: [{ id: 'm9', name: 'Nine', kind, severity: 'medium', enabled: true, condition }] }),
      }) as never);
    const savedOverrides = () =>
      (inlineSettingsFromCall(saveMock.mock.calls[0]) as { items: Array<{ monitorId: string; overrides?: unknown }> })
        .items.find((i) => i.monitorId === 'm9')!.overrides;

    it(`offers ${key} with the limits of the API, empty for the monitor's own value`, async () => {
      useMonitor({ [key]: own });
      render(<MonitorsTab {...baseProps} existingLink={link()} />);
      await screen.findByLabelText(label);
      expect(field()).toHaveValue(null);
      expect(field()).toHaveAttribute('min', String(min));
      expect(field()).toHaveAttribute('max', String(max));
      expect(field()).toHaveAccessibleDescription(
        `Empty: the monitor's own value, ${own}. Allowed: ${min} to ${max}.`,
      );
      expect(screen.queryByLabelText('Override value')).toBeNull();
    });

    it('names the standard value when the monitor has none', async () => {
      useMonitor(null);
      render(<MonitorsTab {...baseProps} existingLink={link()} />);
      await screen.findByLabelText(label);
      expect(field()).toHaveAccessibleDescription(expect.stringContaining(`own value, ${standard}.`));
    });

    it(`saves the number as ${key}`, async () => {
      useMonitor({ [key]: own });
      render(<MonitorsTab {...baseProps} existingLink={link()} />);
      await screen.findByLabelText(label);
      fireEvent.change(field(), { target: { value: String(typed) } });
      clickSave();
      expect(savedOverrides()).toEqual({ [key]: typed });
    });

    it('a number beyond the limit is never sent', async () => {
      useMonitor({ [key]: own });
      render(<MonitorsTab {...baseProps} existingLink={link()} />);
      await screen.findByLabelText(label);
      fireEvent.change(field(), { target: { value: '9999' } });
      fireEvent.blur(field());
      expect(field()).toHaveValue(max);
      clickSave();
      expect(savedOverrides()).toEqual({ [key]: max });
    });

    it('emptied, the field goes back to the value of the monitor', async () => {
      useMonitor({ [key]: own });
      render(<MonitorsTab {...baseProps} existingLink={link({ [key]: typed })} />);
      await screen.findByLabelText(label);
      expect(field()).toHaveValue(typed);
      // The event that a browser sends while a person types.
      fireEvent.input(field(), { target: { value: '' } });
      fireEvent.blur(field());
      expect(field()).toHaveValue(null);
      clickSave();
      expect(savedOverrides()).toBeUndefined();
    });
  });
});

describe('MonitorsTab — recommended monitors', () => {
  it('names every monitor that the button attaches', async () => {
    fetchWithAuthMock.mockImplementation(async () => ({
      ok: true,
      json: async () => ({ data: [
        { id: 'b1', name: 'High CPU usage', kind: 'cpu', severity: 'high', enabled: true, builtinKey: 'cpu', orgId: null },
        { id: 'b2', name: 'Time source problem', kind: 'time_sync', severity: 'high', enabled: true, builtinKey: 'ts', orgId: null },
        { id: 'b3', name: 'Failed logon burst', kind: 'event_log', severity: 'high', enabled: true, builtinKey: 'fl', orgId: null },
        { id: 'own', name: 'My own monitor', kind: 'cpu', severity: 'high', enabled: true, orgId: null },
      ] }),
    }) as never);
    render(<MonitorsTab {...baseProps} />);
    const box = await screen.findByTestId('monitors-tab-recommended');
    expect(box).toHaveTextContent('High CPU usage, Time source problem, and Failed logon burst');
    expect(box).not.toHaveTextContent('My own monitor');
    expect(box).not.toHaveTextContent('patch-compliance');
    fireEvent.click(screen.getByTestId('monitors-tab-recommended-attach'));
    for (const id of ['b1', 'b2', 'b3']) expect(screen.getByTestId(`monitors-tab-item-${id}`)).toBeInTheDocument();
    expect(screen.queryByTestId('monitors-tab-item-own')).toBeNull();
  });
});
