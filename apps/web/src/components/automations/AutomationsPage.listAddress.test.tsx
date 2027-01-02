/** What of the address of /jobs outlives a switch of the organization, and a visit to a job. */
import '@/lib/i18n';
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/featuresStore', () => ({ useFlowsGate: () => ({ enabled: false, loaded: true }) }));

import AutomationsPage from './AutomationsPage';
import { listAddress } from '@/lib/listAddress';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { fetchWithAuth } from '../../stores/auth';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { jobRow, jobsPerson } from './jobsListTestKit';

const LIST = 'jobs.q=clean&jobs.sort=name.desc&jobs.size=25';
beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/jobs');
  useAuthStore.setState(jobsPerson());
  useOrgStore.setState({ currentOrgId: 'o1' });
  vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(JSON.stringify({
    data: [{ id: 'j1', name: 'Nightly cleanup', orgId: 'o1', enabled: true, trigger: { type: 'schedule' } }],
  })));
});
const open = async (hash: string) => {
  window.history.replaceState(null, '', `/jobs${hash}`);
  render(<AutomationsPage />);
  await jobRow('Nightly cleanup');
};
const go = (hash: string) => act(async () => {
  window.location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});

describe('a switch of the organization on /jobs', () => {
  it('keeps the tab, the search, the order and the page size, and starts at the first page', async () => {
    await open(`#scheduled&${LIST}`);
    await go(`#scheduled&${LIST}&jobs.page=1`);
    expect(orgSwitchKeptHash()).toBe(`scheduled&${LIST}`);
  });

  it.each(['runs-j1/run-1', 'runs-j1', 'convert-j1'])('drops #%s, a record of the organization before, and keeps the tab behind it', async (record) => {
    await open(`#scheduled&${LIST}`);
    await go(`#${record}&${LIST}`);
    expect(orgSwitchKeptHash()).toBe(`scheduled&${LIST}`);
  });

  it('a plain list stays one: no tab, no search, and the page size of the person', async () => {
    await open('');
    expect(orgSwitchKeptHash()).toBe('jobs.size=50');
  });
});

describe('the way back from a job', () => {
  it('leads to the tab and the filters, also from an open run history', async () => {
    await open(`#scheduled&${LIST}`);
    expect(listAddress('jobs')).toBe(`/jobs#scheduled&${LIST}`);
    await go(`#runs-j1/run-1&${LIST}`);
    expect(listAddress('jobs')).toBe(`/jobs#scheduled&${LIST}`);
  });
});
