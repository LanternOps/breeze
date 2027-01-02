import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AutomationTab from './AutomationTab';
import { FeatureReadOnlyContext } from './featureEditing';
import type { FeatureLink } from './types';
import { fetchWithAuth } from '../../../stores/auth';
import { i18n } from '@/lib/i18n';

vi.mock('../../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: null }),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const item = {
  name: 'Disk cleanup',
  enabled: true,
  triggerType: 'schedule',
  cronExpression: '0 6 * * *',
  timezone: 'UTC',
  eventType: '',
  actions: [{ type: 'execute_command', command: 'whoami' }],
  onFailure: 'stop',
};

const link = (items: unknown[]) =>
  ({ id: 'link-1', featureType: 'automation', inlineSettings: { items } }) as unknown as FeatureLink;

function renderTab(items: unknown[], readOnly = false) {
  return render(
    <FeatureReadOnlyContext.Provider value={readOnly}>
      <AutomationTab policyId="policy-1" existingLink={link(items)} linkedPolicyId={null} onLinkChanged={vi.fn()} />
    </FeatureReadOnlyContext.Provider>,
  );
}

const runsCalls = () => fetchMock.mock.calls.map((c) => String(c[0])).filter((url) => url.includes('automation-runs'));

beforeEach(async () => {
  await i18n.changeLanguage('en');
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ data: [], pagination: { nextCursor: null } }),
  } as unknown as Response);
});

describe('AutomationTab — run history', () => {
  it('opens the history of a saved item by its item key', async () => {
    renderTab([{ ...item, itemKey: 'key-1' }]);
    fireEvent.click(screen.getByTestId('automation-item-run-history-0'));
    await waitFor(() =>
      expect(runsCalls()).toEqual(['/configuration-policies/policy-1/automation-runs?itemKey=key-1']),
    );
    expect(await screen.findByTestId('run-history-empty')).toBeInTheDocument();
    expect(screen.getAllByText('Disk cleanup').length).toBeGreaterThan(1);
  });

  it('offers no run history on an unsaved item', () => {
    renderTab([{ ...item, itemKey: 'key-1' }]);
    fireEvent.click(screen.getByRole('button', { name: /Add Automation/i }));
    expect(screen.getByTestId('automation-item-run-history-0')).toBeInTheDocument();
    expect(screen.queryByTestId('automation-item-run-history-1')).not.toBeInTheDocument();
  });

  it('lists every run of the policy from "All runs"', async () => {
    renderTab([{ ...item, itemKey: 'key-1' }]);
    fireEvent.click(screen.getByTestId('automation-all-runs'));
    await waitFor(() => expect(runsCalls()).toEqual(['/configuration-policies/policy-1/automation-runs']));
  });

  it('stays usable for a read-only viewer, whose controls are disabled', async () => {
    renderTab([{ ...item, itemKey: 'key-1' }], true);
    const trigger = screen.getByTestId('automation-item-run-history-0');
    expect(trigger.matches(':disabled')).toBe(false);
    expect(trigger.closest('button')).toBeNull();
    fireEvent.click(trigger);
    await waitFor(() => expect(runsCalls()).toHaveLength(1));
  });
});
