/** The opened template is in the address, and what was typed in its dialog is not lost without a question. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '../../lib/i18n';

const fetchWithAuth = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({
  orgId: 'org-1' as string | null,
  allOrgs: undefined as boolean | undefined,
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
    allOrgs: session.allOrgs,
    organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'Customer', status: 'active' }, { id: 'org-2', partnerId: 'p-1', name: 'Other', status: 'active' }],
  }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import ReportTemplates from './ReportTemplates';
import { navigateTo } from '@/lib/navigation';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';

const ALL = [{ resource: '*', action: '*' }];
const READ_ONLY = [{ resource: 'reports', action: 'read' }];
/** `null`: the permissions are not known yet. */
const signIn = (scope: string, permissions: unknown[] | null = ALL) => {
  session.state = { user: { permissions: permissions ?? undefined }, tokens: { accessToken: `x.${btoa(JSON.stringify({ scope }))}.x` } };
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
  session.allOrgs = undefined;
  vi.mocked(navigateTo).mockReset();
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
    signIn('partner', null);
    at('#template=ar_aging');
    const { rerender } = render(<ReportTemplates />);
    await screen.findByTestId('report-template-group-general');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.queryByTestId('report-templates-link-gone')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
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

describe('a link to a saved report behind the first page', () => {
  const listed = () => fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/reports/templates'));
  const three = () => [[saved('s1')], [saved('s2')], [saved('s3')]];
  const failOn = (page: number) => {
    const read = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) =>
      (url.includes(`page=${page}`) ? { ok: false, status: 500, json: async () => ({}) } : read(url, init)));
  };

  it('opens it, and does not read the pages after it', async () => {
    serve(three());
    failOn(3);
    at('#template=s2');
    render(<ReportTemplates />);
    await age();
    expect(listed().some((url) => url.includes('page=3'))).toBe(false);
    expect(screen.queryByText('Failed to fetch report templates')).toBeNull();
  });

  it('keeps the pages that were read when a later one fails', async () => {
    serve(three());
    failOn(3);
    at('#template=s3');
    render(<ReportTemplates />);
    expect(await screen.findByText('Failed to fetch report templates')).toBeInTheDocument();
    expect(screen.getByTestId('report-template-card-s2')).toBeInTheDocument();
    expect(screen.getByTestId('report-templates-cut')).toHaveTextContent('Showing 2 of 3');
    expect(screen.queryByTestId('report-templates-link-gone')).toBeNull();
  });

  it('goes on from the last page that is loaded', async () => {
    serve(three());
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-templates-cut-more'));
    await screen.findByTestId('report-template-card-s2');
    fetchWithAuth.mockClear();
    act(() => { window.location.hash = '#template=s3'; });
    await age();
    expect(listed()).toEqual(['/reports/templates?page=2', '/reports/templates?page=3']);
  });

  it('finds one that a deletion moved over the border', async () => {
    serve([[saved('s1')], [saved('s2')], [saved('s3')], [saved('s4')]]);
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-templates-cut-more'));
    await screen.findByTestId('report-template-card-s2');
    serve([[saved('s2')], [saved('s3')], [saved('s4')]]);
    act(() => { window.location.hash = '#template=s3'; });
    await age();
    expect(screen.getAllByTestId('report-template-card-s2')).toHaveLength(1);
  });
});

describe('the organization of the list', () => {
  const lists = { all: [saved('s1', { orgId: 'org-2', config: { replaceAgeYears: 3 } })], 'org-1': [saved('s9')] };

  it('does not open a report from the list of all organizations while the switcher is about to choose one', async () => {
    session.orgId = null;
    session.allOrgs = false;
    serve([lists.all]);
    at('#template=s1');
    const { rerender } = render(<ReportTemplates />);
    await screen.findByTestId('report-template-card-s1');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByTestId('report-templates-link-gone')).toBeNull();
    serve([lists['org-1']]);
    session.orgId = 'org-1';
    rerender(<ReportTemplates />);
    expect(await screen.findByTestId('report-templates-link-gone')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not open one from the list before in the moment of the change', async () => {
    session.orgId = 'org-2';
    signIn('partner', null);
    serve([lists.all]);
    at('#template=s1');
    const { rerender } = render(<ReportTemplates />);
    await screen.findByTestId('report-template-card-s1');
    serve([lists['org-1']]);
    signIn('partner');
    session.orgId = 'org-1';
    rerender(<ReportTemplates />);
    await screen.findByTestId('report-template-card-s9');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens it where all organizations were asked for', async () => {
    session.orgId = null;
    session.allOrgs = true;
    serve([lists.all]);
    at('#template=s1');
    render(<ReportTemplates />);
    fireEvent.change(await screen.findByTestId('report-templates-org-picker-select'), { target: { value: 'org-2' } });
    expect(await age()).toHaveValue(3);
  });
});

