import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ user: {} as Record<string, unknown> }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (s: unknown) => unknown) => selector(auth), { getState: () => auth }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import ReportBuilder from './ReportBuilder';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { useOrgStore } from '../../stores/orgStore';

const request = vi.mocked(fetchWithAuth);
const answer = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', headers: new Headers(), json: () => Promise.resolve(payload) }) as unknown as Response;
const calls = (method: string, url: string) =>
  request.mock.calls.filter(([u, init]) => u === url && ((init as RequestInit | undefined)?.method ?? 'GET') === method);
const CONTACTS = [
  { id: 'c-1', name: 'Alex Customer', email: 'alex@example.test' },
  { id: 'c-2', name: 'Robin Customer', email: 'robin@example.test' },
];

/** `answers` overrides by "METHOD url". */
function serve(answers: Record<string, () => Response> = {}) {
  request.mockImplementation(async (url, init) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    if (answers[key]) return answers[key]!();
    if (/^GET \/orgs\/organizations\/[^/]+\/contacts/.test(key)) return answer({ data: CONTACTS });
    if (key === 'GET /reports/rep-1/recipients') return answer({ data: [{ contactId: 'c-1' }] });
    if (key === 'POST /reports') return answer({ id: 'rep-new' }, 201);
    return answer({ data: { rows: [] } });
  });
}
const box = async (id: string) => within(await screen.findByTestId(`report-recipient-contact-${id}`)).getByRole('checkbox');

beforeEach(() => {
  vi.clearAllMocks();
  auth.user = { permissions: [{ resource: '*', action: '*' }] };
  useOrgStore.setState({ currentOrgId: 'org-1', organizations: [] });
  serve();
});

const edit = () => render(
  <ReportBuilder mode="edit" reportId="rep-1" reportOrgId="org-1" defaultValues={{ name: 'Fleet', schedule: 'monthly', emailRecipients: ['old@example.test'] }} />,
);

