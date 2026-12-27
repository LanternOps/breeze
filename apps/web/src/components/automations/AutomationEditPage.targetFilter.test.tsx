/**
 * #14360: an automation's advanced (filter) target must have complete
 * conditions before it is saved. A refused save names the condition and sends
 * nothing; a stored filter left exactly as it was opened still saves.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeploymentTargetConfig, FilterConditionGroup } from '@breeze/shared';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
// jsdom draws no layout: record the scroll the form asks for.
const scrollWithinNearest = vi.hoisted(() => vi.fn<typeof import('@/lib/scrollWithin').scrollWithinNearest>(() => true));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));
vi.mock('@/lib/authScope', async () => {
  const actual = await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope');
  return { ...actual, getJwtClaims: () => ({ scope: 'organization', partnerId: null, orgId: ORG }), useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'organization', partnerId: null, orgId: ORG } }) };
});
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: ORG, allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: ORG, name: 'Acme' }] };
  return { useOrgStore: (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state) };
});

// The selector hands the form a target exactly as a person built it.
const pending = vi.hoisted(() => ({ filter: null as FilterConditionGroup | null }));
vi.mock('../filters/DeviceTargetSelector', () => ({
  DeviceTargetSelector: ({ onChange }: { onChange: (v: DeploymentTargetConfig) => void }) => (
    <button type="button" data-testid="stub-set-filter" onClick={() => onChange({ type: 'filter', filter: pending.filter ?? undefined })}>
      set filter
    </button>
  ),
}));

import AutomationEditPage from './AutomationEditPage';
import { fetchWithAuth } from '../../stores/auth';

const ORG = vi.hoisted(() => '22222222-2222-4222-8222-222222222222');
const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: 'x', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const BLANK: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: '' }] };

/** Keys in the order Postgres jsonb returns them (shorter first, then bytewise), as a stored row comes back. */
function jsonbOrder<T>(value: T): T {
  if (Array.isArray(value)) return value.map(jsonbOrder) as T;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(keys.map((k) => [k, jsonbOrder((value as Record<string, unknown>)[k])])) as T;
  }
  return value;
}

const automation = (conditions: unknown) => ({
  id: 'automation-1',
  orgId: ORG,
  partnerId: null,
  name: 'Tidy up',
  trigger: { type: 'manual' },
  conditions,
  actions: [{ type: 'run_script', scriptId: 's1' }],
  onFailure: 'stop',
  notificationTargets: { channelIds: [] },
  managedByAgentId: null,
});

function mockEndpoints(row: unknown) {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url === '/automations/automation-1' && init?.method === 'PUT') return Promise.resolve(json({}));
    if (url === '/automations/automation-1') return Promise.resolve(json({ automation: row }));
    return Promise.resolve(json({ data: [] }));
  });
}

const puts = () => fetchMock.mock.calls.filter(([u, init]) => u === '/automations/automation-1' && (init as RequestInit | undefined)?.method === 'PUT');
const putBody = () => JSON.parse((puts()[0]![1] as RequestInit).body as string) as Record<string, unknown>;

async function openWithFilter(filter: FilterConditionGroup | null, stored: unknown = { type: 'all' }) {
  pending.filter = filter;
  mockEndpoints(automation(stored));
  render(<AutomationEditPage automationId="automation-1" />);
  fireEvent.click(await screen.findByTestId('stub-set-filter'));
}

async function expectRefused(message: RegExp) {
  const save = screen.getByRole('button', { name: /Save Changes/i });
  expect(save).not.toBeDisabled();
  fireEvent.click(save);
  expect(await screen.findByTestId('automation-target-filter-incomplete')).toHaveTextContent(message);
  await new Promise((r) => setTimeout(r, 0));
  expect(puts()).toHaveLength(0);
}

async function saveAndReadBody() {
  fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(screen.queryByTestId('automation-target-filter-incomplete')).toBeNull();
  return putBody();
}

beforeEach(() => {
  fetchMock.mockReset();
  scrollWithinNearest.mockClear();
});

describe('AutomationEditPage — a filter target needs complete conditions (#14360)', () => {
  it('refuses a blank condition and names it', async () => {
    await openWithFilter(BLANK);
    await expectRefused(/"Hostname"/);
  });

  it('brings the message into view and moves focus to it, which is far from Save', async () => {
    await openWithFilter(BLANK);
    // Nothing is scrolled or focused before a refusal.
    expect(scrollWithinNearest).not.toHaveBeenCalled();
    await expectRefused(/"Hostname"/);
    const message = screen.getByTestId('automation-target-filter-incomplete');
    await waitFor(() => expect(document.activeElement).toBe(message));
    expect(scrollWithinNearest).toHaveBeenCalledWith(message, { block: 'center' });
    // A second refused Save, with the same message, does it again.
    (document.activeElement as HTMLElement).blur();
    scrollWithinNearest.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('automation-target-filter-incomplete')));
    expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
  });

  it('refuses a blank condition inside a nested group and names it', async () => {
    await openWithFilter({
      operator: 'AND',
      conditions: [
        { field: 'hostname', operator: 'contains', value: 'web' },
        { operator: 'OR', conditions: [{ field: 'osVersion', operator: 'equals', value: '' }] },
      ],
    });
    await expectRefused(/"OS Version"/);
  });

  it('refuses an empty nested group', async () => {
    await openWithFilter({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }, { operator: 'AND', conditions: [] }] });
    await expectRefused(/empty condition group/);
  });

  it('accepts a condition whose operator takes no value', async () => {
    const filter: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'isNotNull', value: '' }] };
    await openWithFilter(filter);
    expect((await saveAndReadBody()).conditions).toEqual({ type: 'filter', filter });
  });

  it('accepts a ready-made yes/no condition stored as the text "yes"', async () => {
    const filter: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'system.rebootRequired', operator: 'equals', value: 'yes' }] };
    await openWithFilter(filter);
    expect((await saveAndReadBody()).conditions).toEqual({ type: 'filter', filter });
  });

  it('sends a complete filter exactly as built', async () => {
    const filter: FilterConditionGroup = {
      operator: 'OR',
      conditions: [
        { field: 'hostname', operator: 'startsWith', value: 'web' },
        { operator: 'AND', conditions: [{ field: 'osVersion', operator: 'equals', value: '11' }] },
      ],
    };
    await openWithFilter(filter);
    expect((await saveAndReadBody()).conditions).toEqual({ type: 'filter', filter });
  });

  it('saves a stored automation whose blank filter is left as it was opened', async () => {
    pending.filter = null;
    // As the API returns it: the jsonb column reorders keys ({ field, value, operator }).
    mockEndpoints(automation(jsonbOrder({ type: 'filter', filter: BLANK })));
    render(<AutomationEditPage automationId="automation-1" />);
    const name = await screen.findByDisplayValue('Tidy up');
    fireEvent.change(name, { target: { value: 'Tidy up again' } });
    const body = await saveAndReadBody();
    expect(body.name).toBe('Tidy up again');
    expect(body.conditions).toEqual({ type: 'filter', filter: BLANK });
  });

  it('refuses a stored automation once its blank filter is edited into another incomplete one', async () => {
    await openWithFilter(
      { operator: 'AND', conditions: [{ field: 'osVersion', operator: 'contains', value: '' }] },
      { type: 'filter', filter: BLANK },
    );
    await expectRefused(/"OS Version"/);
  });
});
