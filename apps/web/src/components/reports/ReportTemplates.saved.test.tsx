import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => {
  const state = { user: { permissions: [{ resource: '*', action: '*' }] } };
  return {
    fetchWithAuth,
    registerOrgIdProvider: vi.fn(),
    useAuthStore: Object.assign((selector: (s: unknown) => unknown) => selector(state), { getState: () => state }),
  };
});
vi.mock('../../stores/orgStore', () => ({ useOrgStore: () => ({ currentOrgId: 'org-1' }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import ReportTemplates from './ReportTemplates';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';

const saved = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: `Saved ${id}`, type: 'hardware_lifecycle', schedule: 'weekly', format: 'pdf', orgId: 'org-1', portalSelfService: false, seriesId: null, config: {}, ...over,
});
const ok = (payload: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(payload) });
function serve(pages: Record<string, unknown>[][], total = pages.flat().length) {
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/reports/templates')) {
      const page = Number(new URL(url, 'http://x').searchParams.get('page') ?? 1);
      return ok({ data: pages[page - 1] ?? [], pagination: { page, limit: 50, total } });
    }
    return ok(init?.method === 'POST' ? { id: 'new-1' } : { data: [] });
  });
}
const created = () => {
  const call = fetchWithAuth.mock.calls.find(([url, init]) => url === '/reports' && init?.method === 'POST');
  return call && JSON.parse(call[1].body as string);
};

beforeEach(() => {
  window.history.replaceState(null, '', '/reports/templates');
  vi.clearAllMocks();
});

