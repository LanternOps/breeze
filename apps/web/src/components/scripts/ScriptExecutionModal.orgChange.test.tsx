import '@/lib/i18n';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ScriptExecutionModal, { type Device } from './ScriptExecutionModal';
import type { Script } from './ScriptList';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const ambient = vi.hoisted(() => ({ read: (() => null) as () => string | null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: (read: () => string | null) => { ambient.read = read; },
  getAmbientOrgId: () => ambient.read(),
  useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const PREVIEW_URL = '/scripts/group-target/preview';

const script: Script = {
  id: 'sc-1', name: 'Rotate token', language: 'powershell', category: 'Maintenance', osTypes: ['windows'],
  createdAt: '2026-08-13T00:00:00.000Z', updatedAt: '2026-08-13T00:00:00.000Z',
};
const devices: Device[] = [{ id: 'd-1', hostname: 'ws-01', os: 'windows', status: 'online', siteId: 's-1', siteName: 'HQ' }];

const respond = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const shared = { id: 'g-shared', name: 'Shared', type: 'static', deviceCount: 1 };
const listOf: Record<string, unknown[]> = {
  none: [shared, { id: 'g-a', name: 'Only in A', type: 'static', deviceCount: 1 }],
  'org-a': [shared, { id: 'g-a', name: 'Only in A', type: 'static', deviceCount: 1 }],
  'org-b': [shared],
};
/** The organization a request would carry. */
const orgOf = (url: string) => new URL(url, 'http://x').searchParams.get('orgId') ?? ambient.read() ?? 'none';

const setOrg = (currentOrgId: string | null) => act(() => { useOrgStore.setState({ currentOrgId, allOrgs: false }); });

beforeEach(() => {
  vi.clearAllMocks();
  useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false });
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const count = orgOf(url) === 'org-b' ? 7 : 1;
    if (url === '/groups/execution-verdicts') return respond({ data: [] });
    if (url === PREVIEW_URL) {
      const { target } = JSON.parse(String(init!.body)) as { target: { groupIds: string[] } };
      return respond({ data: {
        count, previewDigest: 'a'.repeat(64), maxTargets: 500, organizations: [], osTypes: [], outsideSites: 0,
        groups: target.groupIds.map((groupId) => ({ groupId, count, refused: false, execution: { source: 'members', memberCount: count } })),
      } });
    }
    if (/^\/device-groups\/[^/]+\/devices$/.test(url)) {
      return respond({ data: Array.from({ length: count }, (_, i) => ({ deviceId: `d-${i}`, hostname: `h-${i}`, status: 'online', osType: 'windows' })) });
    }
    return respond({ data: listOf[orgOf(url)] ?? [] });
  });
});

const modal = (props: Partial<Parameters<typeof ScriptExecutionModal>[0]> = {}) => (
  <ScriptExecutionModal script={script} devices={devices} isOpen onClose={vi.fn()} onExecute={vi.fn()} {...props} />
);
const tick = async (id: string) => fireEvent.click(await screen.findByTestId(`group-checkbox-${id}`));
const box = (id: string) => screen.queryByTestId(`group-checkbox-${id}`) as HTMLInputElement | null;
const execute = () => screen.getByText('Execute').closest('button') as HTMLButtonElement;
const previewCalls = () => fetchMock.mock.calls.filter(([url]) => url === PREVIEW_URL);

describe('the organization changes while the dialog is open', () => {
  it.each([['another organization is chosen', 'org-a'], ['the first one is chosen after loading', null]])(
    'clears ticks, number and confirmation when %s', async (_what, before) => {
      useOrgStore.setState({ currentOrgId: before });
      render(modal());
      fireEvent.click(screen.getByTestId('run-target-mode-groups'));
      await tick('g-shared');
      await tick('g-a');
      expect((await screen.findByTestId('group-summary')).textContent).toContain('1 unique device');
      fireEvent.click(execute());
      expect(await screen.findByTestId('group-confirm-text')).toBeTruthy();

      setOrg('org-b');

      expect(screen.queryByTestId('group-confirm-text')).toBeNull();
      expect(screen.queryByTestId('group-summary')).toBeNull();
      expect(execute().getAttribute('aria-disabled')).toBe('true');
      await waitFor(() => expect(box('g-shared')?.checked).toBe(false));
      expect(box('g-a')).toBeNull();
    });

  it('reads the members and the number again for a group that both organizations show', async () => {
    render(modal());
    fireEvent.click(screen.getByTestId('run-target-mode-groups'));
    await tick('g-shared');
    await screen.findByTestId('group-summary');
    setOrg('org-b');
    await tick('g-shared');
    await waitFor(() => expect(screen.getByTestId('group-summary').textContent).toContain('7 can run this script'));
    expect(screen.getByTestId('group-summary').textContent).toContain('7 unique device');
    expect(previewCalls()).toHaveLength(2);
  });

  it('follows the organization that the page pins', async () => {
    const { rerender } = render(modal({ orgId: 'org-a' }));
    fireEvent.click(screen.getByTestId('run-target-mode-groups'));
    await tick('g-a');
    rerender(modal({ orgId: 'org-b' }));
    await waitFor(() => expect(box('g-shared')?.checked).toBe(false));
    expect(box('g-a')).toBeNull();
    expect(execute().getAttribute('aria-disabled')).toBe('true');
  });

  it('keeps the ticks of a pinned organization when only the header changes', async () => {
    render(modal({ orgId: 'org-a' }));
    fireEvent.click(screen.getByTestId('run-target-mode-groups'));
    await tick('g-a');
    setOrg('org-b');
    expect(box('g-a')?.checked).toBe(true);
  });

  it('keeps the chosen devices, and closes the question', async () => {
    render(modal({ initialDeviceIds: ['d-1'] }));
    fireEvent.click(execute());
    expect(screen.getByTestId('device-confirm-text')).toBeTruthy();
    setOrg('org-b');
    expect(screen.queryByTestId('device-confirm-text')).toBeNull();
    expect(execute().getAttribute('aria-disabled')).toBeNull();
  });

  it('keeps the names in the answer to a run that was sent', async () => {
    const onExecute = vi.fn().mockResolvedValue({
      requestId: 'r', status: 'queued', warnings: ['note'], targets: [{ requestedDeviceId: 'd-0', admission: 'admitted', executionId: 'e-1' }],
    });
    render(modal({ onExecute }));
    fireEvent.click(screen.getByTestId('run-target-mode-groups'));
    await tick('g-shared');
    await screen.findByTestId('group-summary');
    fireEvent.click(execute());
    fireEvent.click(await screen.findByText('Confirm Execute'));
    expect(await screen.findByText('h-0')).toBeTruthy();
    setOrg('org-b');
    expect(screen.getByText('h-0')).toBeTruthy();
  });
});
