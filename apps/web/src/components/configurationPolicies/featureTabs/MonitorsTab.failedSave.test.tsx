import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import MonitorsTab from './MonitorsTab';
import { FeatureDirtyReporterContext } from './featureEditing';
import type { FeatureTabProps } from './types';

// With the real useFeatureLink: the error and the unsaved mark come from a request that fails.
// Somebody with every permission; what the others see is in the permission tests.
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../monitoring/conversion/ConversionLedger', () => ({ default: () => null }));
vi.mock('../../monitoring/conversion/NeedsConversionPanel', () => ({ default: () => null }));
const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), useAuthStore: () => undefined, fetchWithAuth }));

const MONITORS = [
  { id: 'mon-a', name: 'Org CPU', kind: 'cpu', severity: 'warning', enabled: true, orgId: 'org-1' },
  { id: 'mon-b', name: 'Wide Disk', kind: 'disk', severity: 'critical', enabled: true, orgId: null },
];
const LINK_URL = '/configuration-policies/policy-1/features/link-1';
const link = {
  id: 'link-1', featureType: 'monitors' as const, featurePolicyId: null,
  inlineSettings: { items: [{ monitorId: 'mon-b', enabled: true }] },
};
const onLinkChanged = vi.fn();
const props: FeatureTabProps = { policyId: 'policy-1', existingLink: link, linkedPolicyId: null, onLinkChanged, orgId: 'org-1' };
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('MonitorsTab: a save that fails', () => {
  let saves: Array<{ inlineSettings: Record<string, unknown> }>;
  beforeEach(() => {
    saves = [];
    onLinkChanged.mockReset();
    fetchWithAuth.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url !== LINK_URL) return answer(200, { data: MONITORS });
      saves.push(JSON.parse(String(init?.body)));
      return saves.length === 1
        ? answer(500, { error: 'The server is busy' })
        : answer(200, { data: { ...link, inlineSettings: saves[1]!.inlineSettings } });
    });
  });

  it('keeps every choice with the error beside it, stays unsaved, and sends the same choices again', async () => {
    const reportDirty = vi.fn();
    render(
      <FeatureDirtyReporterContext.Provider value={reportDirty}>
        <MonitorsTab {...props} />
      </FeatureDirtyReporterContext.Provider>,
    );
    const select = screen.getByTestId('monitors-tab-attach-select');
    await waitFor(() => expect(select.querySelector('option[value="mon-a"]')).not.toBeNull());
    fireEvent.change(select, { target: { value: 'mon-a' } });
    fireEvent.click(screen.getByTestId('monitors-tab-inheritance-replace'));
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));

    expect(await screen.findByTestId('feature-tab-error')).toBeInTheDocument();
    expect(await screen.findByTestId('save-blocked-hint')).toBeInTheDocument();
    expect(screen.getByTestId('monitors-tab-item-mon-a')).toBeInTheDocument();
    expect(screen.getByTestId('monitors-tab-item-mon-b')).toBeInTheDocument();
    expect(screen.getByTestId('monitors-tab-inheritance-replace')).toBeChecked();
    expect(reportDirty).toHaveBeenLastCalledWith(true);
    expect(onLinkChanged).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
    await waitFor(() => expect(onLinkChanged).toHaveBeenCalledTimes(1));
    expect(saves[1]).toEqual(saves[0]);
    expect(saves[1]!.inlineSettings).toMatchObject({
      inheritance: 'replace',
      items: [{ monitorId: 'mon-b' }, { monitorId: 'mon-a' }],
    });
    await waitFor(() => expect(reportDirty).toHaveBeenLastCalledWith(false));
  });
});
