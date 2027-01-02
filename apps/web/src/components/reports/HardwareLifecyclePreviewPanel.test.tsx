import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('./ReportBuilder', () => ({ default: () => <div data-testid="report-builder-stub" /> }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import HardwareLifecyclePreviewPanel from './HardwareLifecyclePreviewPanel';
import ReportEditPage from './ReportEditPage';

const storageRow = {
  volumeId: 'vol-1',
  deviceId: 'dev-1',
  deviceName: 'SRV-FILE01',
  site: 'Site A',
  mountPoint: 'D:',
  totalBytes: 2 ** 41,
  inUseBytes: 2 ** 40 * 1.8,
  paceBytesPerDay: 4 * 2 ** 30,
  projectedFullOn: '2027-01-14',
  needBytes1y: 2 ** 41,
  needBytes3y: 2 ** 42,
  estimated: false,
};
const storage = {
  forecastsComputedFor: '2026-12-03',
  within90: [storageRow],
  within180: [],
  fastestGrowers: [],
  totals: { within90: 1, within180: 0, fastestGrowers: 0 },
  gatheringCount: 0,
};
const baseSummary = {
  generatedAt: '2026-12-04T05:00:00.000Z',
  computers: { total: 1, byReplacement: { supported: 1 } },
  otherEquipmentCount: 0,
  recommendations: [],
};
const result = (summary: Record<string, unknown>, rows: unknown[] = [{ id: 'a' }]) => ({
  type: 'hardware_lifecycle',
  format: 'pdf',
  generatedAt: '2026-12-04T05:00:00.000Z',
  data: { rows, rowCount: rows.length, summary },
});
const ok = (body: unknown) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
const config = { replaceAgeYears: 5 };
const run = () => userEvent.setup().click(screen.getByTestId('hardware-lifecycle-preview-run'));

describe('HardwareLifecyclePreviewPanel (#13179)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('generates nothing until asked, then posts the report config under its own org', async () => {
    fetchWithAuth.mockImplementation(() => ok(result(baseSummary)));
    render(<HardwareLifecyclePreviewPanel orgId="org-7" config={config} />);
    expect(fetchWithAuth).not.toHaveBeenCalled();
    await run();
    await screen.findByTestId('lifecycle-summary');
    const [url, init] = fetchWithAuth.mock.calls[0]!;
    expect(url).toBe('/reports/generate');
    expect(JSON.parse((init as { body: string }).body)).toMatchObject({
      type: 'hardware_lifecycle',
      orgId: 'org-7',
      config,
    });
  });

  it('shows the Storage block when the result carries storage', async () => {
    fetchWithAuth.mockImplementation(() => ok(result({ ...baseSummary, storage })));
    render(<HardwareLifecyclePreviewPanel orgId="org-7" config={config} />);
    await run();
    expect(await screen.findAllByTestId('lifecycle-storage-row')).toHaveLength(1);
  });

  it('shows none of the Storage block when the result has no storage', async () => {
    fetchWithAuth.mockImplementation(() => ok(result(baseSummary)));
    render(<HardwareLifecyclePreviewPanel orgId="org-7" config={config} />);
    await run();
    await screen.findByTestId('lifecycle-summary');
    expect(screen.queryByTestId('lifecycle-storage')).toBeNull();
  });

  it('shows an inline error when generation fails', async () => {
    fetchWithAuth.mockImplementation(() => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) }));
    render(<HardwareLifecyclePreviewPanel orgId="org-7" config={config} />);
    await run();
    await waitFor(() => expect(screen.getByTestId('hardware-lifecycle-preview-error')).toBeInTheDocument());
    expect(screen.queryByTestId('lifecycle-summary')).toBeNull();
  });

  it('shows an empty state, not tiles of zeros, when there is no equipment', async () => {
    fetchWithAuth.mockImplementation(() =>
      ok(result({ ...baseSummary, computers: { total: 0, byReplacement: {} } }, [])));
    render(<HardwareLifecyclePreviewPanel orgId="org-7" config={config} />);
    await run();
    expect(await screen.findByTestId('hardware-lifecycle-preview-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('lifecycle-summary')).toBeNull();
  });

  it('clears a previous result when a re-run fails, and the error when a later run succeeds', async () => {
    fetchWithAuth.mockImplementationOnce(() => ok(result(baseSummary)));
    render(<HardwareLifecyclePreviewPanel orgId="org-7" config={config} />);
    const user = userEvent.setup();
    await user.click(screen.getByTestId('hardware-lifecycle-preview-run'));
    await screen.findByTestId('lifecycle-summary');

    fetchWithAuth.mockImplementationOnce(() => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) }));
    await user.click(screen.getByTestId('hardware-lifecycle-preview-run'));
    expect(await screen.findByTestId('hardware-lifecycle-preview-error')).toHaveTextContent('Could not generate the preview.');
    expect(screen.queryByTestId('lifecycle-summary')).toBeNull();

    fetchWithAuth.mockImplementationOnce(() => ok(result(baseSummary)));
    await user.click(screen.getByTestId('hardware-lifecycle-preview-run'));
    await screen.findByTestId('lifecycle-summary');
    expect(screen.queryByTestId('hardware-lifecycle-preview-error')).toBeNull();
    expect(screen.getByTestId('hardware-lifecycle-preview-run')).not.toBeDisabled();
  });

  it('treats a 200 that is not a report result as an error, not as an empty fleet', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuth.mockImplementation(() => ok({ error: 'nope' }));
    render(<HardwareLifecyclePreviewPanel orgId="org-7" config={config} />);
    await run();
    expect(await screen.findByTestId('hardware-lifecycle-preview-error')).toHaveTextContent('Could not generate the preview.');
    expect(screen.queryByTestId('hardware-lifecycle-preview-empty')).toBeNull();
    spy.mockRestore();
  });

  it('shows the translated message, not a raw network error', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuth.mockImplementation(() => Promise.reject(new TypeError('Failed to fetch')));
    render(<HardwareLifecyclePreviewPanel orgId="org-7" config={config} />);
    await run();
    const alert = await screen.findByTestId('hardware-lifecycle-preview-error');
    expect(alert).toHaveTextContent('Could not generate the preview.');
    expect(alert).not.toHaveTextContent('Failed to fetch');
    spy.mockRestore();
  });

  it('omits orgId for a partner-owned report', async () => {
    fetchWithAuth.mockImplementation(() => ok(result(baseSummary)));
    render(<HardwareLifecyclePreviewPanel orgId={null} config={config} />);
    await run();
    await screen.findByTestId('lifecycle-summary');
    const body = JSON.parse((fetchWithAuth.mock.calls[0]![1] as { body: string }).body);
    expect(body).not.toHaveProperty('orgId');
  });

  it('does not show the empty state when only other equipment is present', async () => {
    fetchWithAuth.mockImplementation(() =>
      ok(result({ ...baseSummary, computers: { total: 0, byReplacement: {} }, otherEquipmentCount: 2 }, [])));
    render(<HardwareLifecyclePreviewPanel orgId="org-7" config={config} />);
    await run();
    await screen.findByTestId('lifecycle-summary');
    expect(screen.queryByTestId('hardware-lifecycle-preview-empty')).toBeNull();
  });

  it('disables the button while loading', async () => {
    let resolve!: (v: unknown) => void;
    fetchWithAuth.mockImplementation(() => new Promise((r) => { resolve = r; }));
    render(<HardwareLifecyclePreviewPanel orgId="org-7" config={config} />);
    await run();
    expect(screen.getByTestId('hardware-lifecycle-preview-run')).toBeDisabled();
    resolve({ ok: true, json: () => Promise.resolve(result(baseSummary)) });
    await screen.findByTestId('lifecycle-summary');
  });
});

