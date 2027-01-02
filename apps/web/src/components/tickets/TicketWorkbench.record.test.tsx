import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TicketWorkbench from './TicketWorkbench';
import { TICKET_FOCUS_SUBJECT_ID } from './TicketFocusHeader';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore, type Organization } from '../../stores/orgStore';
import { runLogoutHooks } from '@/stores/logoutHooks';
import { jsonResponse as json, makeTicketDetail as makeTicket, resizeViewport, setViewport } from './ticketRecordTestHelpers';

// The ticket as a record: the shared states, header and tab strip.

vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: () => {} }) }));
type Perm = { resource: string; action: string };
/** What a technician may do; a case with fewer or more sets its own. */
const TECHNICIAN: Perm[] = [{ resource: 'tickets', action: 'write' }, { resource: 'organizations', action: 'write' }, { resource: 'time_entries', action: 'write' }];
const authState = vi.hoisted(() => ({ permissions: [] as Perm[], partnerWide: undefined as boolean | undefined }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (s: unknown) => unknown) =>
    selector({ user: { name: 'Test Agent', permissions: authState.permissions, canManagePartnerWide: authState.partnerWide }, tokens: null }), { subscribe: vi.fn(), getState: () => ({ sessionGeneration: 1 }) }),
}));
vi.mock('./TicketPartsCard', () => ({ default: () => null }));
vi.mock('./TicketChecklistCard', () => ({ default: () => null }));
vi.mock('./TicketLinksCard', () => ({ default: () => null }));
vi.mock('./TicketEndpointPanel', () => ({ default: () => null }));
vi.mock('./useTicketEndpoint', () => ({ useTicketEndpoint: () => ({ state: { kind: 'loading' }, session: null, alerts: null }) }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../../lib/ticketConfigApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ticketConfigApi')>()), fetchTicketConfig: vi.fn().mockResolvedValue(null),
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
type Route = (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;
function api(route: Route) {
  fetchMock.mockImplementation(async (input, init) => (await route(String(input), init)) ?? json({ success: true }));
}
const reads = (url: string, init?: RequestInit) => /^\/tickets\/[^/]+$/.test(url) && (!init?.method || init.method === 'GET');
const ticketReads = () => fetchMock.mock.calls.filter(([url, init]) => reads(String(url), init)).length;

/** The organization chosen in the page's header; null: all of them. */
const selectOrg = (id: string | null) => useOrgStore.setState({
  currentOrgId: id, allOrgs: id === null, organizationsLoaded: true,
  organizations: [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Globex' }] as Organization[],
});

const originalMatchMedia = window.matchMedia;
beforeEach(() => {
  vi.clearAllMocks();
  authState.permissions = [...TECHNICIAN];
  authState.partnerWide = undefined;
  selectOrg(null);
  runLogoutHooks();
  setViewport(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { window.matchMedia = originalMatchMedia; vi.mocked(console.error).mockRestore(); });

describe('a ticket that is not shown says why', () => {
  it('403: access denied, never "not found"', async () => {
    api((url, init) => (reads(url, init) ? json({ error: 'Forbidden' }, 403) : undefined));
    render(<TicketWorkbench ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-workbench-forbidden')).toHaveTextContent('Access denied');
    expect(screen.queryByTestId('ticket-workbench-not-found')).toBeNull();
    expect(document.body).not.toHaveTextContent(/not found/i);
    expect(screen.getByTestId('ticket-workbench-forbidden-action')).toHaveAttribute('href', '/tickets');
  });

  it('404: not found, with the way to the queue and no Retry', async () => {
    api((url, init) => (reads(url, init) ? json({ error: 'nf' }, 404) : undefined));
    render(<TicketWorkbench ticketId="tk-1" />);
    const state = await screen.findByTestId('ticket-workbench-not-found');
    expect(within(state).getByRole('link', { name: 'Back to queue' })).toHaveAttribute('href', '/tickets');
    expect(screen.queryByRole('button', { name: /retry|try again/i })).toBeNull();
  });

  it.each([
    ['a 500', () => json({}, 500)],
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['an answer without a ticket', () => json({ success: true })],
  ] as const)('%s: the ticket could not be read, and Retry reads it', async (_name, failure) => {
    let fail = true;
    api((url, init) => (reads(url, init) ? (fail ? failure() : json({ data: makeTicket() })) : undefined));
    render(<TicketWorkbench ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-workbench-error')).toHaveTextContent('The ticket could not be read');
    expect(document.body).not.toHaveTextContent('Failed to fetch');
    fail = false;
    fireEvent.click(screen.getByTestId('ticket-workbench-error-action'));
    expect(await screen.findByTestId('ticket-workbench-subject')).toHaveTextContent('Printer is down');
    expect(screen.queryByTestId('ticket-workbench-error')).toBeNull();
  });

  it('each state has one first-level heading', async () => {
    api((url, init) => (reads(url, init) ? json({}, 403) : undefined));
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench-forbidden');
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('an older answer never replaces a newer one: A refused after B was opened leaves B', async () => {
    let refuseA!: (r: Response) => void;
    api((url, init) => {
      if (!reads(url, init)) return undefined;
      return url.endsWith('tk-a') ? new Promise<Response>((r) => { refuseA = r; }) : json({ data: makeTicket({ id: 'tk-b', subject: 'B' }) });
    });
    const { rerender } = render(<TicketWorkbench ticketId="tk-a" />);
    rerender(<TicketWorkbench ticketId="tk-b" />);
    await screen.findByTestId('ticket-workbench-subject');
    await act(async () => refuseA(json({}, 403)));
    expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('B');
    expect(screen.queryByTestId('ticket-workbench-forbidden')).toBeNull();
  });
});

describe('a reload that fails', () => {
  it('keeps the ticket and the reply being written, says so, and Retry reads again', async () => {
    let fail = false;
    api((url, init) => (reads(url, init) ? (fail ? json({}, 500) : json({ data: makeTicket() })) : undefined));
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" refreshToken={0} />);
    const input = await screen.findByTestId('ticket-composer-input');
    fireEvent.change(input, { target: { value: 'Half a reply' } });
    fail = true;
    rerender(<TicketWorkbench ticketId="tk-1" refreshToken={1} />);
    const notice = await screen.findByTestId('ticket-workbench-refresh-failed');
    expect(screen.getByTestId('ticket-composer-input')).toBe(input);
    expect(input).toHaveValue('Half a reply');
    fail = false;
    fireEvent.click(within(notice).getByRole('button'));
    await waitFor(() => expect(screen.queryByTestId('ticket-workbench-refresh-failed')).toBeNull());
    expect(input).toHaveValue('Half a reply');
  });

  it('in the background keeps the ticket and the reply, whatever the answer', async () => {
    let status = 200;
    api((url, init) => {
      if (reads(url, init)) return status === 200 ? json({ data: makeTicket() }) : json({}, status);
      return init?.method === 'PATCH' ? json({ data: { priority: 'high' } }) : undefined;
    });
    render(<TicketWorkbench ticketId="tk-1" />);
    const input = await screen.findByTestId('ticket-composer-input');
    fireEvent.change(input, { target: { value: 'Half a reply' } });
    for (const code of [500, 403, 404]) {
      status = code;
      const before = ticketReads();
      fireEvent.change(screen.getByTestId('ticket-workbench-priority'), { target: { value: code === 403 ? 'normal' : 'high' } });
      await waitFor(() => expect(ticketReads()).toBeGreaterThan(before));
      await act(async () => {});
      expect(screen.getByTestId('ticket-composer-input')).toBe(input);
      expect(input).toHaveValue('Half a reply');
    }
  });
});

describe('the header', () => {
  const grant = (...actions: string[]) => { authState.permissions = actions.map((action) => ({ resource: 'tickets', action })); };
  const open = async (over: Parameters<typeof makeTicket>[0] = {}, props: Partial<Parameters<typeof TicketWorkbench>[0]> = {}) => {
    api((url, init) => (reads(url, init) ? json({ data: makeTicket(over) }) : undefined));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} {...props} />);
    return screen.findByTestId('ticket-focus-header');
  };

  it('the subject is the h1 and takes focus by its id; number, requester and organization stand beside it', async () => {
    const header = await open();
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).toHaveTextContent('Printer is down');
    expect(heading).toHaveAttribute('id', TICKET_FOCUS_SUBJECT_ID);
    heading.focus();
    expect(heading).toHaveFocus();
    expect(screen.getByTestId('ticket-workbench-number')).toHaveTextContent('T-1001');
    expect(header).toHaveTextContent('Pat Smith');
    expect(header).toHaveTextContent('Acme Corp');
  });

  it.each([
    ['no grant', [], {}, []],
    ['tickets:write', ['write'], {}, ['merge']],
    ['tickets:manage', ['manage'], {}, ['delete']],
    ['both', ['write', 'manage'], {}, ['merge', 'delete']],
    // The move re-homes the ticket between organizations: its route asks for both.
    ['both and organizations:write', ['write', 'manage', 'org'], {}, ['move-org', 'merge', 'delete']],
    ['all of it, on a merged ticket', ['write', 'manage', 'org'], { mergedIntoTicketId: 'tk-9' }, []],
  ] as const)('Move, Merge and Delete with %s', async (_name, actions, over, offered) => {
    grant(...actions.filter((action) => action !== 'org'));
    if ((actions as readonly string[]).includes('org')) authState.permissions.push({ resource: 'organizations', action: 'write' });
    await open(over);
    const more = screen.queryByTestId('ticket-workbench-more');
    if (more) fireEvent.click(more);
    const ids = { 'move-org': 'ticket-workbench-move-org', merge: 'ticket-merge-open', delete: 'ticket-delete-button' };
    expect(Object.keys(ids).filter((k) => screen.queryByTestId(ids[k as keyof typeof ids]))).toEqual(offered);
  });

  it('Delete asks once, in the dialog it always had', async () => {
    grant('manage');
    await open();
    fireEvent.click(screen.getByTestId('ticket-workbench-more'));
    fireEvent.click(screen.getByTestId('ticket-delete-button'));
    expect(await screen.findByTestId('ticket-delete-confirm')).toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('says when another organization is selected, and nothing for its own or in the view of all of them', async () => {
    await open();
    expect(screen.queryByTestId('ticket-workbench-scope-line')).toBeNull();
    act(() => selectOrg('org-2'));
    expect(screen.getByTestId('ticket-workbench-scope-line')).toHaveTextContent('Globex');
    act(() => selectOrg('org-1'));
    expect(screen.queryByTestId('ticket-workbench-scope-line')).toBeNull();
  });
});

describe('a header change that the server refuses', () => {
  const USERS = [{ id: 'u-1', name: 'Kim', email: 'k@example.com' }, { id: 'u-2', name: 'Lee', email: 'l@example.com' }];
  it.each([
    ['assignee', 'ticket-workbench-assignee', 'u-1', 'u-2'],
    ['status', 'ticket-workbench-status', 'new', 'open'],
    ['priority', 'ticket-workbench-priority', 'normal', 'urgent'],
  ])('%s: the old value stands, and a toast says so', async (_name, testId, old, next) => {
    let answer!: (r: Response) => void;
    const onTicketPatched = vi.fn();
    api((url, init) => {
      if (reads(url, init)) return json({ data: makeTicket({ status: 'new', assignedTo: 'u-1', assigneeName: 'Kim' }) });
      return init?.method ? new Promise<Response>((r) => { answer = r; }) : undefined;
    });
    render(<TicketWorkbench ticketId="tk-1" assignees={USERS} onTicketPatched={onTicketPatched} />);
    const select = await screen.findByTestId(testId);
    expect(select).toHaveValue(old);
    fireEvent.change(select, { target: { value: next } });
    await waitFor(() => expect(answer).toBeDefined());
    await act(async () => answer(json({ error: 'No' }, 409)));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByTestId(testId)).toHaveValue(old);
    expect(onTicketPatched).not.toHaveBeenCalled();
  });

  it('an answer that comes when the next ticket is open changes the row it was for, not that ticket', async () => {
    let answer!: (r: Response) => void;
    const onTicketPatched = vi.fn();
    api((url, init) => {
      if (reads(url, init)) return json({ data: makeTicket({ id: url.split('/')[2]!, subject: url }) });
      return init?.method === 'PATCH' ? new Promise<Response>((r) => { answer = r; }) : undefined;
    });
    const props = { assignees: USERS, onTicketPatched };
    const { rerender } = render(<TicketWorkbench ticketId="tk-a" {...props} />);
    fireEvent.change(await screen.findByTestId('ticket-workbench-priority'), { target: { value: 'urgent' } });
    rerender(<TicketWorkbench ticketId="tk-b" {...props} />);
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('/tickets/tk-b'));
    // The next ticket cannot be read again, so nothing would put a wrong value right.
    const before = ticketReads();
    await act(async () => answer(json({ data: { priority: 'urgent' } })));
    expect(screen.getByTestId('ticket-workbench-priority')).toHaveValue('normal');
    expect(ticketReads()).toBe(before);
    expect(onTicketPatched).toHaveBeenCalledWith('tk-a', expect.objectContaining({ priority: 'urgent' }));
  });

  it('a resolution sent for one ticket does not close the form open on the next', async () => {
    let answer!: (r: Response) => void;
    api((url, init) => {
      if (reads(url, init)) return json({ data: makeTicket({ id: url.split('/')[2]!, subject: url }) });
      return init?.method === 'POST' && url.endsWith('/status') ? new Promise<Response>((r) => { answer = r; }) : undefined;
    });
    const { rerender } = render(<TicketWorkbench ticketId="tk-a" assignees={USERS} />);
    fireEvent.change(await screen.findByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    fireEvent.change(screen.getByTestId('ticket-workbench-resolve-note'), { target: { value: 'Fixed A' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));
    rerender(<TicketWorkbench ticketId="tk-b" assignees={USERS} />);
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('/tickets/tk-b'));
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    fireEvent.change(screen.getByTestId('ticket-workbench-resolve-note'), { target: { value: 'Note for B' } });
    await act(async () => answer(json({ success: true })));
    expect(screen.getByTestId('ticket-workbench-resolve-note')).toHaveValue('Note for B');
  });

  it('a pending reason sent for one ticket does not close the form open on the next', async () => {
    let answer!: (r: Response) => void;
    api((url, init) => {
      if (reads(url, init)) return json({ data: makeTicket({ id: url.split('/')[2]!, subject: url }) });
      return init?.method === 'POST' && url.endsWith('/status') ? new Promise<Response>((r) => { answer = r; }) : undefined;
    });
    const { rerender } = render(<TicketWorkbench ticketId="tk-a" assignees={USERS} />);
    fireEvent.change(await screen.findByTestId('ticket-workbench-status'), { target: { value: 'pending' } });
    fireEvent.change(screen.getByTestId('ticket-workbench-pending-reason'), { target: { value: 'Reason for A' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-pending-submit'));
    rerender(<TicketWorkbench ticketId="tk-b" assignees={USERS} />);
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('/tickets/tk-b'));
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'pending' } });
    fireEvent.change(screen.getByTestId('ticket-workbench-pending-reason'), { target: { value: 'Reason for B' } });
    await act(async () => answer(json({ success: true })));
    expect(screen.getByTestId('ticket-workbench-pending-reason')).toHaveValue('Reason for B');
  });
});

describe('the tab the page holds', () => {
  beforeEach(() => setViewport(false));
  const open = async (activeTab: 'conversation' | 'details') => {
    api((url, init) => (reads(url, init) ? json({ data: makeTicket() }) : undefined));
    const onTabChange = vi.fn();
    const view = render(<TicketWorkbench ticketId="tk-1" activeTab={activeTab} onTabChange={onTabChange} />);
    await screen.findByTestId('ticket-workbench-tabs');
    return { onTabChange, ...view };
  };

  it('is the one shown, and a press asks the page for the other', async () => {
    const { onTabChange } = await open('details');
    expect(screen.getByTestId('ticket-workbench-rail')).toBeVisible();
    expect(screen.getByTestId('ticket-workbench-conversation')).not.toBeVisible();
    expect(onTabChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('ticket-workbench-tab-conversation'));
    expect(onTabChange).toHaveBeenCalledWith('conversation');
    expect(screen.getByTestId('ticket-workbench-rail')).toBeVisible();
  });

  it('each tab names its panel, and the panel its tab', async () => {
    await open('details');
    for (const [id, panelId] of [['details', 'ticket-workbench-rail'], ['conversation', 'ticket-workbench-conversation']]) {
      const [tab, panel] = [screen.getByTestId(`ticket-workbench-tab-${id}`), screen.getByTestId(panelId!)];
      expect(panel).toHaveAttribute('role', 'tabpanel');
      expect(panel).toHaveAttribute('aria-labelledby', tab.id);
      if (id === 'details') expect(tab).toHaveAttribute('aria-controls', panel.id);
    }
  });

  it('a wide screen shows both and never asks for a change', async () => {
    setViewport(true);
    api((url, init) => (reads(url, init) ? json({ data: makeTicket() }) : undefined));
    const onTabChange = vi.fn();
    render(<TicketWorkbench ticketId="tk-1" activeTab="details" onTabChange={onTabChange} />);
    fireEvent.change(await screen.findByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    expect(await screen.findByTestId('ticket-workbench-resolve-form')).toBeVisible();
    expect(screen.queryByRole('tablist', { name: 'Ticket sections' })).toBeNull();
    expect(screen.getByTestId('ticket-workbench-rail')).toBeVisible();
    expect(onTabChange).not.toHaveBeenCalled();
  });
});

describe('answers out of order', () => {
  it('a reload asked for before a change never puts the old value back', async () => {
    let slow: ((r: Response) => void) | undefined;
    let priority: 'normal' | 'urgent' = 'normal';
    let hold = false;
    api((url, init) => {
      if (reads(url, init)) return hold ? new Promise<Response>((r) => { slow = r; hold = false; }) : json({ data: makeTicket({ priority }) });
      if (init?.method !== 'PATCH') return undefined;
      priority = 'urgent';
      return json({ data: { priority } });
    });
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" refreshToken={0} />);
    const select = await screen.findByTestId('ticket-workbench-priority');
    hold = true;
    rerender(<TicketWorkbench ticketId="tk-1" refreshToken={1} />);
    await waitFor(() => expect(slow).toBeDefined());
    fireEvent.change(select, { target: { value: 'urgent' } });
    await waitFor(() => expect(select).toHaveValue('urgent'));
    await act(async () => slow!(json({ data: makeTicket({ priority: 'normal' }) })));
    expect(select).toHaveValue('urgent');
  });

  /** Every read of a ticket waits here, in the order asked. */
  const heldReads = () => {
    const waiting: Array<{ id: string; answer: (r: Response) => Promise<void> }> = [];
    const hold = (url: string) => new Promise<Response>((resolve) => {
      waiting.push({ id: url.split('/')[2]!, answer: (r) => act(async () => resolve(r)) });
    });
    return { waiting, hold };
  };

  it('back on a ticket while its change is still being saved: it is shown, also when the reload after the change fails', async () => {
    let saved!: (r: Response) => void;
    const { waiting, hold } = heldReads();
    api((url, init) => {
      if (reads(url, init)) return hold(url);
      return init?.method === 'PATCH' ? new Promise<Response>((r) => { saved = r; }) : undefined;
    });
    const { rerender } = render(<TicketWorkbench ticketId="tk-a" assignees={[]} />);
    await waiting[0]!.answer(json({ data: makeTicket({ id: 'tk-a' }) }));
    fireEvent.change(screen.getByTestId('ticket-workbench-priority'), { target: { value: 'urgent' } });
    rerender(<TicketWorkbench ticketId="tk-b" assignees={[]} />);
    rerender(<TicketWorkbench ticketId="tk-a" assignees={[]} />);
    expect(screen.queryByTestId('ticket-workbench-subject')).toBeNull();
    await act(async () => saved(json({ data: {} })));
    expect(waiting.map((w) => w.id)).toEqual(['tk-a', 'tk-b', 'tk-a', 'tk-a']);
    await waiting[3]!.answer(json({ error: 'busy' }, 503));
    await waiting[2]!.answer(json({ data: makeTicket({ id: 'tk-a', subject: 'A again' }) }));
    expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('A again');
  });

  it('a read asked for earlier never brings back a ticket that was refused since', async () => {
    const { waiting, hold } = heldReads();
    api((url, init) => (reads(url, init) ? hold(url) : undefined));
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" refreshToken={0} />);
    await waiting[0]!.answer(json({ data: makeTicket() }));
    rerender(<TicketWorkbench ticketId="tk-1" refreshToken={1} />);
    rerender(<TicketWorkbench ticketId="tk-1" refreshToken={2} />);
    await waiting[2]!.answer(json({ error: 'Forbidden' }, 403));
    expect(await screen.findByTestId('ticket-workbench-forbidden')).toBeInTheDocument();
    await waiting[1]!.answer(json({ data: makeTicket() }));
    expect(screen.getByTestId('ticket-workbench-forbidden')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-workbench-subject')).toBeNull();
  });
});

describe('a status saved while the next ticket is opened', () => {
  const FORMS: Array<[kind: string, status: string, field: string, submit: string, saved: string]> = [
    ['resolve', 'resolved', 'ticket-workbench-resolve-note', 'ticket-workbench-resolve-submit', 'Ticket resolved'],
    ['pending', 'pending', 'ticket-workbench-pending-reason', 'ticket-workbench-pending-submit', 'Status updated'],
  ];
  const start = async (status: string, field: string, submit: string) => {
    let answer!: (r: Response) => void;
    api((url, init) => {
      if (reads(url, init)) { const id = url.split('/')[2]!; return json({ data: makeTicket({ id, internalNumber: id === 'tk-a' ? 'T-7' : 'T-8', subject: id }) }); }
      return init?.method === 'POST' && url.endsWith('/status') ? new Promise<Response>((r) => { answer = r; }) : undefined;
    });
    // As in the queue: for the ticket in focus the page offers the next one in place of the toast.
    let inFocus: string | null = 'tk-a';
    const resolveToast = (id: string) => id !== inFocus;
    const view = render(<TicketWorkbench ticketId="tk-a" assignees={[]} resolveToast={resolveToast} />);
    fireEvent.change(await screen.findByTestId('ticket-workbench-status'), { target: { value: status } });
    fireEvent.change(screen.getByTestId(field), { target: { value: 'Because' } });
    fireEvent.click(screen.getByTestId(submit));
    await waitFor(() => expect(answer).toBeDefined());
    const next = async () => {
      inFocus = 'tk-b';
      view.rerender(<TicketWorkbench ticketId="tk-b" assignees={[]} resolveToast={resolveToast} />);
      await waitFor(() => expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('tk-b'));
    };
    const close = () => { inFocus = null; view.unmount(); };
    return { ...view, close, next, answer: (r: Response) => act(async () => answer(r)) };
  };
  const toasts = () => showToast.mock.calls.map(([toast]) => toast as { type: string; message: string });

  it.each(FORMS)('%s: no warning, and the message that it was saved names the ticket', async (_kind, status, field, submit, saved) => {
    const view = await start(status, field, submit);
    await view.next();
    expect(toasts()).toEqual([]);
    await view.answer(json({ success: true }));
    expect(toasts()).toEqual([{ type: 'success', message: `Ticket T-7: ${saved}` }]);
  });

  it.each(FORMS)('%s: the same when the ticket was closed', async (_kind, status, field, submit, saved) => {
    const view = await start(status, field, submit);
    view.close();
    expect(toasts()).toEqual([]);
    await view.answer(json({ success: true }));
    expect(toasts()).toEqual([{ type: 'success', message: `Ticket T-7: ${saved}` }]);
  });

  it.each(FORMS)('%s: a refusal names the ticket', async (_kind, status, field, submit) => {
    const view = await start(status, field, submit);
    await view.next();
    await view.answer(json({ error: 'Locked' }, 409));
    expect(toasts()).toEqual([{ type: 'error', message: 'Ticket T-7: Locked' }]);
  });

  it.each(FORMS)('%s: after a refusal on screen the form is unsaved again, and leaving says so', async (_kind, status, field, submit) => {
    const view = await start(status, field, submit);
    await view.answer(json({ error: 'Locked' }, 409));
    expect(toasts()).toEqual([{ type: 'error', message: 'Locked' }]);
    await view.next();
    expect(toasts()[1]).toMatchObject({ type: 'warning' });
  });
});

describe('a message about a ticket that is no longer on screen names it', () => {
  it.each<[string, () => void | Promise<void>]>([
    ['priority', () => { fireEvent.change(screen.getByTestId('ticket-workbench-priority'), { target: { value: 'urgent' } }); }],
    ['assign', () => { fireEvent.change(screen.getByTestId('ticket-workbench-assignee'), { target: { value: 'u-1' } }); }],
    ['delete', async () => {
      fireEvent.click(screen.getByTestId('ticket-workbench-more'));
      fireEvent.click(await screen.findByTestId('ticket-delete-button'));
      fireEvent.click(await screen.findByTestId('ticket-delete-confirm'));
    }],
    ['reply', () => {
      fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'Hello' } });
      fireEvent.click(screen.getByTestId('ticket-composer-send'));
    }],
  ])('%s', async (_what, press) => {
    authState.permissions = [{ resource: 'tickets', action: 'write' }, { resource: 'tickets', action: 'manage' }];
    let answer: ((r: Response) => void) | undefined;
    api((url, init) => {
      if (reads(url, init)) { const id = url.split('/')[2]!; return json({ data: makeTicket({ id, internalNumber: id === 'tk-a' ? 'T-7' : 'T-8', subject: id }) }); }
      return init?.method && init.method !== 'GET' && /^\/tickets\/tk-a(\/(assign|comments))?$/.test(url) ? new Promise<Response>((r) => { answer = r; }) : undefined;
    });
    const props = { assignees: [{ id: 'u-1', name: 'Kim', email: 'k@example.com' }] };
    const { rerender } = render(<TicketWorkbench ticketId="tk-a" {...props} />);
    await screen.findByTestId('ticket-workbench-subject');
    await press();
    await waitFor(() => expect(answer).toBeDefined());
    rerender(<TicketWorkbench ticketId="tk-b" {...props} />);
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('tk-b'));
    await act(async () => answer!(json({ error: 'Refused' }, 409)));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Ticket T-7: Refused' }));
  });
});

describe('the reply being written', () => {
  it('as an internal note is still one after an access refusal and Retry', async () => {
    let status = 200;
    api((url, init) => (reads(url, init) ? (status === 200 ? json({ data: makeTicket() }) : json({ error: 'no' }, status)) : undefined));
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" refreshToken={0} />);
    fireEvent.click(await screen.findByTestId('ticket-composer-tab-internal'));
    fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'Not for the customer' } });
    status = 403;
    rerender(<TicketWorkbench ticketId="tk-1" refreshToken={1} />);
    await screen.findByTestId('ticket-workbench-forbidden');
    status = 200;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByTestId('ticket-composer-input')).toHaveValue('Not for the customer');
    expect(screen.getByTestId('ticket-composer-tab-internal')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('ticket-composer-internal-banner')).toBeInTheDocument();
  });

  it('stays, in the same box, while the window changes its width', async () => {
    api((url, init) => (reads(url, init) ? json({ data: makeTicket() }) : undefined));
    render(<TicketWorkbench ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-composer-tab-internal'));
    const box = screen.getByTestId('ticket-composer-input');
    fireEvent.change(box, { target: { value: 'Half a note' } });
    const same = () => {
      expect(screen.getByTestId('ticket-composer-input')).toBe(box);
      expect(box).toHaveValue('Half a note');
      expect(screen.getByTestId('ticket-composer-tab-internal')).toHaveAttribute('aria-checked', 'true');
    };
    act(() => resizeViewport(false));
    fireEvent.click(screen.getByTestId('ticket-workbench-tab-details'));
    expect(screen.getByTestId('ticket-workbench-conversation')).not.toBeVisible();
    same();
    act(() => resizeViewport(true));
    expect(screen.queryByTestId('ticket-workbench-tabs')).toBeNull();
    expect(screen.getByTestId('ticket-workbench-conversation')).toBeVisible();
    same();
  });
});

it('the subject asks for the smaller size on a phone', async () => {
  api((url, init) => (reads(url, init) ? json({ data: makeTicket() }) : undefined));
  render(<TicketWorkbench ticketId="tk-1" />);
  expect(await screen.findByTestId('ticket-workbench-subject')).toHaveClass('max-sm:text-base');
});

it('a file the server refuses late, and a reply sent late, name their ticket', async () => {
  let answer!: (r: Response) => void;
  api((url, init) => {
    if (reads(url, init)) { const id = url.split('/')[2]!; return json({ data: makeTicket({ id, internalNumber: id === 'tk-a' ? 'T-7' : 'T-8', subject: id }) }); }
    return url === '/tickets/tk-a/attachments' && init?.method === 'POST' ? new Promise<Response>((r) => { answer = r; }) : undefined;
  });
  const { rerender } = render(<TicketWorkbench ticketId="tk-a" />);
  fireEvent.change(await screen.findByTestId('ticket-composer-file-input'), { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } });
  await waitFor(() => expect(answer).toBeDefined());
  rerender(<TicketWorkbench ticketId="tk-b" />);
  await waitFor(() => expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('tk-b'));
  await act(async () => answer(json({ error: 'Too large' }, 413)));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/^Ticket T-7: /) })));
});

