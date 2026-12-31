const setPageContext = vi.hoisted(() => vi.fn());
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext }) }));
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetTicketSessionStoreForTests, useTicketSessionStore } from '../../stores/ticketSessionStore';
import TicketWorkbench from './TicketWorkbench';
import { fetchWithAuth } from '../../stores/auth';

import type { TicketDetail } from './ticketConfig';
import { clearTicketComposerDrafts } from '../../lib/ticketComposerDrafts';

// Mutable grant set read by usePermissions() (via the selector form). Delete is
// tickets:manage-gated; most tests run without it, delete tests opt in.
type Perm = { resource: string; action: string };
const authState = vi.hoisted(() => ({ permissions: [] as Perm[] }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
  // Selector hook stub — the composer reads the signed-in agent's name for the
  // {{agent_name}} canned-response variable; usePermissions reads user.permissions.
  useAuthStore: Object.assign((selector: (s: { user: { name: string; permissions: Perm[] } | null }) => unknown) =>
    selector({ user: { name: 'Test Agent', permissions: authState.permissions } }), { subscribe: vi.fn(), getState: () => ({ sessionGeneration: 1 }) })
}));

// Stub only fetchTicketConfig; the real display/grouping helpers run unchanged.
// Capture the props the rail hands the parts card (#3775: the ticket org's currency).
const partsCardProps = vi.hoisted(() => ({ last: null as null | { ticketId: string; currencyCode?: string; readOnly?: boolean } }));
vi.mock('./TicketPartsCard', () => ({
  default: (p: { ticketId: string; currencyCode?: string; readOnly?: boolean }) => { partsCardProps.last = p; return <div data-testid="ticket-parts-card-stub" />; },
}));

// Stubbed for the same reason TicketPartsCard is: this suite is not testing the
// checklist. It matters more here, though — the real card self-fetches, and this
// file's catch-all fetch mock answers unknown URLs with `{success:true}`, which
// the checklist client correctly rejects as a failed load. That reports
// `known: false`, and the resolve/close gate then fails CLOSED (by design,
// #5808 W01), which would block the status changes these tests assert. The
// checklist's own behaviour is covered by TicketChecklistCard.test.tsx and
// TicketWorkbench.checklistConfirm.test.tsx.
const checklistCardProps = vi.hoisted(() => ({ last: null as null | { ticketId: string; readOnly?: boolean } }));
vi.mock('./TicketChecklistCard', () => ({
  default: (p: { ticketId: string; readOnly?: boolean }) => { checklistCardProps.last = p; return <div data-testid="ticket-checklist-card-stub" />; },
}));

// Same reason as the checklist: the links card self-fetches /tickets/:id/links.
// Its own behaviour lives in TicketLinksCard.test.tsx; here we only assert it is
// mounted beside the checklist and handed the ticket.
const linksCardProps = vi.hoisted(() => ({ last: null as null | { ticketId: string; orgId?: string; ticketType?: string; canWrite?: boolean } }));
vi.mock('./TicketLinksCard', () => ({
  default: (p: { ticketId: string; orgId?: string; ticketType?: string; canWrite?: boolean }) => { linksCardProps.last = p; return <div data-testid="ticket-links-card-stub" />; },
}));

// The real button self-gates on the Wisp flag + grant (its own suite covers
// that); here we only assert the header mounts it with the ticket's ref.
vi.mock('@/components/wisp/WispTalkButton', () => ({
  default: ({ kind, id, orgId, label }: { kind: string; id: string; orgId: string | null; label: string }) => (
    <div data-testid="wisp-talk-button-mock" data-kind={kind} data-id={id} data-org={orgId ?? ''} data-label={label} />
  ),
}));

vi.mock('../../lib/ticketConfigApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/ticketConfigApi')>();
  return { ...actual, fetchTicketConfig: vi.fn().mockResolvedValue(null) };
});

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

const makeTicket = (overrides: Partial<TicketDetail> = {}): TicketDetail => ({
  id: 'tk-1',
  internalNumber: 'T-2026-0001',
  subject: 'Printer is down',
  status: 'open',
  priority: 'normal',
  source: 'portal',
  orgId: 'org-1',
  orgName: 'Acme Corp',
  deviceId: null,
  deviceHostname: null,
  assignedTo: null,
  assigneeName: null,
  categoryId: null,
  dueDate: null,
  tags: [],
  slaBreachedAt: null,
  firstResponseAt: null,
  createdAt: '2026-06-01T10:00:00.000Z',
  updatedAt: '2026-06-01T10:00:00.000Z',
  description: null,
  submittedBy: null,
  submitterName: 'Pat',
  submitterEmail: null,
  pendingReason: null,
  resolutionNote: null,
  resolvedAt: null,
  comments: [],
  alertLinks: [],
  ...overrides
});


