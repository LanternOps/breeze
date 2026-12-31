/** The opened template is in the address, and what was typed in its dialog is not lost without a question. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '../../lib/i18n';

const fetchWithAuth = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({
  orgId: 'org-1' as string | null,
  state: {} as { user?: unknown; tokens?: unknown },
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (s: unknown) => unknown) => selector(session.state), { getState: () => session.state }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: () => ({
    currentOrgId: session.orgId,
    organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'Customer', status: 'active' }, { id: 'org-2', partnerId: 'p-1', name: 'Other', status: 'active' }],
  }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import ReportTemplates from './ReportTemplates';
import { navigateTo } from '@/lib/navigation';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';

const signIn = (scope: string, permissions: unknown = [{ resource: '*', action: '*' }]) => {
  session.state = { user: { permissions }, tokens: { accessToken: `x.${btoa(JSON.stringify({ scope }))}.x` } };
};
const saved = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: `Saved ${id}`, type: 'hardware_lifecycle', schedule: 'weekly', format: 'pdf', orgId: 'org-1', portalSelfService: false, seriesId: null, config: {}, ...over,
});
const ok = (payload: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(payload) });
function serve(pages: Record<string, unknown>[][] = [[]], total = pages.flat().length) {
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/reports/templates')) {
      const page = Number(new URL(url, 'http://x').searchParams.get('page') ?? 1);
      return ok({ data: pages[page - 1] ?? [], pagination: { page, limit: 50, total } });
    }
    return ok(init?.method === 'POST' ? { id: 'new-1' } : { data: [] });
  });
}
const at = (hash: string) => window.history.replaceState(null, '', `/reports/templates${hash}`);
const age = () => screen.findByTestId('lifecycle-replace-age-years');
/** The page of the entry that the last step went to, before anything rewrote it. */
let landedOn = '';
const step = (by: 1 | -1) => act(async () => {
  const moved = new Promise((resolve) => window.addEventListener('popstate', () => { landedOn = window.location.pathname; resolve(null); }, { once: true }));
  window.history.go(by);
  await moved;
  await new Promise((resolve) => setTimeout(resolve, 20));
});
const back = () => step(-1);
/** What a reload or a closed tab asks. */
const reloadAsks = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

beforeEach(() => {
  vi.clearAllMocks();
  session.orgId = 'org-1';
  signIn('partner');
  serve();
  at('');
});