describe('ReportEditPage lifecycle preview mount (#13179)', () => {
  const mk = (type: string) => ({
    id: 'report-1', name: 'R', orgId: 'org-7', type, schedule: 'one_time', format: 'pdf',
    config: {}, lastGeneratedAt: null, createdAt: '2026-09-28T00:00:00.000Z', updatedAt: '2026-09-28T00:00:00.000Z',
  });
  const mount = (type: string) => {
    fetchWithAuth.mockImplementation((url: string) =>
      url === '/reports/report-1' ? ok(mk(type)) : Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) }));
    render(<ReportEditPage reportId="report-1" />);
  };
  beforeEach(() => vi.clearAllMocks());

  it('shows for hardware_lifecycle', async () => {
    mount('hardware_lifecycle');
    expect(await screen.findByTestId('hardware-lifecycle-preview-run')).toBeInTheDocument();
  });

  it('posts the saved config merged with the lifecycle options form', async () => {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/reports/report-1') return ok({ ...mk('hardware_lifecycle'), config: { replaceAgeYears: 7, sites: ['site-a'] } });
      if (url === '/reports/generate') return ok(result(baseSummary));
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    });
    render(<ReportEditPage reportId="report-1" />);
    await userEvent.setup().click(await screen.findByTestId('hardware-lifecycle-preview-run'));
    await screen.findByTestId('lifecycle-summary');
    const call = fetchWithAuth.mock.calls.find(([u]) => u === '/reports/generate')!;
    const body = JSON.parse((call[1] as { body: string }).body);
    expect(body).toMatchObject({ type: 'hardware_lifecycle', orgId: 'org-7', config: { replaceAgeYears: 7, sites: ['site-a'] } });
  });

  it('does not show for backup_status', async () => {
    mount('backup_status');
    await screen.findByTestId('backup-status-preview-run');
    expect(screen.queryByTestId('hardware-lifecycle-preview-run')).toBeNull();
  });
});