describe('contacts of a saved report', () => {
  it('are saved with the report, not at the tick, and the form says so', async () => {
    edit();
    const user = userEvent.setup();
    expect(await box('c-1')).toBeChecked();
    await user.click(await box('c-1'));
    await user.click(await box('c-2'));
    expect(screen.getByTestId('report-recipients-when-saved')).toHaveTextContent('saved with the report');
    expect(calls('DELETE', '/reports/rep-1/recipients/c-1')).toHaveLength(0);
    expect(calls('POST', '/reports/rep-1/recipients')).toHaveLength(0);

    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/reports'));
    expect(calls('PUT', '/reports/rep-1')).toHaveLength(1);
    expect(calls('DELETE', '/reports/rep-1/recipients/c-1')).toHaveLength(1);
    expect(JSON.parse(String(calls('POST', '/reports/rep-1/recipients')[0]![1]!.body))).toEqual({ contactId: 'c-2' });
  });

  it('are an unsaved change: Cancel asks first', async () => {
    edit();
    const user = userEvent.setup();
    await user.click(await box('c-2'));
    await user.click(screen.getByTestId('report-builder-cancel'));
    expect(await screen.findByTestId('report-discard-dialog')).toBeInTheDocument();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('keep the ticks when the schedule is changed', async () => {
    edit();
    const user = userEvent.setup();
    await user.click(await box('c-2'));
    await user.click(screen.getByRole('button', { name: 'Weekly' }));
    expect(await box('c-2')).toBeChecked();
  });

  it('names the contact that failed, and tries only that one again', async () => {
    let refuse = true;
    serve({ 'POST /reports/rep-1/recipients': () => (refuse ? answer({ error: 'recipients_need_export_and_mfa' }, 403) : answer({}, 201)) });
    edit();
    const user = userEvent.setup();
    await user.click(await box('c-1'));
    await user.click(await box('c-2'));
    await user.click(screen.getByTestId('report-builder-submit'));
    const problem = await screen.findByTestId('report-builder-error');
    expect(problem).toHaveTextContent('Robin Customer');
    expect(problem).not.toHaveTextContent('Alex Customer');
    expect(problem).toHaveTextContent('multi-factor sign-in');
    expect(navigateTo).not.toHaveBeenCalled();
    expect(vi.mocked(showToast).mock.calls.filter(([toast]) => toast.type === 'success')).toHaveLength(0);

    refuse = false;
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/reports'));
    expect(calls('PUT', '/reports/rep-1')).toHaveLength(1);
    expect(calls('DELETE', '/reports/rep-1/recipients/c-1')).toHaveLength(1);
    expect(calls('POST', '/reports/rep-1/recipients')).toHaveLength(2);
  });

  it('cannot be added without the permission the server asks for, and says why', async () => {
    auth.user = { permissions: [{ resource: 'reports', action: 'write' }] };
    edit();
    expect(await box('c-2')).toBeDisabled();
    expect(await box('c-1')).toBeEnabled();
    expect(screen.getByTestId('report-recipients-locked')).toHaveTextContent('export permission');
  });

  it('offers to convert only an address that is saved', async () => {
    edit();
    const user = userEvent.setup();
    await user.type(await screen.findByPlaceholderText('name@company.com'), 'new@example.test{Enter}');
    expect(screen.getByTestId('report-recipient-convert-old@example.test')).toBeInTheDocument();
    expect(screen.queryByTestId('report-recipient-convert-new@example.test')).toBeNull();
  });
});

describe('contacts of a new report', () => {
  it('can be chosen before it is saved', async () => {
    render(<ReportBuilder mode="create" defaultValues={{ name: 'Fleet', schedule: 'weekly' }} />);
    const user = userEvent.setup();
    await user.click(await box('c-2'));
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/reports'));
    expect(JSON.parse(String(calls('POST', '/reports/rep-new/recipients')[0]![1]!.body))).toEqual({ contactId: 'c-2' });
  });

  it('that fail lead to the page of the report that was made, never to a second one', async () => {
    serve({ 'POST /reports/rep-new/recipients': () => answer({ error: 'boom' }, 500) });
    render(<ReportBuilder mode="create" defaultValues={{ name: 'Fleet', schedule: 'weekly' }} />);
    const user = userEvent.setup();
    await user.click(await box('c-2'));
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/reports/rep-new/edit'));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('Robin Customer') }));
    expect(calls('POST', '/reports')).toHaveLength(1);
  });

  it('that meet an ended session do not leave a form that makes the report twice', async () => {
    serve({ 'POST /reports/rep-new/recipients': () => answer({ error: 'Unauthorized' }, 401) });
    render(<ReportBuilder mode="create" defaultValues={{ name: 'Fleet', schedule: 'weekly' }} />);
    const user = userEvent.setup();
    await user.click(await box('c-1'));
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/reports/rep-new/edit'));
    expect(calls('POST', '/reports')).toHaveLength(1);
  });

  it('are not stored when the report runs one time after all', async () => {
    render(<ReportBuilder mode="edit" reportId="rep-1" reportOrgId="org-1" defaultValues={{ name: 'Fleet', schedule: 'one_time' }} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Weekly' }));
    await user.click(await box('c-2'));
    await user.click(screen.getByRole('button', { name: 'One-time' }));
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/reports'));
    expect(calls('POST', '/reports/rep-1/recipients')).toHaveLength(0);
  });

  it('of one organization are never sent for another', async () => {
    const { rerender } = render(<ReportBuilder mode="create" defaultValues={{ name: 'Fleet', schedule: 'weekly' }} />);
    const user = userEvent.setup();
    await user.click(await box('c-2'));
    useOrgStore.setState({ currentOrgId: 'org-2' });
    rerender(<ReportBuilder mode="create" defaultValues={{ name: 'Fleet', schedule: 'weekly' }} />);
    await waitFor(() => expect(calls('GET', '/orgs/organizations/org-2/contacts?limit=100')).toHaveLength(1));
    expect(await box('c-2')).not.toBeChecked();
  });
});

describe('schedule', () => {
  it.each([
    ['one organization', {}, 'time zone of the organization'],
    ['all organizations', { mode: 'edit' as const, reportId: 'rep-1', partnerOwned: true }, 'time zone of your company'],
  ])('says in which time zone a report of %s runs', (_name, props, text) => {
    render(<ReportBuilder mode="create" defaultValues={{ schedule: 'weekly' }} {...props} />);
    expect(screen.getByLabelText('Run time')).toHaveAccessibleDescription(expect.stringContaining(text));
  });

  it('runs on the last day of the month', async () => {
    render(<ReportBuilder mode="create" defaultValues={{ name: 'Fleet', schedule: 'monthly' }} />);
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('Day of month'), 'Last day of the month');
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(calls('POST', '/reports')).toHaveLength(1));
    expect(JSON.parse(String(calls('POST', '/reports')[0]![1]!.body)).config.schedule.date).toBe('31');
  });

  it('keeps a stored day that the list does not offer', () => {
    render(<ReportBuilder mode="edit" reportId="rep-1" defaultValues={{ schedule: 'monthly', scheduleDate: '30' }} />);
    expect(screen.getByLabelText('Day of month')).toHaveValue('30');
  });
});

it('Cancel leads back to the list when the page says nothing else', async () => {
  render(<ReportBuilder mode="create" />);
  await userEvent.setup().click(screen.getByTestId('report-builder-cancel'));
  expect(navigateTo).toHaveBeenCalledWith('/reports');
});

it('says why Save is disabled when an option above the form is not valid', () => {
  render(<ReportBuilder mode="edit" reportId="rep-1" submitBlocked defaultValues={{ schedule: 'monthly' }} />);
  expect(screen.getByTestId('report-builder-submit')).toBeDisabled();
  expect(screen.getByTestId('report-builder-submit')).toHaveAccessibleDescription(expect.stringContaining('options above'));
});

const create = (props: Partial<Parameters<typeof ReportBuilder>[0]> = {}) =>
  render(<ReportBuilder mode="create" defaultValues={{ name: 'Fleet', schedule: 'weekly' }} {...props} />);
const toasts = (type: string) => vi.mocked(showToast).mock.calls.filter(([toast]) => toast.type === type);

describe('while a save runs', () => {
  it('no field and no tick can change', async () => {
    let end: (value: Response) => void = () => {};
    const slow = new Promise<Response>((resolve) => { end = resolve; });
    request.mockImplementation(async (url, init) => {
      if (init?.method === 'PUT') return slow;
      if (String(url).includes('/contacts')) return answer({ data: CONTACTS });
      return answer({ data: [] });
    });
    edit();
    const user = userEvent.setup();
    await user.click(await box('c-2'));
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(calls('PUT', '/reports/rep-1')).toHaveLength(1));
    expect(await box('c-2')).toBeDisabled();
    expect(screen.getByTestId('report-builder-name')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Weekly' })).toBeDisabled();
    await user.click(await box('c-2'));
    end(answer({}));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/reports'));
    expect(calls('POST', '/reports/rep-1/recipients')).toHaveLength(1);
  });
});

describe('when the answer never arrives', () => {
  it('says that a new report may exist, links to the list, and does not just offer Save again', async () => {
    let lost = true;
    serve({ 'POST /reports': () => { if (lost) throw new TypeError('Failed to fetch'); return answer({ id: 'rep-new' }, 201); } });
    create();
    const user = userEvent.setup();
    await user.click(screen.getByTestId('report-builder-submit'));
    const notice = await screen.findByTestId('report-create-lost');
    expect(notice).toHaveTextContent('may have been created');
    expect(within(notice).getByRole('link')).toHaveAttribute('href', '/reports');
    expect(within(notice).getByRole('link')).toHaveAttribute('target', '_blank');
    expect(screen.getByTestId('report-builder-submit')).toBeDisabled();
    expect(toasts('error')).toHaveLength(0);

    lost = false;
    await user.click(screen.getByTestId('report-create-lost-continue'));
    expect(screen.queryByTestId('report-create-lost')).toBeNull();
    expect(calls('POST', '/reports')).toHaveLength(1);
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/reports'));
  });

  it('a refusal with a status is an ordinary error', async () => {
    serve({ 'POST /reports': () => answer({ error: 'Name is taken' }, 409) });
    create();
    await userEvent.setup().click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(toasts('error')).toHaveLength(1));
    expect(screen.queryByTestId('report-create-lost')).toBeNull();
    expect(screen.getByTestId('report-builder-submit')).toBeEnabled();
  });

  it('a contact whose answer was lost is taken away again when it is unticked', async () => {
    serve({
      'POST /reports/rep-1/recipients': () => { throw new TypeError('Failed to fetch'); },
      // It had not been added after all: that is what was wanted.
      'DELETE /reports/rep-1/recipients/c-2': () => answer({ error: 'Recipient not found' }, 404),
    });
    edit();
    const user = userEvent.setup();
    await user.click(await box('c-2'));
    await user.click(screen.getByTestId('report-builder-submit'));
    await screen.findByTestId('report-builder-error');
    await user.click(await box('c-2'));
    await user.click(screen.getByTestId('report-builder-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/reports'));
    expect(calls('DELETE', '/reports/rep-1/recipients/c-2')).toHaveLength(1);
  });
});

