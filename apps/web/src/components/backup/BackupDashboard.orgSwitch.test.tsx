import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import BackupDashboard from './BackupDashboard';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });

const current = vi.hoisted(() => ({ orgId: 'org-1' }));
vi.mock('@/hooks/useOrgScope', () => {
  const scope = () => ({ ready: true, status: 'resolved', scope: 'org', orgId: current.orgId, org: null, error: null });
  return { useOrgScope: scope, getOrgScope: scope };
});
vi.mock('./BackupHealthOverview', () => ({ default: () => null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));

const json = (payload: unknown): Response => ({ ok: true, status: 200, statusText: '', json: async () => payload }) as unknown as Response;

describe('BackupDashboard: another organization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    current.orgId = 'org-1';
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['backup_client_encryption'] });
  });

  it.each([
    ['vault', '/backup/vault', (name: string) => ({ data: [{ id: 'v', deviceId: 'd', deviceName: name, vaultPath: 'D:', vaultType: 'local', isActive: true }] })],
    ['verification', '/backup/verifications?currentFailures=true', (name: string) => ({
      data: [{ id: 'c', deviceId: 'd', deviceName: name, verificationType: 'integrity', status: 'failed', startedAt: '2026-04-01T00:00:00Z', filesVerified: 1, filesFailed: 1 }],
    })],
    ['encryption', '/backup/encryption/keys', (name: string) => ({ data: [{ id: 'k', name, keyType: 'aes_256', isActive: true, createdAt: '2026-04-01T00:00:00Z' }] })],
  ])('shows nothing of the former one on the %s tab, also when its answer comes late', async (tab, url, rows) => {
    window.location.hash = `#${tab}`;
    const answers: ((r: Response) => void)[] = [];
    vi.mocked(fetchWithAuth).mockImplementation(async (input) => (
      String(input).startsWith(url) ? new Promise<Response>((resolve) => { answers.push(resolve); }) : json({ data: [] })
    ));
    const { rerender } = render(<BackupDashboard />);
    await waitFor(() => expect(answers).toHaveLength(1), { timeout: 10_000 });
    current.orgId = 'org-2';
    rerender(<BackupDashboard />);
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => answers[1]!(json(rows('SECOND'))));
    expect((await screen.findAllByText('SECOND')).length).toBeGreaterThan(0);
    await act(async () => answers[0]!(json(rows('FIRST'))));
    expect(screen.queryAllByText('FIRST')).toEqual([]);
    expect(screen.queryAllByText('SECOND').length).toBeGreaterThan(0);
  }, 20_000);
});
