/**
 * #14360: the advanced target's filter must be complete before the wizard
 * moves past the targets step. Next gives the message (it is not only
 * disabled) and nothing is sent.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeploymentTargetConfig, FilterConditionGroup } from '@breeze/shared';
import DeploymentWizard from './DeploymentWizard';
import { fetchWithAuth } from '../../stores/auth';

// Fleet mode (#13183) reads the account store and claims; these suites run as an organization user.
vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => ({ eligible: false, active: false }) }));
// The device list has its own suite: DeploymentWizard.deviceList.test.tsx.
vi.mock('../devices/list/DeviceListView', () => ({ DeviceListView: () => null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: { getState: () => ({ tokens: null }) },
}));

// The selector hands the wizard a target exactly as a person built it.
const pending = vi.hoisted(() => ({ filter: null as FilterConditionGroup | null }));
vi.mock('../filters/DeviceTargetSelector', () => ({
  DeviceTargetSelector: ({ onChange }: { onChange: (v: DeploymentTargetConfig) => void }) => (
    <button
      type="button"
      data-testid="stub-set-filter"
      onClick={() => onChange({ type: 'filter', filter: pending.filter ?? undefined })}
    >
      set filter
    </button>
  ),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

const ok = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const WINGET_METHOD = {
  id: 'm-win', catalogId: 'cat-m', platform: 'windows', kind: 'winget',
  packageId: 'VideoLAN.VLC', enabled: true, createdAt: '2026-08-15T00:00:00.000Z',
};

function mountWizard() {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url === '/software/deployments' && init?.method === 'POST') return Promise.resolve(ok({ data: { id: 'dep-1' } }));
    if (url === '/software/catalog')
      return Promise.resolve(ok({ data: [{ id: 'cat-m', name: 'VLC Media Player', vendor: 'VideoLAN', category: 'media' }] }));
    if (url === '/software/catalog/cat-m/versions') return Promise.resolve(ok({ data: [] }));
    if (url === '/software/catalog/cat-m/install-methods') return Promise.resolve(ok({ data: [WINGET_METHOD] }));
    if (url.startsWith('/devices/options?'))
      return Promise.resolve(ok({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '' } }));
    return Promise.resolve(ok({ data: [] }));
  });
  return render(<DeploymentWizard initialCatalogId="cat-m" />);
}

/** Opens the advanced targets step and sets the given filter as the target. */
async function onTargetsWith(filter: FilterConditionGroup | null) {
  pending.filter = filter;
  mountWizard();
  await screen.findByRole('radio', { name: /Latest \(recommended\)/ });
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  fireEvent.click(screen.getByRole('button', { name: /Advanced/ }));
  fireEvent.click(screen.getByTestId('stub-set-filter'));
}

const posted = () => fetchMock.mock.calls.filter(([u, init]) => u === '/software/deployments' && (init as RequestInit | undefined)?.method === 'POST');

async function expectRefused(message: RegExp) {
  const next = screen.getByRole('button', { name: 'Next' });
  expect(next).not.toBeDisabled();
  fireEvent.click(next);
  expect(await screen.findByTestId('deployment-target-filter-incomplete')).toHaveTextContent(message);
  // Still on the targets step.
  expect(screen.getByTestId('stub-set-filter')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Create Deployment' })).toBeNull();
  expect(posted()).toHaveLength(0);
}

async function deployAndReadBody() {
  for (let i = 0; i < 2; i++) fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  expect(screen.queryByTestId('deployment-target-filter-incomplete')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Create Deployment' }));
  await waitFor(() => expect(posted()).toHaveLength(1));
  return JSON.parse((posted()[0]![1] as RequestInit).body as string) as Record<string, unknown>;
}

describe('DeploymentWizard — a filter target needs complete conditions (#14360)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('refuses a blank condition at Next and names it', async () => {
    await onTargetsWith({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: '' }] });
    await expectRefused(/"Hostname"/);
    // Worded for Next, not for a save.
    expect(screen.getByTestId('deployment-target-filter-incomplete')).toHaveTextContent('Finish or remove the "Hostname" condition before continuing.');
  });

  it('clears the message when the target mode changes', async () => {
    await onTargetsWith({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: '' }] });
    await expectRefused(/"Hostname"/);
    fireEvent.click(screen.getByRole('button', { name: 'Device list' }));
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    expect(screen.queryByTestId('deployment-target-filter-incomplete')).toBeNull();
  });

  it('refuses a blank condition inside a nested group and names it', async () => {
    await onTargetsWith({
      operator: 'AND',
      conditions: [
        { field: 'hostname', operator: 'contains', value: 'web' },
        { operator: 'OR', conditions: [{ field: 'osVersion', operator: 'equals', value: '  ' }] },
      ],
    });
    await expectRefused(/"OS Version"/);
  });

  it('refuses an empty nested group', async () => {
    await onTargetsWith({
      operator: 'AND',
      conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }, { operator: 'OR', conditions: [] }],
    });
    await expectRefused(/empty condition group, or remove the group, before continuing/);
  });

  it('refuses a filter with no condition', async () => {
    await onTargetsWith({ operator: 'AND', conditions: [] });
    await expectRefused(/at least one filter condition/);
  });

  it('accepts a condition whose operator takes no value', async () => {
    const filter: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'isNull', value: '' }] };
    await onTargetsWith(filter);
    expect((await deployAndReadBody()).targetFilter).toEqual(filter);
  });

  it('accepts a ready-made yes/no condition stored as the text "yes"', async () => {
    const filter: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'patches.pending', operator: 'equals', value: 'yes' }] };
    await onTargetsWith(filter);
    expect((await deployAndReadBody()).targetFilter).toEqual(filter);
  });

  it('sends a complete filter exactly as built', async () => {
    const filter: FilterConditionGroup = {
      operator: 'AND',
      conditions: [
        { field: 'hostname', operator: 'contains', value: 'web' },
        { operator: 'OR', conditions: [{ field: 'osVersion', operator: 'equals', value: '11' }] },
      ],
    };
    await onTargetsWith(filter);
    const body = await deployAndReadBody();
    expect(body.targetType).toBe('filter');
    expect(body.targetFilter).toEqual(filter);
  });
});