describe('a reader without reports:write', () => {
  it('reads the cards, and is told why nothing can be made from them', async () => {
    signIn('partner', READ_ONLY);
    serve([[saved('s1')]]);
    render(<ReportTemplates />);
    const use = await screen.findByTestId('report-template-use-s1');
    for (const button of [use, screen.getByTestId('report-templates-new')]) {
      expect(button).toBeDisabled();
      expect(button).toHaveAttribute('title', "Your role doesn't have the permission for this.");
    }
  });

  it('does not get a dialog from a link either, but the reason', async () => {
    signIn('partner', READ_ONLY);
    at('#template=hardware_lifecycle');
    render(<ReportTemplates />);
    expect(await screen.findByTestId('report-templates-link-gone')).toHaveTextContent("Your role doesn't have the permission for this.");
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is neither offered nor refused anything while the permissions are not known', async () => {
    signIn('partner', null);
    at('#template=hardware_lifecycle');
    render(<ReportTemplates />);
    const use = await screen.findByTestId('report-template-use-hardware_lifecycle');
    expect(use).toBeDisabled();
    expect(use).not.toHaveAttribute('title');
    expect(screen.queryByTestId('report-templates-link-gone')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('after the report was made', () => {
  /** The address in the moment in which the page leaves: the one that Back opens. */
  const leftFrom = () => {
    const seen: string[] = [];
    vi.mocked(navigateTo).mockImplementation(async () => {
      seen.push(window.location.pathname + window.location.hash);
      return 'soft' as never;
    });
    return seen;
  };

  it.each([
    ['a dialog', 'hardware_lifecycle', 'lifecycle-create-report'],
    ['the form', 's1', 'report-builder-submit'],
  ])('the address behind the page no longer names the template (%s)', async (_kind, id, submit) => {
    serve([[saved('s1', { type: 'software_inventory' })]]);
    const seen = leftFrom();
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId(`report-template-use-${id}`));
    fireEvent.click(await screen.findByTestId(submit));
    await waitFor(() => expect(seen).toEqual(['/reports/templates']));
  });

  it('nor when the form leaves by itself; a link that is clicked keeps it', async () => {
    serve([[saved('s1', { type: 'software_inventory' })]]);
    render(<ReportTemplates />);
    fireEvent.click(await screen.findByTestId('report-template-use-s1'));
    const submit = await screen.findByTestId('report-builder-submit');
    const leave = (over: Record<string, unknown> = {}) =>
      document.dispatchEvent(Object.assign(new Event('astro:before-preparation'), { navigationType: 'push', ...over }));
    leave();
    expect(window.location.hash).toBe('#template=s1');
    fetchWithAuth.mockImplementation(() => new Promise(() => undefined));
    fireEvent.click(submit);
    await waitFor(() => expect(submit).toBeDisabled());
    leave({ sourceElement: document.createElement('a') });
    leave({ navigationType: 'replace' });
    expect(window.location.hash).toBe('#template=s1');
    leave();
    expect(window.location.hash).toBe('');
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

  it('asks when an address was typed and not added, and not once it is taken back', async () => {
    await open();
    const field = screen.getByTestId('template-delivery-email-input');
    fireEvent.change(field, { target: { value: 'a@example.test' } });
    expect(reloadAsks()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: /discard/i })).getByRole('button', { name: /keep|cancel/i }));
    expect(field).toHaveValue('a@example.test');
    fireEvent.change(field, { target: { value: '' } });
    expect(reloadAsks()).toBe(false);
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
