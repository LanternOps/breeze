import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
const fetchWithAuth = vi.hoisted(() => vi.fn());
const handleSessionExpired = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', () => ({ fetchWithAuth, handleSessionExpired, registerOrgIdProvider: vi.fn() }));

import AttachArtifactToTicket from './AttachArtifactToTicket';

const response = (body: unknown, status = 201) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});
const TICKETS = [
  { id: 't-1', internalNumber: 'T-2026-0001', subject: 'Printer', orgName: 'Acme', status: 'open' },
  { id: 't-2', internalNumber: 'T-2026-0002', subject: 'Mail', orgName: 'Acme', status: 'closed' },
];
/** The answers to the two requests that write, in order. */
let answers: Array<Response | Promise<Response>>;
const writes = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST');
const searches = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method !== 'POST').map(([url]) => new URL(String(url), 'http://x'));

async function pick(ticket: string) {
  fireEvent.change(screen.getByTestId('attach-artifact-ticket-a1-search'), { target: { value: 'T-2026' } });
  fireEvent.click(await screen.findByTestId(`attach-artifact-ticket-a1-result-${ticket}`));
}
function open(orgId: string | null = 'org-1') {
  const view = render(<AttachArtifactToTicket artifactId="a1" artifactName="results.csv" orgId={orgId} />);
  fireEvent.click(view.getByTestId('attach-artifact-open-a1'));
  return { ...view, submit: () => fireEvent.click(view.getByTestId('attach-artifact-submit-a1')) };
}
async function form(ticket = 't-1') {
  const view = open();
  await pick(ticket);
  return view;
}
beforeEach(() => {
  vi.clearAllMocks();
  answers = [];
  fetchWithAuth.mockReset().mockImplementation(async (_url: string, init?: RequestInit) =>
    init?.method === 'POST' ? answers.shift() : response({ data: TICKETS, pagination: { total: 2 } }, 200));
});

describe('AttachArtifactToTicket', () => {
  it('finds a ticket by number or subject, only in the organization of the file', async () => {
    await form();
    expect(searches()[0]!.pathname).toBe('/tickets');
    expect(Object.fromEntries(searches()[0]!.searchParams)).toEqual({ search: 'T-2026', limit: '10', orgId: 'org-1' });
    expect(screen.getByTestId('attach-artifact-ticket-a1-picked')).toHaveTextContent('Printer');
  });

  it('marks a closed ticket', async () => {
    await form('t-2');
    expect(screen.getByTestId('attach-artifact-ticket-a1-picked')).toHaveTextContent('Closed');
  });

  it('shows the organization beside each ticket when the run names none', async () => {
    open(null);
    fireEvent.change(screen.getByTestId('attach-artifact-ticket-a1-search'), { target: { value: 'T-2026' } });
    expect(await screen.findByTestId('attach-artifact-ticket-a1-result-t-1')).toHaveTextContent('Acme');
    expect(searches()[0]!.searchParams.has('orgId')).toBe(false);
  });

  it('claims the staged artifact on an internal comment before reporting success', async () => {
    let resolveComment!: (value: Response) => void;
    answers = [response({ data: { id: 'att1' } }), new Promise<Response>((resolve) => { resolveComment = resolve; })];
    const view = await form();
    view.submit();
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()).toEqual([
      ['/tickets/t-1/attachments/from-artifact', { method: 'POST', body: JSON.stringify({ handle: 'a1' }) }],
      ['/tickets/t-1/comments', { method: 'POST', body: JSON.stringify({ content: '', isPublic: false, attachmentIds: ['att1'] }) }],
    ]);
    expect(showToast).not.toHaveBeenCalled();
    resolveComment(response({ data: { id: 'comment1' } }));
    await waitFor(() => expect(view.queryByTestId('attach-artifact-submit-a1')).toBeNull());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('says that a ticket is missing and sends nothing', () => {
    open().submit();
    expect(screen.getByRole('alert')).toHaveTextContent('Choose the ticket the file goes to.');
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('surfaces staging failure without posting a comment or reporting success, and keeps the choice', async () => {
    answers = [response({ error: 'Artifact belongs to another organization' }, 404)];
    const view = await form();
    view.submit();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Artifact belongs to another organization' })));
    expect(writes()).toHaveLength(1);
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(view.getByTestId('attach-artifact-ticket-a1-picked')).toHaveTextContent('Printer');
  });

  it('retries a failed comment with the same pending id rather than uploading again', async () => {
    // No `error` body on the comment failure, so the toast falls through to
    // the caller's `errorFallback` — proving what message that fallback is.
    answers = [response({ data: { id: 'att1' } }), response({}, 500), response({ data: { id: 'comment1' } })];
    const view = await form();
    view.submit();
    // The file WAS attached — only the ticket comment failed.
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: 'The file was attached, but the ticket note could not be added',
    })));
    expect(showToast).toHaveBeenCalledTimes(1);
    view.submit();
    await waitFor(() => expect(view.queryByTestId('attach-artifact-submit-a1')).toBeNull());
    expect(writes()).toHaveLength(3);
    expect(writes()[2]).toEqual(writes()[1]);
  });

  it('never uses another ticket’s pending attachment when the destination changes', async () => {
    answers = [response({ data: { id: 'att1' } }), response({ error: 'Comment unavailable' }, 500),
      response({ data: { id: 'att2' } }), response({ data: { id: 'comment2' } })];
    const view = await form();
    view.submit();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    fireEvent.click(view.getByTestId('attach-artifact-ticket-a1-change'));
    await pick('t-2');
    view.submit();
    await waitFor(() => expect(writes()).toHaveLength(4));
    expect(writes()[3]).toEqual(['/tickets/t-2/comments', {
      method: 'POST', body: JSON.stringify({ content: '', isPublic: false, attachmentIds: ['att2'] }),
    }]);
  });

  it('opens empty after Cancel', async () => {
    const view = await form();
    fireEvent.click(view.getByTestId('attach-artifact-cancel-a1'));
    fireEvent.click(view.getByTestId('attach-artifact-open-a1'));
    expect(view.queryByTestId('attach-artifact-ticket-a1-picked')).toBeNull();
    expect(view.getByTestId('attach-artifact-ticket-a1-search')).toHaveValue('');
    view.submit();
    expect(view.getByRole('alert')).toBeInTheDocument();
    expect(writes()).toEqual([]);
  });

  it('fails visibly if staging succeeds without a usable attachment id', async () => {
    answers = [response({ data: {} })];
    (await form()).submit();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(writes()).toHaveLength(1);
  });

  it('delegates expired-session handling without an extra error toast', async () => {
    answers = [response({ error: 'Unauthorized' }, 401)];
    (await form()).submit();
    await waitFor(() => expect(handleSessionExpired).toHaveBeenCalled());
    expect(showToast).not.toHaveBeenCalled();
  });
});