// Join live (#13240 W08): the workbench wiring of useAssistLive.
const assist = { entryPoint: 'form' as const, wantsPerson: false, blocking: false, ownerDisplayName: 'Pat Doe', deviceHostname: 'PAT-LAPTOP', contactHint: null, hasConversation: false };
const comment = (id: string, content: string) => ({
  id, userId: null, portalUserId: 'p-1', authorName: 'Pat Doe', authorType: 'portal_user', commentType: 'comment' as const,
  content, isPublic: true, oldValue: null, newValue: null, createdAt: '2026-12-07T10:00:00.000Z',
});

let detail: TicketDetail;
let others: Record<string, TicketDetail> = {};
// A GET for an id in `holdNext` is held (answered with the copy at request time) until released.
const holdNext = new Set<string>();
let held: Array<() => void> = [];
const presenceOk = () => makeJsonResponse({ claimId: 'c1', live: { name: 'Test Agent' }, previous: null, expiresInMs: 45_000 });
function mockApi() {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const match = url.match(/^\/tickets\/([^/?]+)$/);
    if (match && method === 'GET') {
      const id = match[1];
      const copy = structuredClone(id === detail.id ? detail : others[id]);
      if (holdNext.delete(id)) return new Promise<Response>((resolve) => { held.push(() => resolve(makeJsonResponse({ data: copy }))); });
      return makeJsonResponse({ data: copy });
    }
    if (url.includes('/assist-presence') && method === 'PUT') return presenceOk();
    if (url.includes('/assist-presence') && method === 'DELETE') return { ok: true, status: 204, json: vi.fn().mockResolvedValue(null) } as unknown as Response;
    if (url.endsWith('/attachments')) return makeJsonResponse({ data: { id: 'file1' } });
    return makeJsonResponse({ success: true });
  });
}
const gets = (path: string) => fetchMock.mock.calls.filter(([u, init]) => String(u) === path && (!init?.method || init.method === 'GET')).length;
const grantWrite = () => { authState.permissions = [{ resource: 'tickets', action: 'write' }]; };

async function renderWorkbench() {
  render(<TicketWorkbench ticketId={detail.id} />);
  await screen.findByTestId('ticket-workbench');
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.clearAllMocks();
  resetTicketSessionStoreForTests();
  clearTicketComposerDrafts();
  authState.permissions = [];
  detail = makeTicket({ source: 'assist' as never, assist });
  others = {};
  holdNext.clear();
  held = [];
  mockApi();
});
afterEach(() => { resetTicketSessionStoreForTests(); vi.useRealTimers(); });

