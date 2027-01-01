/** Cancel, Back, the breadcrumb and a save lead to the jobs as the person left them. */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import AutomationEditPage from './AutomationEditPage';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { jobsPerson } from './jobsListTestKit';

const LIST = 'scheduled&jobs.q=clean&jobs.sort=name.desc&jobs.page=2';
const JOB = {
  id: 'j1', orgId: 'o1', name: 'Nightly cleanup', trigger: { type: 'manual' }, conditions: { type: 'all' },
  onFailure: 'stop', actions: [{ type: 'run_script', scriptId: 's1' }],
};
beforeEach(() => {
  useAuthStore.setState(jobsPerson());
  useOrgStore.setState({ currentOrgId: 'o1', organizations: [{ id: 'o1', name: 'Contoso' }] as never });
  window.sessionStorage.setItem('breeze.list.jobs', JSON.stringify({ userId: 'u1', orgId: 'o1', hash: LIST }));
  vi.mocked(navigateTo).mockReset();
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => new Response(JSON.stringify(
    url === '/automations/j1' ? (init?.method ? JOB : { automation: JOB })
      : String(url).startsWith('/scripts') ? { data: [{ id: 's1', name: 'Clean' }], pagination: { total: 1 } } : { data: [] },
  )));
});

it('the links lead to the tab, filter, order and page of before', async () => {
  render(<AutomationEditPage automationId="j1" />);
  await screen.findByDisplayValue('Nightly cleanup');
  for (const name of ['Cancel', 'Back to Jobs', 'Jobs']) expect(screen.getByRole('link', { name })).toHaveAttribute('href', `/jobs#${LIST}`);
});

it('so does a save', async () => {
  render(<AutomationEditPage automationId="j1" />);
  await screen.findByDisplayValue('Nightly cleanup');
  fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
  await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(`/jobs#${LIST}`));
});