describe('the contacts that are shown', () => {
  it('hold everyone who already receives the report, also when the contacts cannot be read', async () => {
    serve({
      'GET /orgs/organizations/org-1/contacts?limit=100': () => answer({}, 500),
      'GET /reports/rep-1/recipients': () => answer({ data: [{ contactId: 'c-9', name: 'Zoe Late', email: 'zoe@example.test', mode: 'add' }] }),
    });
    edit();
    expect(await box('c-9')).toBeChecked();
    expect(screen.getByTestId('report-recipient-contact-c-9')).toHaveTextContent('Zoe Late');
    expect(screen.getByText('Could not load the report recipients')).toBeInTheDocument();
  });

  it('say so when there are more than the page reads', async () => {
    const page = Array.from({ length: 100 }, (_, i) => i);
    serve();
    request.mockImplementation(async (url) => {
      const at = new URL(String(url), 'http://x');
      if (!at.pathname.endsWith('/contacts')) return answer({ data: [] });
      const n = Number(at.searchParams.get('page') ?? 1);
      return answer({ data: page.map((i) => ({ id: `p${n}-${i}`, name: `Contact ${n}-${i}`, email: 'x@example.test' })), pagination: { page: n, limit: 100, total: 5000 } });
    });
    edit();
    expect(await screen.findByTestId('report-contacts-limit')).toHaveTextContent('1000');
  });
});

