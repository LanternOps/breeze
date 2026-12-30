import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const state = vi.hoisted(() => ({ user: { permissions: [{ resource: '*', action: '*' }] } }));
vi.mock('../../stores/auth', () => {
  return {
    fetchWithAuth: vi.fn(),
    registerOrgIdProvider: vi.fn(),
    useAuthStore: Object.assign((selector: (s: unknown) => unknown) => selector(state), { getState: () => state }),
  };
});
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import ReportEditPage from './ReportEditPage';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';

const REPORT_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = '22222222-2222-4222-8222-222222222222';
const run = (id: string, over = {}) => ({
  id, reportId: REPORT_ID, status: 'completed', startedAt: '2026-03-01T09:00:00Z', completedAt: '2026-03-01T09:01:00Z', errorMessage: null, createdAt: '2026-03-01T09:00:00Z', ...over,
});
let runs: unknown[];
const request = vi.mocked(fetchWithAuth);
const answer = (payload: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(payload) }) as unknown as Response;
const sent = (method: string, url: string) => request.mock.calls.filter(([u, init]) => u === url && (init as RequestInit | undefined)?.method === method);

beforeEach(() => {
  vi.clearAllMocks();
  state.user.permissions = [{ resource: '*', action: '*' }];
  runs = [run(RUN_ID), run('33333333-3333-4333-8333-333333333333', { status: 'failed', completedAt: null, errorMessage: 'Too many rows' })];
  request.mockImplementation(async (url) =>
    answer(url === `/reports/${REPORT_ID}`
      ? { id: REPORT_ID, name: 'Fleet', type: 'device_inventory', schedule: 'weekly', format: 'pdf', config: {}, orgId: 'org-1', partnerId: null, portalSelfService: false, recentRuns: runs }
      : { data: [] }));
});

describe('the page of a report', () => {
  it('shows its last runs, each with a way to it', async () => {
    render(<ReportEditPage reportId={REPORT_ID} />);
    const card = await screen.findByTestId('report-recent-runs');
    expect(within(card).getByText('Too many rows')).toBeInTheDocument();
    expect(within(card).getByTestId(`report-recent-run-${RUN_ID}`).querySelector('a')).toHaveAttribute('href', `/reports#run/${REPORT_ID}/${RUN_ID}`);
  });

  it('generates the report and shows the new run without losing what was typed', async () => {
    render(<ReportEditPage reportId={REPORT_ID} />);
    const user = userEvent.setup();
    await user.type(await screen.findByTestId('report-builder-name'), ' draft');
    runs = [run('44444444-4444-4444-8444-444444444444'), ...runs];
    await user.click(screen.getByTestId('report-edit-generate'));
    expect(sent('POST', `/reports/${REPORT_ID}/generate`)).toHaveLength(1);
    expect(await screen.findByTestId('report-recent-run-44444444-4444-4444-8444-444444444444')).toBeInTheDocument();
    expect(screen.getByTestId('report-builder-name')).toHaveValue('Fleet draft');
  });

  it('says why it cannot be saved without the permission', async () => {
    state.user.permissions = [{ resource: 'reports', action: 'read' }];
    render(<ReportEditPage reportId={REPORT_ID} />);
    expect(await screen.findByTestId('report-builder-blocked')).toHaveTextContent("Your role doesn't have the permission");
    expect(screen.getByTestId('report-builder-submit')).toBeDisabled();
  });

  it('deletes the report after a question and goes back to the list', async () => {
    render(<ReportEditPage reportId={REPORT_ID} />);
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('report-edit-more'));
    await user.click(screen.getByTestId(`report-delete-${REPORT_ID}`));
    await user.click(await screen.findByTestId('report-delete-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/reports'));
    expect(sent('DELETE', `/reports/${REPORT_ID}`)).toHaveLength(1);
  });
});

describe('saving a stored report', () => {
  const serveReport = (over: Record<string, unknown>, put: () => Promise<Response> = async () => answer({})) =>
    request.mockImplementation(async (url, init) => {
      if (init?.method === 'PUT') return put();
      return answer(url === `/reports/${REPORT_ID}`
        ? { id: REPORT_ID, name: 'Fleet', type: 'device_inventory', schedule: 'monthly', format: 'pdf', config: {}, orgId: 'org-1', partnerId: null, portalSelfService: false, recentRuns: [], ...over }
        : { data: [] });
    });

  it.each([[31, 'Last day of the month', '31'], ['31', 'Last day of the month', '31'], [15, '15', '15']])(
    'keeps the stored day %j', async (date, shown, saved) => {
      serveReport({ config: { schedule: { time: '08:00', date } } });
      render(<ReportEditPage reportId={REPORT_ID} />);
      expect(await screen.findByLabelText('Day of month')).toHaveDisplayValue(shown);
      await userEvent.setup().click(screen.getByTestId('report-builder-submit'));
      await waitFor(() => expect(sent('PUT', `/reports/${REPORT_ID}`)).toHaveLength(1));
      expect(JSON.parse(String(sent('PUT', `/reports/${REPORT_ID}`)[0]![1]!.body)).config.schedule).toMatchObject({ time: '08:00', date: saved });
    });

  it('the options above the form cannot change while it is saved', async () => {
    serveReport({ type: 'security_compliance_posture' }, () => new Promise(() => {}));
    render(<ReportEditPage reportId={REPORT_ID} />);
    const option = await screen.findByTestId('posture-backup-required');
    expect(option).toBeEnabled();
    await userEvent.setup().click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(option).toBeDisabled());
  });

  it('a refused Generate now is one message in the language of the person', async () => {
    serveReport({});
    const serve = request.getMockImplementation()!;
    request.mockImplementation(async (url, init) => String(url).endsWith(`${REPORT_ID}/generate`)
      ? ({ ok: false, status: 403, json: () => Promise.resolve({ error: 'Access to report scope denied' }) }) as unknown as Response
      : serve(url, init));
    render(<ReportEditPage reportId={REPORT_ID} />);
    await userEvent.setup().click(await screen.findByTestId('report-edit-generate'));
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: "Your access doesn't cover everything in this report." }));
  });
});