describe('the saved reports on the templates page', () => {
  it('a report saved under the name of a template stands beside it, not in its place', async () => {
    serve([[saved('s1', { name: 'Hardware Lifecycle Report' })]]);
    render(<ReportTemplates />);
    const section = await screen.findByTestId('report-template-group-saved');
    expect(within(section).getByTestId('report-template-card-s1')).toBeInTheDocument();
    expect(within(screen.getByTestId('report-template-group-general')).getByTestId('report-template-card-hardware_lifecycle')).toBeInTheDocument();
  });

  it('says how many of how many are shown, and loads the others', async () => {
    serve([[saved('s1')], [saved('s2')]], 2);
    render(<ReportTemplates />);
    expect(await screen.findByTestId('report-templates-cut')).toHaveTextContent('Showing 1 of 2');
    fireEvent.click(screen.getByTestId('report-templates-cut-more'));
    expect(await screen.findByTestId('report-template-card-s2')).toBeInTheDocument();
    expect(screen.queryByTestId('report-templates-cut')).toBeNull();
  });

  it('a copy has the options the report was saved with, also those the dialog does not show', async () => {
    serve([[saved('s1', { config: { replaceAgeYears: 7, minimumSpend: 3, sites: ['site-1'], emailRecipients: ['a@example.com'], schedule: { time: '09:00' } } })]]);
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-template-use-s1'));
    expect(await screen.findByTestId('lifecycle-replace-age-years')).toHaveValue(7);
    fireEvent.click(screen.getByTestId('lifecycle-create-report'));
    await waitFor(() => expect(created()).toBeDefined());
    expect(created().config).toMatchObject({ replaceAgeYears: 7, minimumSpend: 3, sites: ['site-1'] });
    // Who received the other report is not copied.
    expect(created().config).not.toHaveProperty('emailRecipients');
    expect(created().config).not.toHaveProperty('schedule');
  });

  it('a copy for another organization leaves the sites of the first one behind', async () => {
    serve([[saved('s1', { orgId: 'org-2', config: { replaceAgeYears: 7, sites: ['site-1'] } })]]);
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-template-use-s1'));
    fireEvent.click(await screen.findByTestId('lifecycle-create-report'));
    await waitFor(() => expect(created()).toBeDefined());
    expect(created().config).toMatchObject({ replaceAgeYears: 7 });
    expect(created().config).not.toHaveProperty('sites');
  });

  it('a ticked option that is taken back is not copied from the saved report', async () => {
    serve([[saved('s1', { type: 'ticket_sla_performance', config: { includeSubjects: true, builderType: 'devices' } })]]);
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-template-use-s1'));
    const box = await screen.findByRole('checkbox', { name: /subject/i });
    expect(box).toBeChecked();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Create report' }));
    await waitFor(() => expect(created()).toBeDefined());
    expect(created().config).not.toHaveProperty('includeSubjects');
    // What the old builder left on a report is no option of this type.
    expect(created().config).not.toHaveProperty('builderType');
  });

  it('a copy made in the form leaves the sites of another organization behind', async () => {
    serve([[saved('s1', { type: 'software_inventory', orgId: 'org-2', config: { filters: { siteIds: ['site-1'] } } })]]);
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-template-use-s1'));
    fireEvent.click(await screen.findByTestId('report-builder-submit'));
    await waitFor(() => expect(created()).toBeDefined());
    expect(JSON.stringify(created().config)).not.toContain('site-1');
  });

  it('reads the loaded pages again after a delete, so that no report is skipped', async () => {
    serve([[saved('s1')], [saved('s2')]], 3);
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-actions-s1'));
    fireEvent.click(screen.getByTestId('report-delete-s1'));
    serve([[saved('s2')], [saved('s3')]], 2);
    fireEvent.click(await screen.findByTestId('report-delete-confirm'));
    expect(await screen.findByTestId('report-template-card-s2')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('report-templates-cut-more'));
    expect(await screen.findByTestId('report-template-card-s3')).toBeInTheDocument();
    expect(screen.getByTestId('report-template-card-s2')).toBeInTheDocument();
  });

  it('a security report saved with required backup opens with it ticked', async () => {
    serve([[saved('s1', { type: 'security_compliance_posture', config: { backupRequired: true } })]]);
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-template-use-s1'));
    expect(await screen.findByTestId('posture-backup-required')).toBeChecked();
  });

  it('has the row menu of a saved report; a built-in template has none', async () => {
    serve([[saved('s1')]]);
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-actions-s1'));
    expect(screen.getByTestId('report-edit-s1')).toHaveAttribute('href', '/reports/s1/edit');
    fireEvent.click(screen.getByTestId('report-delete-s1'));
    fireEvent.click(await screen.findByTestId('report-delete-confirm'));
    await waitFor(() => expect(screen.queryByTestId('report-template-card-s1')).toBeNull());
    expect(screen.queryByTestId('report-actions-hardware_lifecycle')).toBeNull();
  });

  it('the search looks in both sections and says when nothing matches', async () => {
    serve([[saved('s1', { name: 'Board pack' })]]);
    render(<ReportTemplates />);
    await screen.findByTestId('report-template-card-s1');
    const search = screen.getByTestId('report-templates-search');
    fireEvent.change(search, { target: { value: 'board' } });
    expect(screen.getAllByTestId(/^report-template-card-/)).toHaveLength(1);
    fireEvent.change(search, { target: { value: 'zzz' } });
    fireEvent.click(screen.getByTestId('report-templates-no-match-clear-filters'));
    expect(screen.getAllByTestId(/^report-template-card-/).length).toBeGreaterThan(5);
  });
});

describe('the template dialogs', () => {
  it('Executive Summary asks when it runs and who gets it before anything is made', async () => {
    serve([[]]);
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-template-use-executive_summary'));
    expect(created()).toBeUndefined();
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByTestId('template-delivery-schedule'), { target: { value: 'weekly' } });
    fireEvent.click(within(dialog).getByTestId('template-create-report'));
    await waitFor(() => expect(created()).toMatchObject({ type: 'executive_summary', schedule: 'weekly' }));
  });

  it('closes on Escape, and asks first when something was changed', async () => {
    serve([[]]);
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-template-use-hardware_lifecycle'));
    fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByTestId('report-template-use-hardware_lifecycle'));
    fireEvent.click(await screen.findByTestId('lifecycle-include-manual-assets'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('lifecycle-create-report')).toBeNull());
    expect(created()).toBeUndefined();
  });
});