describe('what is typed in the resolve and pending forms', () => {
  const BOXES = [['resolved', 'ticket-workbench-resolve-note'], ['pending', 'ticket-workbench-pending-reason']] as const;
  const pick = (status: string) => fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: status } });
  const type = (box: string, value: string) => fireEvent.change(screen.getByTestId(box), { target: { value } });
  const cancel = (box: string) => fireEvent.click(within(screen.getByTestId(box).parentElement!).getByRole('button', { name: 'Cancel' }));

  it.each(BOXES)('%s: a key does not render the comments again', async (status, box) => {
    let rowRenders = 0;
    const comment = {
      id: 'c-1', userId: 'u-1', portalUserId: null, authorName: 'Tech', authorType: 'internal', commentType: 'comment',
      get content() { rowRenders += 1; return 'Looked at it'; },
      isPublic: true, oldValue: null, newValue: null, createdAt: '2026-06-01T11:00:00.000Z', attachments: [],
    };
    api((url, init) => (reads(url, init) ? json({ data: makeTicket({ comments: [comment as never] }) }) : undefined));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByText('Looked at it');
    pick(status);
    await act(async () => {});
    expect(rowRenders).toBeGreaterThan(0);
    rowRenders = 0;
    type(box, 'D');
    type(box, 'Do');
    expect(screen.getByTestId(box)).toHaveValue('Do');
    expect(rowRenders).toBe(0);
  });

  it('Cancel keeps the note and drops the reason', async () => {
    api((url, init) => (reads(url, init) ? json({ data: makeTicket() }) : undefined));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-workbench-status');
    for (const [status, box] of BOXES) { pick(status); type(box, 'Half'); cancel(box); pick(status); }
    expect(screen.getByTestId('ticket-workbench-resolve-note')).toHaveValue('Half');
    expect(screen.getByTestId('ticket-workbench-pending-reason')).toHaveValue('');
  });

  it.each(BOXES)('%s: another ticket starts empty', async (status, box) => {
    api((url, init) => (reads(url, init) ? json({ data: makeTicket({ id: url.split('/')[2]!, subject: url }) }) : undefined));
    const { rerender } = render(<TicketWorkbench ticketId="tk-a" assignees={[]} />);
    await screen.findByTestId('ticket-workbench-status');
    pick(status);
    type(box, 'For A');
    rerender(<TicketWorkbench ticketId="tk-b" assignees={[]} />);
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('/tickets/tk-b'));
    expect(screen.queryByTestId(box)).toBeNull();
    pick(status);
    expect(screen.getByTestId(box)).toHaveValue('');
  });

  it.each(BOXES)('%s: a save that fails, and a reload that takes the ticket away, keep it', async (status, box) => {
    let refused = false;
    api((url, init) => (reads(url, init) ? (refused ? json({}, 403) : json({ data: makeTicket() })) : init?.method === 'POST' ? Promise.reject(new TypeError('Failed to fetch')) : undefined));
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" assignees={[]} refreshToken={0} />);
    await screen.findByTestId('ticket-workbench-status');
    pick(status);
    type(box, 'Half');
    fireEvent.click(screen.getByTestId(status === 'resolved' ? 'ticket-workbench-resolve-submit' : 'ticket-workbench-pending-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByTestId(box)).toHaveValue('Half');
    refused = true;
    rerender(<TicketWorkbench ticketId="tk-1" assignees={[]} refreshToken={1} />);
    await screen.findByTestId('ticket-workbench-forbidden');
    refused = false;
    rerender(<TicketWorkbench ticketId="tk-1" assignees={[]} refreshToken={2} />);
    expect(await screen.findByTestId(box)).toHaveValue('Half');
  });
});

