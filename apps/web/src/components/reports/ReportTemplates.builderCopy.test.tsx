/** Templates and saved reports opened in the builder: what the copy stores, and leaving it (SF9). */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: Object.assign((selector: (s: Record<string, unknown>) => unknown) => 
    selector({ user: { permissions: [{ resource: '*', action: '*' }] } }), { getState: () => ({}) }),
}));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: () => ({ currentOrgId: 'org-1' }) }));
vi.mock('./ReportDeviceScopeField', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ReportDeviceScopeField')>()),
  ReportDeviceScopeField: () => null,
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import ReportTemplates from './ReportTemplates';

const OLD_RULES = {
  filterConditions: [{ id: 'f', logic: 'and', field: 'severity', operator: 'is', value: 'low' }],
  legacyFilters: { severity: ['low'] },
};
const saved = (config: Record<string, unknown>) => ({
  id: '5d0f4c1e-9c3b-4a7e-9c2f-1c9a6f1d2b33', name: 'Our alerts', type: 'alert_summary', schedule: 'weekly', format: 'pdf', config,
});

function mock(rows: Record<string, unknown>[]) {
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/reports/templates') return { ok: true, status: 200, json: async () => ({ data: rows, pagination: {} }) };
    if (url === '/reports' && init?.method === 'POST') return { ok: true, status: 201, json: async () => ({ data: { id: 'new' } }) };
    return { ok: true, status: 200, json: async () => ({ data: { rows: [], rowCount: 0 } }) };
  });
  render(<ReportTemplates />);
}

const openCard = async (name: string) => {
  // A saved report comes after the template whose name it has.
  const card = (await screen.findAllByText(name)).at(-1)!.closest('[data-testid^="report-template-card-"]') as HTMLElement;
  fireEvent.click(within(card).getByRole('button', { name: 'Use template' }));
  return card;
};
const created = async () => {
  fireEvent.click(await screen.findByTestId('report-builder-submit'));
  const call = () => fetchWithAuth.mock.calls.find(([u, init]) => u === '/reports' && (init as RequestInit | undefined)?.method === 'POST');
  await waitFor(() => expect(call()).toBeDefined());
  return (JSON.parse(String((call()![1] as RequestInit).body)) as { config: Record<string, unknown> }).config;
};

beforeEach(() => {
  window.history.replaceState(null, '', '/reports/templates');
  vi.clearAllMocks();
});

describe('reports made from a template', () => {
  it("the Alert Summary template stores its severity where the report reads it", async () => {
    mock([]);
    await openCard('Alert Summary Report');
    expect(await created()).toMatchObject({ filters: { severity: ['critical', 'high'] }, dateRange: { preset: expect.any(String) } });
  });

  it('a copy of a saved report without a period covers all time too, and leaves the old rules behind', async () => {
    mock([saved({ ...OLD_RULES })]);
    const card = await openCard('Our alerts');
    expect(card).toHaveTextContent('All time');
    expect(await screen.findByTestId('report-date-range-preset')).toHaveValue('all_time');
    const config = await created();
    for (const key of ['dateRange', 'filters', 'filterConditions', 'legacyFilters']) expect(config).not.toHaveProperty(key);
  });

  it("a saved report with the template's own name is copied as it is, without the template's severity", async () => {
    mock([{ ...saved({ dateRange: { preset: 'last_7_days' }, ...OLD_RULES }), name: 'Alert Summary Report' }]);
    await waitFor(() => expect(screen.queryByText(/syncing/i)).toBeNull());
    await openCard('Alert Summary Report');
    await screen.findByTestId('report-builder-submit');
    expect(screen.queryByTestId('report-fixed-filters')).toBeNull();
    expect(await created()).not.toHaveProperty('filters');
  });

  it('starts at 30 days when a copy of a report that has no period becomes an alert report', async () => {
    mock([{ ...saved({}), name: 'Our devices', type: 'device_inventory' }]);
    await openCard('Our devices');
    fireEvent.click(await screen.findByTestId('report-type-alert_summary'));
    expect(screen.getByTestId('report-date-range-preset')).toHaveValue('last_30_days');
  });

  it('a copy of a saved report keeps its period', async () => {
    mock([saved({ dateRange: { preset: 'last_90_days' } })]);
    await openCard('Our alerts');
    expect((await created()).dateRange).toEqual({ preset: 'last_90_days' });
  });
});

describe('what the templates page promises', () => {
  it('the Device Health and Alert Summary cards promise only what the report holds', async () => {
    mock([]);
    const textOf = async (id: string) => (await screen.findByTestId(`report-template-card-${id}`)).textContent;
    expect(await textOf('device_health')).toContain('Average and highest CPU, memory and disk use per device in the period.');
    expect(await textOf('alert_summary')).toContain('One row per critical or high alert in the period, with counts per severity.');
    expect(document.body).not.toHaveTextContent(/uptime|health scoring|severity trends|response workload/i);
  });

  it('the button that makes a report reads New report, and so does its dialog', async () => {
    mock([]);
    fireEvent.click(await screen.findByRole('button', { name: 'New report' }));
    expect(await screen.findByRole('heading', { name: 'New report' })).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/custom template/i);
  });
});

describe('closing the builder dialog', () => {
  it('asks first when there are unsaved edits, and not otherwise', async () => {
    mock([]);
    await openCard('Alert Summary Report');
    await screen.findByTestId('report-builder-name');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByTestId('report-builder-submit')).toBeNull();

    await openCard('Alert Summary Report');
    fireEvent.change(await screen.findByTestId('report-builder-name'), { target: { value: 'Mine' } });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    // Escape in the question closes the question only.
    fireEvent.keyDown(await screen.findByTestId('report-discard-dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('report-discard-dialog')).toBeNull());
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await screen.findByTestId('report-discard-dialog');
    expect(screen.getByTestId('report-builder-name')).toHaveValue('Mine');
    fireEvent.click(screen.getByTestId('report-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('report-builder-submit')).toBeNull());
  });
});