describe('making a report from a template', () => {
  const CONTACT = { id: 'c-1', name: 'Pat Owner', email: 'pat@example.test' };
  /** Opens Hardware Lifecycle, weekly, with the contact ticked. */
  async function openWithContact(onPost: (url: string) => Promise<unknown>) {
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return onPost(url);
      return Promise.resolve(ok({ data: url.includes('/contacts') ? [CONTACT] : [] }));
    });
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-template-use-hardware_lifecycle'));
    fireEvent.change(screen.getByTestId('template-delivery-schedule'), { target: { value: 'weekly' } });
    const tick = within(await screen.findByTestId('template-delivery-contact-c-1')).getByRole('checkbox');
    fireEvent.click(tick);
    fireEvent.click(screen.getByTestId('lifecycle-create-report'));
    return tick;
  }
  const said = (type: string) => vi.mocked(showToast).mock.calls.filter(([toast]) => toast.type === type);

  it('says saved only after the contacts, and nothing in the window can change until then', async () => {
    let end: (value: unknown) => void = () => {};
    const tick = await openWithContact((url) => (url === '/reports' ? Promise.resolve(ok({ id: 'new-1' })) : new Promise((resolve) => { end = resolve; })));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/reports/new-1/recipients', expect.anything()));
    expect(said('success')).toHaveLength(0);
    expect(tick).toBeDisabled();
    end(ok({}));
    await waitFor(() => expect(said('success')).toHaveLength(1));
    expect(navigateTo).toHaveBeenCalledWith('/reports');
  });

  it('names the contact that failed and why, and opens the report that was made', async () => {
    await openWithContact((url) => Promise.resolve(url === '/reports' ? ok({ id: 'new-1' }) : { ok: false, status: 403, json: () => Promise.resolve({ error: 'recipients_need_export_and_mfa' }) }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/reports/new-1/edit'));
    expect(said('success')).toHaveLength(0);
    expect(said('error')).toHaveLength(1);
    expect(said('error')[0]![0].message).toContain('Pat Owner');
    expect(said('error')[0]![0].message).toContain('multi-factor sign-in');
  });

  it('says that the report may exist when the answer was lost', async () => {
    await openWithContact(() => Promise.reject(new TypeError('Failed to fetch')));
    const notice = await screen.findByTestId('report-create-lost');
    expect(within(notice).getByRole('link')).toHaveAttribute('href', '/reports');
    expect(screen.getByTestId('lifecycle-create-report')).toBeDisabled();
    expect(said('error')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('report-create-lost-continue'));
    expect(screen.getByTestId('lifecycle-create-report')).toBeEnabled();
  });

  it('a copy that stays limited to certain sites says so', async () => {
    serve([[
      saved('s1', { type: 'security_compliance_posture', config: { sites: ['site-1', 'site-2'] } }),
      saved('s2', { type: 'security_compliance_posture', config: { sites: [] } }),
      saved('s3', { type: 'security_compliance_posture', orgId: 'org-2', config: { sites: ['site-1'] } }),
    ]]);
    render(<ReportTemplates />);
    for (const [id, limited] of [['s1', true], ['s2', false], ['s3', false]] as const) {
      fireEvent.click(await screen.findByTestId(`report-template-use-${id}`));
      await screen.findByTestId('posture-backup-required');
      const note = screen.queryByTestId('template-copy-limited');
      if (limited) expect(note).toHaveTextContent('2 sites');
      else expect(note).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('posture-backup-required')).toBeNull());
    }
  });

  it.each([['performance', 'Last 30 days'], ['alert_summary', 'All time']])('a %s report without a period covers: %s', async (type, period) => {
    serve([[saved('s1', { type, config: {} })]]);
    render(<ReportTemplates />);
    expect(await screen.findByTestId('report-template-card-s1')).toHaveTextContent(period);
  });
});
