import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../hooks/useDeviceOptions', () => ({ useDeviceOptions: () => ({ options: [], state: 'ready' }) }));

import { useOrgStore } from '../../stores/orgStore';
import { RunFilterBar } from './RunFilterBar';

const [ONE, TWO, WIDE] = ['a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000003'];
const agents = [{ id: ONE, name: 'Triage', orgId: 'org-1' }, { id: TWO, name: 'Triage', orgId: 'org-2' }, { id: WIDE, name: 'Triage', orgId: null }];
const view = (all: boolean) => useOrgStore.setState({
  organizations: [{ id: 'org-1', name: 'Northwind' }, { id: 'org-2', name: 'Contoso' }] as never, organizationsLoaded: true,
  allOrgs: all, currentOrgId: all ? null : 'org-1', error: null,
});
const before = useOrgStore.getState();
beforeEach(() => window.history.replaceState(null, '', '/ai-agents/runs'));
afterEach(() => useOrgStore.setState(before, true));

const show = () => render(
  <RunFilterBar
    state={{
      filter: { operator: 'AND', conditions: [{ field: 'agentId', operator: 'equals', value: TWO }] },
      setFilter: () => {}, search: '', setSearch: () => {}, clearFilters: () => {}, unreadable: false, unreadableFilter: null,
    } as never}
    supports={() => ({ ok: true })}
    agents={agents}
    agentsLoaded
    agentName={undefined}
  />,
);
const choices = () => {
  fireEvent.click(screen.getByTestId('runs-filter-chip-agentId'));
  return within(screen.getByTestId('runs-list-filter-agent')).getAllByRole('option').map((option) => option.textContent);
};

describe('the choice of the agent for AI runs', () => {
  it('names the customer behind each agent, and in the filter that is set', () => {
    view(true);
    show();
    expect(screen.getByTestId('runs-filter-chip-agentId')).toHaveTextContent('Triage · Contoso');
    expect(choices()).toEqual(['Triage · Northwind', 'Triage · Contoso', 'Triage · All organizations']);
  });

  it('holds the names alone with one organization', () => {
    view(false);
    show();
    expect(screen.getByTestId('runs-filter-chip-agentId')).not.toHaveTextContent('Contoso');
    expect(choices()).toEqual(['Triage', 'Triage', 'Triage']);
  });
});
