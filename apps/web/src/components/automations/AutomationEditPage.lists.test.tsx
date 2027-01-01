import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { entityChoices, pickedEntity } from '../configurationPolicies/featureTabs/entityPickerTestUtils';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  getJwtClaims: () => ({ scope: 'organization', partnerId: 'p-1', orgId: 'org-1' }),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'organization', partnerId: 'p-1', orgId: 'org-1' } }),
}));
const { orgState } = vi.hoisted(() => ({
  orgState: { currentOrgId: 'org-1', allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'Acme' }] },
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (state: typeof orgState) => unknown) => (selector ? selector(orgState) : orgState),
}));

import AutomationEditPage from './AutomationEditPage';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;
const many = (kind: string, n: number) => Array.from({ length: n }, (_, i) => ({ id: `${kind}-${i + 1}`, name: `${kind} ${i + 1}`, orgId: 'org-1' }));

let rows: Record<'/scripts' | '/software/catalog', { id: string; name: string }[]>;
let single: Record<string, unknown>;
let failing: string | null;
/** Page 2 of the scripts waits for this. */
let second: Promise<void> | null;
let actions: Record<string, unknown>[];
/** Without the reads of single rows (`limit=1`), by which a walk checks itself. */
const reads = (path: string) => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith(`${path}?`) && u.includes('&limit=100'));

beforeEach(() => {
  rows = { '/scripts': many('script', 130), '/software/catalog': many('package', 130) };
  single = {};
  failing = null;
  second = null;
  actions = [{ type: 'run_script', scriptId: 'script-120' }, { type: 'deploy_software', catalogId: 'package-120' }];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://x');
    if (init?.method) return json({});
    if (url.pathname === '/automations/a1') {
      return json({
        id: 'a1', name: 'Nightly', orgId: 'org-1', trigger: { type: 'manual' }, onFailure: 'stop', actions,
        conditions: { type: 'all' }, notificationTargets: {},
      });
    }
    if (url.pathname === '/scripts' || url.pathname === '/software/catalog') {
      const page = Number(url.searchParams.get('page') ?? 1);
      const limit = Number(url.searchParams.get('limit') ?? 50);
      if (failing === url.pathname && page === 2) return json({ error: 'x' }, 500);
      const list = rows[url.pathname];
      if (second && url.pathname === '/scripts' && page === 2) await second;
      return json({ data: list.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: list.length } });
    }
    if (url.pathname in single) return json(single[url.pathname]);
    if (/^\/(scripts|software\/catalog)\//.test(url.pathname)) return json({ error: 'not found' }, 404);
    return json({ data: [], pagination: { total: 0 } });
  });
});

const script = () => screen.getByTestId('action-0-script');
const chosen = (label: string) => {
  const select = screen.getByLabelText<HTMLSelectElement>(label);
  return select.options[select.selectedIndex]?.textContent;
};
const save = async () => {
  fireEvent.change(screen.getByDisplayValue('Nightly'), { target: { value: 'Nightly 2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
  const put = () => fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
  await waitFor(() => expect(put()).toBeDefined());
  return JSON.parse(String(put()![1]!.body)) as { name: string; actions: Record<string, unknown>[] };
};

describe('AutomationEditPage script and software choices', () => {
  it('offers every script and package, and names the stored ones of a later page', async () => {
    render(<AutomationEditPage automationId="a1" />);
    await waitFor(() => expect(pickedEntity(script())).toBe('script 120'));
    await waitFor(() => expect(chosen('Software')).toBe('package 120'));
    expect(entityChoices(script())).toContain('script 130');
    for (const [path, query] of [['/scripts', '&includeContent=false'], ['/software/catalog', '']] as const) {
      expect(reads(path)).toEqual([`${path}?page=1&limit=100${query}`, `${path}?page=2&limit=100${query}`]);
    }
    for (const [url, init] of fetchMock.mock.calls) {
      if (/^\/(scripts|software)/.test(String(url))) expect(init).toHaveProperty('orgIdOverride', undefined);
    }
  });

  it('keeps a stored script and package that the list lacks, by name, through a save of another field', async () => {
    actions = [{ type: 'run_script', scriptId: 'gone-s' }, { type: 'deploy_software', catalogId: 'gone-p' }];
    single = { '/scripts/gone-s': { id: 'gone-s', name: 'Old cleanup' }, '/software/catalog/gone-p': { data: { id: 'gone-p', name: 'Old viewer' } } };
    render(<AutomationEditPage automationId="a1" />);
    await waitFor(() => expect(pickedEntity(script())).toBe('Old cleanup (not in the list)'));
    await waitFor(() => expect(chosen('Software')).toBe('Old viewer (not in the list)'));
    const body = await save();
    expect(body.name).toBe('Nightly 2');
    expect(body.actions).toEqual([
      expect.objectContaining({ type: 'run_script', scriptId: 'gone-s' }),
      expect.objectContaining({ type: 'deploy_software', catalogId: 'gone-p' }),
    ]);
  });

  it('shows the id of one whose name cannot be read, and of a channel', async () => {
    actions = [{ type: 'run_script', scriptId: 'gone-s' }, { type: 'send_notification', notificationChannelId: 'gone-c' }];
    render(<AutomationEditPage automationId="a1" />);
    await waitFor(() => expect(pickedEntity(script())).toBe('gone-s (not in the list)'));
    await waitFor(() => expect(chosen('Notification Channel')).toBe('gone-c (not in the list)'));
    const body = await save();
    expect(body.actions).toEqual([
      expect.objectContaining({ scriptId: 'gone-s' }),
      expect.objectContaining({ notificationChannelId: 'gone-c' }),
    ]);
  });

  it('says that the scripts could not all be read, claims nothing about the stored one, and Retry reads them', async () => {
    failing = '/scripts';
    render(<AutomationEditPage automationId="a1" />);
    expect(await screen.findByTestId('automation-scripts-failed')).toBeInTheDocument();
    expect(pickedEntity(script())).toBe('script-120');
    // What was read is offered, and is not called everything.
    expect(entityChoices(script())).toContain('script 100');
    expect(screen.getByTestId('automation-scripts-failed')).toHaveTextContent('100 of 130');
    failing = null;
    fireEvent.click(screen.getByTestId('automation-scripts-retry'));
    await waitFor(() => expect(pickedEntity(script())).toBe('script 120'));
    expect(screen.queryByTestId('automation-scripts-failed')).toBeNull();
  });

  it('offers the scripts of each page as it arrives, and says that more are being read', async () => {
    let open!: () => void;
    second = new Promise((resolve) => { open = resolve; });
    render(<AutomationEditPage automationId="a1" />);
    expect(await screen.findByTestId('automation-scripts-reading')).toHaveTextContent('100 of 130');
    expect(entityChoices(script())).toContain('script 100');
    // Nothing is claimed about the stored one while its page is still to come.
    expect(pickedEntity(script())).toBe('script-120');
    await act(async () => { open(); });
    await waitFor(() => expect(pickedEntity(script())).toBe('script 120'));
    expect(screen.queryByTestId('automation-scripts-reading')).toBeNull();
  });

  it('says so when the list of scripts is cut', async () => {
    rows['/scripts'] = many('script', 10_050);
    actions = [{ type: 'run_script', scriptId: 'script-10040' }];
    render(<AutomationEditPage automationId="a1" />);
    expect(await screen.findByTestId('automation-scripts-truncated', {}, { timeout: 20_000 })).toHaveTextContent('10000');
  }, 30_000);
});
