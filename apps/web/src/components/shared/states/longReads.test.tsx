/** Loaders that ask for many pages one after the other: the usual 30 seconds are for one request. */
import '@/lib/i18n';
import { act, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('@/hooks/useOrgScope', () => {
  const scope = { ready: true, status: 'resolved', scope: 'org', orgId: 'o1', org: null, error: null };
  return { useOrgScope: () => scope, getOrgScope: () => scope, orgScopeKey: () => 'org:o1' };
});
import { useCisBaselines } from '@/components/cisHardening/useCisList';
import { ScriptBundleExportModal } from '@/components/scripts/ScriptBundleImport';
import AdminAuditDetailsDrawer from '@/components/security/AdminAuditDetailsDrawer';
import { usePromotedIncidents } from '@/components/security/edr/usePromotedIncidents';

beforeEach(() => {
  fetchWithAuth.mockReset();
  vi.useFakeTimers();
});
afterEach(() => { vi.useRealTimers(); });

/** Each page takes 20 seconds, or `seconds`, and holds `rows`; the last one only the first of them. */
const serve = (pages: number, rows: unknown[], total: number, seconds = 20) => {
  let asked = 0;
  fetchWithAuth.mockImplementation((_url: string, init?: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
    const last = ++asked >= pages;
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    setTimeout(() => resolve({
      ok: true, status: 200, json: async () => ({ data: last ? rows.slice(0, 1) : rows, pagination: { total, totalPages: pages, limit: rows.length, offset: 0 } }),
    }), seconds * 1000);
  }));
};
const pass = (seconds: number) => act(async () => { await vi.advanceTimersByTimeAsync(seconds * 1000); });
const none = () => {};

it('every CIS baseline', async () => {
  serve(2, [{ id: 'b1' }], 2);
  const { result } = renderHook(() => useCisBaselines(0));
  await pass(41);
  expect(result.current.data).toHaveLength(2);
});

it('the administrators of a device', async () => {
  serve(2, [], 2);
  render(<AdminAuditDetailsDrawer device={{ id: 'd1', hostname: 'pc-1', displayName: null, orgId: 'o1' }} hasReport onClose={none} />);
  await pass(41);
  expect(screen.getByTestId('admin-audit-details-left-out')).toBeInTheDocument();
});

it('every script, for the export', async () => {
  serve(5, Array.from({ length: 100 }, (_, i) => ({ id: `s${i}`, name: `Script ${i}` })), 401);
  render(<ScriptBundleExportModal isOpen onClose={none} />);
  await pass(101);
  expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  expect(screen.getAllByText('Script 1').length).toBeGreaterThan(0);
});

it('the incidents of findings', async () => {
  const incident = { id: 'i1', orgId: 'o1', sourceType: 's1_threat', sourceRef: 'ref-1', deviceId: 'd1' };
  serve(2, Array.from({ length: 250 }, () => incident), 251, 12);
  // Two pages of incidents, then the findings.
  const findings = [{ id: 'f1', ref: 'ref-1', orgId: 'o1', deviceId: 'd1', at: null }] as never;
  const { result } = renderHook(() => usePromotedIncidents('s1_threat', findings));
  await pass(59);
  expect(result.current.incidentOf('f1')).not.toBeNull();
});