it.each([
  ['one organization', { mode: 'create' as const }, 'If it has none, the time zone of your company counts, and without that UTC.'],
  ['all organizations', { mode: 'edit' as const, reportId: 'rep-1', partnerOwned: true }, 'If it has none, UTC counts.'],
])('says which time zone counts for %s when none is set', (_name, props, text) => {
  render(<ReportBuilder defaultValues={{ schedule: 'weekly' }} {...props} />);
  expect(screen.getByLabelText('Run time')).toHaveAccessibleDescription(expect.stringContaining(text));
});

it('shows a stored day and time that the form does not know, and saves them as they were', async () => {
  render(<ReportBuilder mode="edit" reportId="rep-1" reportOrgId="org-1" defaultValues={{ name: 'Fleet', schedule: 'weekly', scheduleDay: 'workdays', scheduleTime: 'noon' }} />);
  expect(screen.getByLabelText('Day of week')).toHaveDisplayValue('workdays');
  expect(screen.getByTestId('report-stored-time')).toHaveTextContent('noon');
  await userEvent.setup().click(screen.getByTestId('report-builder-submit'));
  await waitFor(() => expect(calls('PUT', '/reports/rep-1')).toHaveLength(1));
  expect(JSON.parse(String(calls('PUT', '/reports/rep-1')[0]![1]!.body)).config.schedule).toMatchObject({ day: 'workdays', time: 'noon' });
});

it('a refused preview is one message in the language of the person', async () => {
  serve({ 'POST /reports/generate': () => answer({ error: 'Access to report scope denied' }, 403) });
  edit();
  const denied = await screen.findByTestId('access-denied');
  expect(denied).toHaveTextContent("Your access doesn't cover everything in this report.");
  expect(document.body).not.toHaveTextContent('Access to report scope denied');
});

it('a refused ad hoc report is one message in the language of the person', async () => {
  serve({ 'POST /reports/generate': () => answer({ error: 'Access to report scope denied' }, 403) });
  render(<ReportBuilder mode="adhoc" />);
  await userEvent.setup().click(screen.getByTestId('report-builder-submit'));
  await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
  expect(toasts('error')[0]![0].message).toBe("Your access doesn't cover everything in this report.");
});