describe('TicketWorkbench Join live', () => {
  it('Join live appears only on Assist tickets', async () => {
    grantWrite();
    await renderWorkbench();
    expect(screen.getByTestId('ticket-assist-live-toggle')).toHaveTextContent('Join live');
  });

  it.each([
    ['a ticket without an Assist request', () => { detail = makeTicket({ assist: null }); }],
    ['a closed Assist ticket', () => { detail = makeTicket({ assist, status: 'closed' }); }],
  ])('Join live is absent on %s', async (_label, arrange) => {
    grantWrite();
    arrange();
    await renderWorkbench();
    expect(screen.queryByTestId('ticket-assist-live-toggle')).toBeNull();
  });

  it('Join live is absent without ticket write permission', async () => {
    await renderWorkbench();
    expect(screen.queryByTestId('ticket-assist-live-toggle')).toBeNull();
  });

  it('typing while joined is never interrupted or reset by the feed reload', async () => {
    grantWrite();
    await renderWorkbench();
    await act(async () => { fireEvent.click(screen.getByTestId('ticket-assist-live-toggle')); });
    expect(screen.getByTestId('ticket-assist-live-toggle')).toHaveTextContent('Leave');
    expect(screen.getByTestId('ticket-assist-live-status')).toHaveTextContent('You are live with Pat Doe.');

    const box = document.querySelector<HTMLTextAreaElement>('[data-testid="ticket-composer"] textarea')!;
    box.focus();
    fireEvent.change(box, { target: { value: 'Can you try restarting' } });
    box.setSelectionRange(10, 10);
    const triageBefore = gets(`/tickets/${detail.id}/triage-suggestion`);
    const ticketBefore = gets(`/tickets/${detail.id}`);

    // Two quiet ticks: the ticket is read again, nothing else moves.
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(gets(`/tickets/${detail.id}`)).toBe(ticketBefore + 2);
    expect(gets(`/tickets/${detail.id}/triage-suggestion`)).toBe(triageBefore);

    // The person replies in Assist: the next tick shows it.
    detail = { ...detail, comments: [comment('c-1', 'It is still broken')] };
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(await screen.findByTestId('ticket-comment-c-1')).toHaveTextContent('It is still broken');

    // The draft, its caret and the focus all survive every reload.
    const after = document.querySelector<HTMLTextAreaElement>('[data-testid="ticket-composer"] textarea')!;
    expect(after).toBe(box);
    expect(after.value).toBe('Can you try restarting');
    expect(document.activeElement).toBe(after);
    expect(after.selectionStart).toBe(10);
  });

  it.each(['switch', 'unmount'])('keeps the claim on %s', async action => {
    others['tk-2'] = makeTicket({ id: 'tk-2' });
    grantWrite();
    const { rerender, unmount } = render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    await act(async () => { fireEvent.click(screen.getByTestId('ticket-assist-live-toggle')); });
    if (action === 'switch') await act(async () => rerender(<TicketWorkbench ticketId="tk-2" />));
    else unmount();
    const deletes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([u]) => String(u));
    expect(deletes).toEqual([]);
    expect(useTicketSessionStore.getState().claimed).toBe('tk-1');
    expect(useTicketSessionStore.getState().carried?.ticketId).toBe('tk-1');
  });

  it('Leave live releases exactly the current claim', async () => {
    grantWrite();
    await renderWorkbench();
    const toggle = () => fireEvent.click(screen.getByTestId('ticket-assist-live-toggle'));
    await act(async () => { toggle(); });
    await act(async () => { toggle(); });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE'))
      .toEqual([['/tickets/tk-1/assist-presence?claim=c1', { method: 'DELETE' }]]);
    expect(useTicketSessionStore.getState().claimed).toBeNull();
  });

  async function joinAndSeeOwnPresence() {
    grantWrite();
    const view = render(<TicketWorkbench ticketId={detail.id} />);
    await screen.findByTestId('ticket-workbench');
    await act(async () => { fireEvent.click(screen.getByTestId('ticket-assist-live-toggle')); });
    // While joined, the 3 s reads see this user's own presence on the ticket.
    detail = { ...detail, assist: { ...assist, live: { name: 'Test Agent', self: true } } };
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByTestId('ticket-assist-live-toggle')).toHaveTextContent('Leave live');
    return view;
  }
  const leaveLive = async () => {
    await act(async () => { fireEvent.click(screen.getByTestId('ticket-assist-live-toggle')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  };
  const onRequest = (hook: (url: string, method: string) => Response | undefined) => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => hook(String(input), init?.method ?? 'GET') ?? base(input, init));
  };

  it('after Leave live, offers Join live from the read after the release (#14036)', async () => {
    await joinAndSeeOwnPresence();
    onRequest((url, method) => {
      if (url.includes('/assist-presence') && method === 'DELETE') detail = { ...detail, assist: { ...assist, live: null } };
      return undefined;
    });
    const readsBefore = gets(`/tickets/${detail.id}`);
    await leaveLive();
    expect(useTicketSessionStore.getState().claimed).toBeNull();
    expect(gets(`/tickets/${detail.id}`)).toBe(readsBefore + 1);
    expect(screen.getByTestId('ticket-assist-live-toggle')).toHaveTextContent('Join live');
  });

  it('keeps Join live when the read after the release fails: the old presence still names the claim left (#14036)', async () => {
    await joinAndSeeOwnPresence();
    onRequest((url, method) => {
      if (url === `/tickets/${detail.id}` && method === 'GET') return makeJsonResponse({ error: 'boom' }, false, 500);
      return undefined;
    });
    await leaveLive();
    expect(useTicketSessionStore.getState().claimed).toBeNull();
    expect(screen.getByTestId('ticket-assist-live-toggle')).toHaveTextContent('Join live');
  });

  it('when the release fails, a later read that still shows this user live offers Continue live here (#14036)', async () => {
    const { rerender } = await joinAndSeeOwnPresence();
    onRequest((url, method) => {
      if (url.includes('/assist-presence') && method === 'DELETE') return makeJsonResponse({ error: 'unavailable' }, false, 503);
      return undefined;
    });
    await leaveLive();
    // The same answer as before the leave: the claim is still this client's own.
    expect(screen.getByTestId('ticket-assist-live-toggle')).toHaveTextContent('Join live');
    // A fresh read (here, after another reply) that still says this user is live.
    detail = { ...detail, comments: [comment('c-9', 'Any news?')] };
    rerender(<TicketWorkbench ticketId={detail.id} refreshToken={1} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(await screen.findByTestId('ticket-comment-c-9')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-assist-live-toggle')).toHaveTextContent('Continue live here');
  });

  it('never shows "Continue live here" for the claim being left while the release is in flight (#14036)', async () => {
    grantWrite();
    await renderWorkbench();
    await act(async () => { fireEvent.click(screen.getByTestId('ticket-assist-live-toggle')); });
    detail = { ...detail, assist: { ...assist, live: { name: 'Test Agent', self: true } } };
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });

    let release: () => void = () => {};
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).includes('/assist-presence') && init?.method === 'DELETE') {
        await new Promise<void>((resolve) => { release = resolve; });
        detail = { ...detail, assist: { ...assist, live: null } };
      }
      return base(input, init);
    });
    await act(async () => { fireEvent.click(screen.getByTestId('ticket-assist-live-toggle')); });
    expect(screen.getByTestId('ticket-assist-live-toggle')).toHaveTextContent('Join live');
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByTestId('ticket-assist-live-toggle')).toHaveTextContent('Join live');
  });

  it('uploads and sends once through the session with the completed attachment', async () => {
    grantWrite();
    await renderWorkbench();
    const upload = vi.spyOn(useTicketSessionStore.getState(), 'upload');
    const send = vi.spyOn(useTicketSessionStore.getState(), 'send');
    const file = new File(['abc'], 'photo.png', { type: 'image/png' });
    await act(async () => { fireEvent.change(screen.getByTestId('ticket-composer-file-input'), { target: { files: [file] } }); });
    expect(upload).toHaveBeenCalledWith('tk-1', file, expect.any(Function));
    const reads = gets('/tickets/tk-1');
    fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'Hello' } });
    await act(async () => { fireEvent.click(screen.getByTestId('ticket-composer-send')); });
    expect(send).toHaveBeenCalledWith('tk-1', 'Hello', true, expect.any(Function));
    const posts = fetchMock.mock.calls.filter(([url, init]) => url === '/tickets/tk-1/comments' && init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0][1]?.body))).toEqual({ content: 'Hello', isPublic: true, attachmentIds: ['file1'] });
    expect(gets('/tickets/tk-1')).toBe(reads + 1);
    upload.mockRestore();
    send.mockRestore();
  });

  it('a response for one ticket never paints another', async () => {
    grantWrite();
    others['tk-2'] = makeTicket({ id: 'tk-2', subject: 'Mail is down', comments: [comment('c-b', 'B conversation')] });
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    await act(async () => { fireEvent.click(screen.getByTestId('ticket-assist-live-toggle')); });
    holdNext.add('tk-1');
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(held).toHaveLength(1);

    rerender(<TicketWorkbench ticketId="tk-2" />);
    await screen.findByTestId('ticket-comment-c-b');
    await act(async () => { held.forEach((release) => release()); await vi.advanceTimersByTimeAsync(0); });

    expect(screen.getByTestId('ticket-focus-header')).toHaveTextContent('Mail is down');
    expect(screen.getByTestId('ticket-comment-c-b')).toBeInTheDocument();
    const box = document.querySelector<HTMLTextAreaElement>('[data-testid="ticket-composer"] textarea')!;
    fireEvent.change(box, { target: { value: 'On it' } });
    await act(async () => { fireEvent.click(screen.getByTestId('ticket-composer-send')); });
    const posts = fetchMock.mock.calls.filter(([u, init]) => init?.method === 'POST' && String(u).endsWith('/comments')).map(([u]) => String(u));
    expect(posts).toEqual(['/tickets/tk-2/comments']);
    expect(screen.getByTestId('ticket-focus-header')).toHaveTextContent('Mail is down');
  });

  it('a reload never overwrites a newer local change', async () => {
    grantWrite();
    await renderWorkbench();
    await act(async () => { fireEvent.click(screen.getByTestId('ticket-assist-live-toggle')); });
    holdNext.add('tk-1');
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(held).toHaveLength(1); // the live reload, carrying priority "normal"

    detail = { ...detail, priority: 'high' };
    await act(async () => { fireEvent.change(screen.getByTestId('ticket-workbench-priority'), { target: { value: 'high' } }); });
    expect(screen.getByTestId('ticket-workbench-priority')).toHaveValue('high');
    await act(async () => { held.forEach((release) => release()); await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByTestId('ticket-workbench-priority')).toHaveValue('high');
  });

  it('a reload whose only difference is the recomputed SLA minutes keeps the ticket as it is', async () => {
    grantWrite();
    detail = { ...detail, slaBusinessMinutesRemaining: { response: 30, resolution: 300 } };
    await renderWorkbench();
    await act(async () => { fireEvent.click(screen.getByTestId('ticket-assist-live-toggle')); });
    const triageBefore = gets(`/tickets/${detail.id}/triage-suggestion`);
    detail = { ...detail, slaBusinessMinutesRemaining: { response: 29, resolution: 299 } };
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(gets(`/tickets/${detail.id}/triage-suggestion`)).toBe(triageBefore);
  });
});