describe('back in the window', () => {
  // Only the date stands still: what was read is as old as a case says.
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });
  const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
  const comeBack = () => act(async () => {
    // A browser says it twice: the tab is visible again, and the window has the focus.
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });

  it('shows what a colleague has changed meanwhile, with one read and no loading state', async () => {
    let ticket = makeTicket();
    api((url, init) => (reads(url, init) ? json({ data: ticket }) : undefined));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-workbench-priority');
    const before = ticketReads();
    ticket = makeTicket({ priority: 'urgent', description: 'Now error 50.' });
    later(31);
    await comeBack();
    expect(ticketReads()).toBe(before + 1);
    expect(screen.getByTestId('ticket-workbench-priority')).toHaveValue('urgent');
    expect(screen.getByText('Now error 50.')).toBeInTheDocument();
    later(31);
    await comeBack();
    expect(ticketReads()).toBe(before + 2);
  });

  it('within half a minute of any read of the ticket nothing is asked, and what the person does is still read at once', async () => {
    api((url, init) => {
      if (reads(url, init)) return json({ data: makeTicket() });
      return init?.method === 'PATCH' ? json({ data: { priority: 'high' } }) : undefined;
    });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    const priority = await screen.findByTestId('ticket-workbench-priority');
    const opened = ticketReads();
    later(20);
    await comeBack();
    expect(ticketReads()).toBe(opened);
    await act(async () => { fireEvent.change(priority, { target: { value: 'high' } }); });
    await waitFor(() => expect(ticketReads()).toBe(opened + 1));
    later(20);
    await comeBack();
    expect(ticketReads()).toBe(opened + 1);
    later(10);
    await comeBack();
    expect(ticketReads()).toBe(opened + 2);
  });

  it('a change whose read failed is read at the next return, however soon', async () => {
    let status = 200;
    api((url, init) => {
      if (reads(url, init)) return json({ data: makeTicket() }, status);
      return init?.method === 'PATCH' ? json({ data: { priority: 'high' } }) : undefined;
    });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    const priority = await screen.findByTestId('ticket-workbench-priority');
    const opened = ticketReads();
    status = 503;
    await act(async () => { fireEvent.change(priority, { target: { value: 'high' } }); });
    await waitFor(() => expect(ticketReads()).toBe(opened + 1));
    status = 200;
    later(5);
    await comeBack();
    expect(ticketReads()).toBe(opened + 2);
  });

  it('keeps everything that is being typed', async () => {
    let ticket = makeTicket();
    api((url, init) => (reads(url, init) ? json({ data: ticket }) : undefined));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    const reply = await screen.findByTestId('ticket-composer-input');
    fireEvent.change(reply, { target: { value: 'Half a reply' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-description-edit-btn'));
    const description = screen.getByTestId('ticket-workbench-description-textarea');
    fireEvent.change(description, { target: { value: 'Half a description' } });
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    const note = screen.getByTestId('ticket-workbench-resolve-note');
    fireEvent.change(note, { target: { value: 'Half a note' } });
    // Last: the subject is saved when its field loses the focus.
    fireEvent.click(screen.getByTestId('ticket-workbench-subject-edit-btn'));
    const subject = screen.getByTestId('ticket-workbench-subject-edit');
    fireEvent.change(subject, { target: { value: 'Half a subject' } });
    ticket = makeTicket({ priority: 'urgent', subject: 'Theirs', description: 'Theirs too' });
    later(31);
    await comeBack();
    expect(screen.getByTestId('ticket-workbench-priority')).toHaveValue('urgent');
    expect(reply).toHaveValue('Half a reply');
    expect(reply).toBeInTheDocument();
    expect(subject).toHaveValue('Half a subject');
    expect(subject).toBeInTheDocument();
    expect(description).toHaveValue('Half a description');
    expect(description).toBeInTheDocument();
    expect(note).toHaveValue('Half a note');
    expect(note).toBeInTheDocument();
  });

  it('a read that fails says nothing and changes nothing', async () => {
    let status = 200;
    api((url, init) => (reads(url, init) ? (status === 200 ? json({ data: makeTicket() }) : json({ error: 'no' }, status)) : undefined));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-workbench-subject');
    status = 503;
    const before = ticketReads();
    later(31);
    await comeBack();
    expect(ticketReads()).toBe(before + 1);
    expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('Printer is down');
    expect(screen.queryByTestId('ticket-workbench-refresh-failed')).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
  });
});

describe('canned responses that cannot be loaded', () => {
  const TEMPLATE = { id: 'tpl-1', name: 'Greeting', body: 'Hello', category: null, sortOrder: 0, isActive: true };
  const route = (canned: () => Response | Promise<Response>) => api((url, init) => {
    if (reads(url, init)) return json({ data: makeTicket() });
    return url === '/ticket-response-templates' ? canned() : undefined;
  });
  const asks = () => fetchMock.mock.calls.filter(([url]) => url === '/ticket-response-templates').length;

  it('the picker stays, says so, and offers to try again', async () => {
    let works = false;
    route(() => (works ? json({ data: [TEMPLATE] }) : json({}, 500)));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    expect(await screen.findByTestId('canned-picker-failed')).toHaveAccessibleName('Canned response: Canned responses could not be loaded.');
    fireEvent.click(screen.getByTestId('canned-picker-failed'));
    expect(screen.getByText('Canned responses could not be loaded.')).toBeInTheDocument();
    const before = asks();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Retry' }));
    await waitFor(() => expect(asks()).toBe(before + 1));
    expect(await screen.findByTestId('canned-picker-failed')).toBeInTheDocument();
    works = true;
    fireEvent.click(screen.getByTestId('canned-picker-failed'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Retry' }));
    const picker = await screen.findByTestId('canned-picker-button');
    expect(screen.queryByTestId('canned-picker-failed')).toBeNull();
    // The pressed control is gone: the focus is on what took its place.
    await waitFor(() => expect(picker).toHaveFocus());
  });

  it('a try that fails is said, and a second press while it runs asks nothing', async () => {
    let answer: ((r: Response) => void) | undefined;
    let hold = false;
    route(() => (hold ? new Promise<Response>((r) => { answer = r; }) : json({}, 500)));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    const failed = await screen.findByTestId('canned-picker-failed');
    hold = true;
    const press = () => { fireEvent.click(screen.getByTestId('canned-picker-failed')); fireEvent.click(screen.getByRole('menuitem')); };
    press();
    const before = asks();
    press();
    expect(asks()).toBe(before);
    await act(async () => answer!(json({}, 500)));
    expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'Canned responses could not be loaded.' });
    expect(failed).toBeInTheDocument();
  });

  it('a partner person limited to some organizations may not have them: no picker, no message', async () => {
    authState.partnerWide = false;
    route(() => json({}, 403));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-composer-input');
    await act(async () => {});
    expect(screen.queryByTestId('canned-picker-failed')).toBeNull();
  });

  it('a refusal offers no Retry, also when the page did not know of it; any other failure does', async () => {
    let status = 403;
    route(() => json({}, status));
    const { unmount } = render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-composer-input');
    await act(async () => {});
    expect(asks()).toBeGreaterThan(0);
    expect(screen.queryByTestId('canned-picker-failed')).toBeNull();
    expect(screen.queryByTestId('canned-picker-button')).toBeNull();
    unmount();
    status = 404;
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    expect(await screen.findByTestId('canned-picker-failed')).toBeInTheDocument();
  });

  it('a partner without any: no picker', async () => {
    route(() => json({ data: [] }));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-composer-input');
    await act(async () => {});
    expect(screen.queryByTestId('canned-picker-failed')).toBeNull();
    expect(screen.queryByTestId('canned-picker-button')).toBeNull();
  });
});

describe('the organizations', () => {
  const asked = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/orgs/organizations')).length;
  const names = () => within(screen.getByTestId('ticket-workbench-move-org-select')).getAllByRole('option').map((o) => o.textContent);
  const status = () => screen.getByTestId('ticket-workbench-move-org-reading');
  const open = async () => {
    fireEvent.click(await screen.findByTestId('ticket-workbench-more'));
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org'));
    return screen.findByTestId('ticket-workbench-move-org-select');
  };
  let organizations: () => Response | Promise<Response>;
  beforeEach(() => {
    organizations = () => json({ data: [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-3', name: 'Initech' }] });
    api((url, init) => {
      if (reads(url, init)) return json({ data: makeTicket() });
      return url.startsWith('/orgs/organizations') ? organizations() : undefined;
    });
  });

  it('are read when the window to move opens, not before; the choice says so and offers nothing older meanwhile', async () => {
    let arrive: (r: Response) => void = () => {};
    organizations = () => new Promise<Response>((resolve) => { arrive = resolve; });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-workbench-more');
    await act(async () => {});
    expect(asked()).toBe(0);
    const select = await open();
    expect(names()).toEqual(['Select organization…']);
    expect(status()).toHaveTextContent('Loading…');
    expect(asked()).toBe(1);
    select.focus();
    await act(async () => { arrive(json({ data: [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-3', name: 'Initech' }] })); });
    expect(names()).toEqual(['Select organization…', 'Initech']);
    expect(status()).toBeEmptyDOMElement();
    expect(select).toHaveFocus();
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org-cancel'));
    await open();
    expect(asked()).toBe(2);
  });

  it('closed while they are read, the next window says it after it is there, so that it is read out', async () => {
    organizations = () => new Promise<Response>(() => {});
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await open();
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org-cancel'));
    const changes: MutationRecord[] = [];
    const watch = new MutationObserver((records) => changes.push(...records));
    watch.observe(document.body, { childList: true, subtree: true });
    await open();
    await act(async () => {});
    changes.push(...watch.takeRecords());
    watch.disconnect();
    expect(status()).toHaveTextContent('Loading…');
    expect(changes.some((c) => c.target === status() && c.addedNodes.length > 0)).toBe(true);
  });

  it('a read that fails keeps the list of the page', async () => {
    organizations = () => json({}, 500);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await open();
    await act(async () => {});
    expect(names()).toEqual(['Select organization…', 'Globex']);
  });

  it('without a list on the page the choice says that it is being read, and nothing can be moved', async () => {
    useOrgStore.setState({ organizations: [], organizationsLoaded: false });
    let arrive: (r: Response) => void = () => {};
    organizations = () => new Promise<Response>((resolve) => { arrive = resolve; });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    const select = await open();
    await act(async () => {});
    expect(names()).toEqual(['Select organization…']);
    expect(status()).toHaveTextContent('Loading…');
    fireEvent.change(select, { target: { value: '' } });
    expect(screen.getByTestId('ticket-workbench-move-org-confirm')).toBeDisabled();
    await act(async () => { arrive(json({ data: [{ id: 'org-3', name: 'Initech' }] })); });
    expect(names()).toEqual(['Select organization…', 'Initech']);
    expect(status()).toBeEmptyDOMElement();
  });

  it('a ticket whose organization the page does not know reads them for its currency, once', async () => {
    useOrgStore.setState({ organizations: [{ id: 'org-9', name: 'Other' }] as Organization[] });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-workbench-more');
    await waitFor(() => expect(asked()).toBe(1));
    await act(async () => {});
    expect(asked()).toBe(1);
  });
});

describe('moving the ticket to another organization', () => {
  const orgs = json({ data: [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Globex' }] });
  const LINKED = makeTicket({ deviceId: 'd-1', deviceHostname: 'PRN-01', requesterContactId: 'c-1' });
  const open = async () => {
    fireEvent.click(await screen.findByTestId('ticket-workbench-more'));
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org'));
    return screen.findByTestId('ticket-workbench-move-org-form');
  };
  const route = (ticket: ReturnType<typeof makeTicket>, links: () => Response) => api((url, init) => {
    if (reads(url, init)) return json({ data: ticket });
    if (url.startsWith('/orgs/organizations')) return orgs;
    if (url === '/tickets/tk-1/ai-drafts') return json({ data: [] });
    return url === '/tickets/tk-1/links' ? links() : undefined;
  });

  it('names what is lost', async () => {
    route(LINKED, () => json({ data: [{ id: 'k-1' }, { id: 'k-2' }] }));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    const form = await open();
    expect(within(form).getByTestId('ticket-move-loses-device')).toHaveTextContent('PRN-01');
    expect(within(form).getByTestId('ticket-move-loses-contact')).toHaveTextContent("The requester's contact. Their name and email stay on the ticket.");
    await waitFor(() => expect(within(form).getByTestId('ticket-move-loses-links')).toHaveTextContent('Links to related tickets: 2'));
    expect(within(form).getByTestId('ticket-workbench-move-org-select')).toHaveAccessibleDescription(/PRN-01/);
  });

  it('a ticket with nothing to lose: no list', async () => {
    route(makeTicket(), () => json({ data: [] }));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    const form = await open();
    await waitFor(() => expect(within(form).queryByTestId('ticket-move-loses')).toBeNull());
  });

  it('links that cannot be counted are still named', async () => {
    route(makeTicket(), () => json({}, 500));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    const form = await open();
    await act(async () => {});
    expect(within(form).getByTestId('ticket-move-loses-links')).toHaveTextContent('Links to related tickets, if it has any');
    expect(within(form).queryByTestId('ticket-move-loses-device')).toBeNull();
  });

  describe('the drafts of the assistant', () => {
    const draft = (id: string) => ({ id, kind: 'reply', content: 'Hello', createdAt: '2027-01-01T00:00:00Z' });
    const view = (drafts: () => Response | Promise<Response>) => {
      api((url, init) => {
        if (reads(url, init)) return json({ data: makeTicket() });
        if (url.startsWith('/orgs/organizations')) return orgs;
        if (url === '/tickets/tk-1/links') return json({ data: [] });
        return url === '/tickets/tk-1/ai-drafts' ? drafts() : undefined;
      });
      render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    };
    const line = () => screen.queryByTestId('ticket-move-loses-drafts');

    it('are read when the window opens, and again the next time; the line waits for them', async () => {
      let answer: () => Response | Promise<Response> = () => json({ data: [draft('d-1')] });
      view(() => answer());
      await screen.findByTestId('ticket-workbench-more');
      await act(async () => {});
      let arrive: (res: Response) => void = () => {};
      answer = () => new Promise<Response>((resolve) => { arrive = resolve; });
      await open();
      await act(async () => {});
      expect(line()).toBeNull();
      await act(async () => { arrive(json({ data: [draft('d-1'), draft('d-2')] })); });
      expect(line()).toHaveTextContent('Drafts discarded: 2');
      fireEvent.click(screen.getByTestId('ticket-workbench-move-org-cancel'));
      answer = () => json({ data: [] });
      await open();
      await waitFor(() => expect(screen.queryByTestId('ticket-move-loses')).toBeNull());
      expect(showToast).not.toHaveBeenCalled();
    });

    it.each([
      ['a server error', () => json({}, 500)],
      ['no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
      ['an answer without a list', () => json({ success: true })],
    ])('%s: it says that it could not check, and does not show the number of before', async (_name, failed) => {
      let answer: () => Response | Promise<Response> = () => json({ data: [draft('d-1')] });
      view(() => answer());
      await screen.findByTestId('ticket-workbench-more');
      await act(async () => {});
      answer = failed;
      await open();
      await waitFor(() => expect(line()).toHaveTextContent('Could not check for AI drafts. The move deletes them if there are any.'));
      expect(showToast).not.toHaveBeenCalled();
    });

    it('a window that was closed meanwhile says nothing', async () => {
      let answer: () => Response | Promise<Response> = () => json({ data: [] });
      view(() => answer());
      await screen.findByTestId('ticket-workbench-more');
      await act(async () => {});
      let fail: (err: Error) => void = () => {};
      answer = () => new Promise<Response>((_resolve, reject) => { fail = reject; });
      await open();
      fireEvent.click(screen.getByTestId('ticket-workbench-move-org-cancel'));
      await act(async () => { fail(new TypeError('Failed to fetch')); });
      expect(showToast).not.toHaveBeenCalled();
    });
  });

  it.each([['moved', () => json({ data: {} })], ['not known whether it moved', () => Promise.reject(new TypeError('Failed to fetch'))]])('%s: the list is told', async (_name, answer) => {
    const onChanged = vi.fn();
    api((url, init) => {
      if (reads(url, init)) return json({ data: LINKED });
      if (url.startsWith('/orgs/organizations')) return orgs;
      return url === '/tickets/tk-1/move-org' ? answer() : undefined;
    });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} onChanged={onChanged} />);
    await open();
    fireEvent.change(screen.getByTestId('ticket-workbench-move-org-select'), { target: { value: 'org-2' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });
});

describe('from the resolve form to the linked alerts', () => {
  const withAlert = makeTicket({ alertLinks: [{ id: 'l-1', alertId: 'al-1', linkType: 'attached', alertTitle: 'Disk full', alertSeverity: 'high', alertStatus: 'active' } as never] });

  it.each([['beside each other', true], ['on two tabs', false]])('%s: the alert has the focus, and the note stays', async (_name, wide) => {
    setViewport(wide);
    authState.permissions = [...TECHNICIAN, { resource: 'alerts', action: 'read' }];
    api((url, init) => (reads(url, init) ? json({ data: withAlert }) : undefined));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    fireEvent.change(await screen.findByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    fireEvent.change(screen.getByTestId('ticket-workbench-resolve-note'), { target: { value: 'Half' } });
    fireEvent.click(screen.getByTestId('ticket-resolve-show-alerts'));
    await waitFor(() => expect(screen.getByTestId('ticket-alert-link-al-1')).toHaveFocus());
    expect(screen.getByTestId('ticket-workbench-rail')).toBeVisible();
    expect(screen.getByTestId('ticket-workbench-resolve-note')).toHaveValue('Half');
  });

  it('without the right to open alerts the row itself has it', async () => {
    api((url, init) => (reads(url, init) ? json({ data: withAlert }) : undefined));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    fireEvent.change(await screen.findByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    fireEvent.click(screen.getByTestId('ticket-resolve-show-alerts'));
    await waitFor(() => expect(screen.getByTestId('ticket-alert-al-1')).toHaveFocus());
  });
});