describe('the address of the opened template', () => {
  it('names it, and Cancel takes it away', async () => {
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-template-use-hardware_lifecycle'));
    await age();
    expect(window.location.hash).toBe('#template=hardware_lifecycle');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('lifecycle-replace-age-years')).toBeNull());
    expect(window.location.hash).toBe('');
  });

  it('opens it from a link, with its options', async () => {
    serve([[saved('s1', { config: { replaceAgeYears: 7 } })]]);
    at('#template=s1');
    render(<ReportTemplates />);
    expect(await age()).toHaveValue(7);
  });

  it('opens a template that uses the form from a link', async () => {
    serve([[saved('s1', { type: 'software_inventory' })]]);
    at('#template=s1');
    render(<ReportTemplates />);
    expect(await screen.findByTestId('report-builder-submit')).toBeInTheDocument();
  });

  it('opens a saved report that is not on the first page', async () => {
    serve([[saved('s1')], [saved('s2')], [saved('s3', { config: { replaceAgeYears: 9 } })]], 3);
    at('#template=s3');
    render(<ReportTemplates />);
    expect(await age()).toHaveValue(9);
    expect(screen.queryByTestId('report-templates-link-gone')).toBeNull();
  });

  it('a list that cannot be read on is an error, not a missing template', async () => {
    serve([[saved('s1')], [saved('s2')]], 2);
    const read = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) =>
      (url.includes('page=2') ? { ok: false, status: 500, json: async () => ({}) } : read(url, init)));
    at('#template=s2');
    render(<ReportTemplates />);
    expect(await screen.findByText('Failed to fetch report templates')).toBeInTheDocument();
    expect(screen.queryByTestId('report-templates-link-gone')).toBeNull();
    expect(fetchWithAuth.mock.calls.filter(([url]) => String(url).includes('page=2'))).toHaveLength(1);
  });

  it('says that a template is gone, and shows the page', async () => {
    serve([[saved('s1')]]);
    at('#template=deleted');
    render(<ReportTemplates />);
    expect(await screen.findByTestId('report-templates-link-gone')).toHaveTextContent('could not be opened');
    expect(screen.getByTestId('report-template-card-s1')).toBeInTheDocument();
    // The next template that is opened takes the note away.
    fireEvent.click(screen.getByTestId('report-template-use-s1'));
    await age();
    expect(screen.queryByTestId('report-templates-link-gone')).toBeNull();
  });

  it('says the same of a template the reader may not use', async () => {
    signIn('organization');
    at('#template=ar_aging');
    render(<ReportTemplates />);
    expect(await screen.findByTestId('report-templates-link-gone')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('waits for what the reader may do before it says anything', async () => {
    signIn('partner', undefined);
    at('#template=ar_aging');
    const { rerender } = render(<ReportTemplates />);
    await screen.findByTestId('report-template-group-general');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.queryByTestId('report-templates-link-gone')).toBeNull();
    signIn('partner');
    rerender(<ReportTemplates />);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('asks for an organization first where one is needed, and then opens the template', async () => {
    session.orgId = null;
    signIn('organization');
    at('#template=security_compliance_posture');
    render(<ReportTemplates />);
    expect(await screen.findByText('Choose an organization above before using a template.')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('report-templates-org-picker-select'), { target: { value: 'org-2' } });
    expect(await screen.findByTestId('posture-backup-required')).toBeInTheDocument();
  });
});

describe('an organization switch', () => {
  it('keeps a link that is not open yet, and not one that is', async () => {
    at('#template=elsewhere');
    render(<ReportTemplates />);
    await screen.findByTestId('report-templates-link-gone');
    expect(orgSwitchKeptHash()).toBe('template=elsewhere');
    fireEvent.click(screen.getByTestId('report-template-use-hardware_lifecycle'));
    await age();
    expect(orgSwitchKeptHash()).toBeNull();
  });
});

describe('leaving an opened template', () => {
  async function open() {
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-template-use-hardware_lifecycle'));
    return age();
  }

  it('Back closes the dialog and stays on the page', async () => {
    await open();
    await back();
    expect(screen.queryByTestId('lifecycle-replace-age-years')).toBeNull();
    expect(window.location.pathname + window.location.hash).toBe('/reports/templates');
    expect(screen.getByTestId('report-template-group-general')).toBeInTheDocument();
  });

  it('Back asks when options were changed; keeping them keeps the address, discarding closes', async () => {
    fireEvent.change(await open(), { target: { value: '8' } });
    await back();
    const question = within(await screen.findByRole('dialog', { name: /discard/i }));
    expect(screen.getByTestId('lifecycle-replace-age-years')).toHaveValue(8);
    expect(window.location.hash).toBe('#template=hardware_lifecycle');
    fireEvent.click(question.getByRole('button', { name: /discard/i }));
    await waitFor(() => expect(screen.queryByTestId('lifecycle-replace-age-years')).toBeNull());
    expect(window.location.hash).toBe('');
  });

  it('Forward opens the template again', async () => {
    await open();
    await back();
    await step(1);
    expect(await age()).toBeInTheDocument();
  });

  it('after the options were kept, Back is still a step on this page', async () => {
    window.history.replaceState(null, '', '/reports');
    window.history.pushState(null, '', '/reports/templates');
    fireEvent.change(await open(), { target: { value: '8' } });
    for (let round = 0; round < 2; round++) {
      await back();
      expect(landedOn).toBe('/reports/templates');
      fireEvent.click(within(await screen.findByRole('dialog', { name: /discard/i })).getByRole('button', { name: /keep|cancel/i }));
      expect(screen.getByTestId('lifecycle-replace-age-years')).toHaveValue(8);
      expect(window.location.hash).toBe('#template=hardware_lifecycle');
    }
  });

  it.each(['hardware_lifecycle', 'form'])('Back leaves the dialog open while the report is being made (%s)', async (kind) => {
    serve([[saved('s1', { type: 'software_inventory' })]]);
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId(`report-template-use-${kind === 'form' ? 's1' : kind}`));
    const submit = await screen.findByTestId(kind === 'form' ? 'report-builder-submit' : 'lifecycle-create-report');
    fetchWithAuth.mockImplementation(() => new Promise(() => undefined));
    fireEvent.click(submit);
    await waitFor(() => expect(submit).toBeDisabled());
    await back();
    expect(submit).toBeInTheDocument();
    expect(window.location.hash).toBe(`#template=${kind === 'form' ? 's1' : kind}`);
  });

  it('Back closes the form of a template too', async () => {
    serve([[saved('s1', { type: 'software_inventory' })]]);
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-template-use-s1'));
    await screen.findByTestId('report-builder-submit');
    await back();
    expect(screen.queryByTestId('report-builder-submit')).toBeNull();
    expect(window.location.hash).toBe('');
  });

  it('a reload asks only when options were changed', async () => {
    const field = await open();
    expect(reloadAsks()).toBe(false);
    fireEvent.change(field, { target: { value: '8' } });
    expect(reloadAsks()).toBe(true);
  });

  it('does not ask on the way to the report that was made', async () => {
    let asked: boolean | undefined;
    vi.mocked(navigateTo).mockImplementation(async () => {
      asked = reloadAsks();
      return 'soft' as never;
    });
    fireEvent.change(await open(), { target: { value: '8' } });
    fireEvent.click(screen.getByTestId('lifecycle-create-report'));
    await waitFor(() => expect(asked).toBe(false));
  });

  it('a failed create still asks', async () => {
    fireEvent.change(await open(), { target: { value: '8' } });
    fetchWithAuth.mockImplementation(async () => ({ ok: false, status: 400, json: async () => ({ error: 'No' }) }));
    fireEvent.click(screen.getByTestId('lifecycle-create-report'));
    await waitFor(() => expect(screen.getByTestId('lifecycle-create-report')).toBeEnabled());
    expect(reloadAsks()).toBe(true);
  });
});

describe('the words of a card', () => {
  it('says the default range and the text of a saved report in the language of the page', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      serve([[saved('s1', { type: 'software_inventory', config: { dateRange: { preset: 'last_30_days' } } }), saved('s2', { type: 'some_new_type' })]]);
      render(<ReportTemplates />);
      const card = within(await screen.findByTestId('report-template-card-s1'));
      expect(card.getByText('Letzte 30 Tage')).toBeInTheDocument();
      expect(within(screen.getByTestId('report-template-card-s2')).getByText('Gespeicherter Bericht')).toBeInTheDocument();
      expect(document.body.textContent).not.toMatch(/last 30 days|Custom report template/);
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
