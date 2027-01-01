/** Less common ways through the pane: late answers, a lost race, the keyboard. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { getOfficeMock, type ItemSeed } from '../__tests__/officeMock';
import { TechPane } from './TechPane';
import * as api from './api';
import type { AddinTicketSummary, EmailContextResponse } from './api';

const session = {
  v: 2 as const, persona: 'tech' as const, sessionToken: 'tech-tok', expiresAt: Date.now() + 60_000,
  user: { id: 'u-2', email: 'tech@example.com', name: 'Tech User' }, partner: { id: 'p-1' },
};
const ORG = { id: 'org-1', name: 'Example Org' };
const ticket = (number: string): AddinTicketSummary => ({
  id: number.toLowerCase(), internalNumber: number, subject: `Subject ${number}`, status: 'open',
  priority: null, updatedAt: '', submitterEmail: null, matchesSubmitter: false,
});
const EMAIL_A: ItemSeed = {
  subject: 'Printer down', body: 'The printer is jammed.', internetMessageId: '<a@example.com>',
  from: { displayName: 'Sender A', emailAddress: 'a@example.com' },
};
const EMAIL_B: ItemSeed = { ...EMAIL_A, subject: 'Another', internetMessageId: '<b@example.com>' };
const closed = () =>
  new api.TechApiError(409, 'ticket_closed', {
    error: 'ticket_closed', ticket: { id: 't-1', internalNumber: 'T-1', emailThreadKey: null },
  });
const elsewhere = () =>
  new api.TechApiError(409, 'message_linked_elsewhere', { error: 'message_linked_elsewhere', ticket: ticket('T-7') });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const type = (id: string, text: string) => fireEvent.change(screen.getByTestId(id), { target: { value: text } });

async function openPane(seed: ItemSeed = EMAIL_A) {
  getOfficeMock().setItem(seed, 'read');
  render(<TechPane session={session} />);
  await screen.findByTestId('context-card');
}
async function goTo(seed: ItemSeed) {
  act(() => { getOfficeMock().switchItem(seed, 'read'); });
  await screen.findByTestId('context-card');
}

let answer: Partial<EmailContextResponse>;
beforeEach(() => {
  answer = { org: ORG, openTickets: [ticket('T-1'), ticket('T-2')] };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(api, 'fetchEmailContext').mockImplementation(async (body) => ({
    itemGeneration: body.itemGeneration, org: null, contacts: [], threadMatchedTicket: null,
    openTickets: [], recentTickets: [], orgSummary: null, inboundPathConfigured: true, ...answer,
  }));
  vi.spyOn(api, 'fetchRunningTimer').mockResolvedValue({ running: null });
  vi.spyOn(api, 'fetchWorkTypes').mockResolvedValue({ workTypes: [] });
  vi.spyOn(api, 'fetchDraft').mockImplementation(() => new Promise(() => {}));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('typed text', () => {
  it('stays when the email already had a ticket, because the server did not take it', async () => {
    vi.spyOn(api, 'createTicketFromEmail').mockResolvedValue({ ticket: ticket('T-9'), alreadyExisted: true });
    await openPane();
    click('create-ticket-button');
    type('create-ticket-description', 'My long analysis');
    click('create-ticket-submit');
    await waitFor(() => expect(screen.getByTestId('tech-result').textContent).toContain('was not added'));
    expect((screen.getByTestId('create-ticket-description') as HTMLTextAreaElement).value).toBe('My long analysis');
  });

  it('is not called "not added" after an outcome that was not known, also after another look', async () => {
    const create = vi.spyOn(api, 'createTicketFromEmail').mockRejectedValueOnce(new TypeError('Failed to fetch'));
    create.mockResolvedValue({ ticket: ticket('T-9'), alreadyExisted: true });
    await openPane();
    click('create-ticket-button');
    type('create-ticket-description', 'My long analysis');
    click('create-ticket-submit');
    await screen.findByTestId('tech-banner');
    await goTo(EMAIL_B);
    await goTo(EMAIL_A);

    for (let press = 1; press <= 2; press += 1) {
      click('create-ticket-submit');
      await waitFor(() => expect(create).toHaveBeenCalledTimes(press + 1));
      await waitFor(() =>
        expect(screen.getByTestId('tech-result').textContent).toContain(
          'This email already has a ticket. Compare it with your text, which is kept in the form.',
        ),
      );
    }
    expect(screen.getByTestId('tech-result').textContent).not.toContain('not added');
    expect((screen.getByTestId('create-ticket-description') as HTMLTextAreaElement).value).toBe('My long analysis');
  });

  it('cannot be typed into a ticket or time entry that is already on its way', async () => {
    vi.spyOn(api, 'createTicketFromEmail').mockImplementation(() => new Promise(() => {}));
    vi.spyOn(api, 'logTime').mockImplementation(() => new Promise(() => {}));
    await openPane();
    click('ticket-row-t-1');
    type('time-log-duration', '5');
    type('time-log-description', 'x');
    click('time-log-submit');
    expect(screen.getByTestId('time-log-description').matches(':disabled')).toBe(true);
    click('create-ticket-button');
    click('create-ticket-submit');
    expect(screen.getByTestId('create-ticket-description').matches(':disabled')).toBe(true);
  });

  it('"Draft restored" goes with "Start over"', async () => {
    await openPane();
    click('create-ticket-button');
    type('create-ticket-subject', 'Mine');
    await goTo(EMAIL_B);
    await goTo(EMAIL_A);
    click('create-ticket-start-over');
    expect(screen.queryByTestId('create-ticket-restored')).toBeNull();
  });
});

describe('an answer that finds its form gone', () => {
  it.each([
    ['a create', 'createTicketFromEmail' as const, elsewhere, 'T-7'],
    ['a link', 'linkEmail' as const, elsewhere, 'T-7'],
    ['a link to a closed ticket', 'linkEmail' as const, closed, 'T-1 is closed'],
  ])('%s: the conflict is said on its own email', async (_name, call, error, text) => {
    const pending = deferred<never>();
    vi.spyOn(api, call).mockReturnValue(pending.promise);
    await openPane();
    if (call === 'linkEmail') {
      click('ticket-row-t-1');
      click('link-email-submit');
    } else {
      click('create-ticket-button');
      click('create-ticket-submit');
    }
    await goTo(EMAIL_B);
    pending.reject(error());
    await settle();
    expect(screen.queryByTestId('tech-banner')).toBeNull();
    await goTo(EMAIL_A);
    expect(screen.getByTestId('tech-banner').textContent).toContain(text);
  });

  it('an internal note on a closed ticket: the sentence about the follow-up comes along', async () => {
    const pending = deferred<never>();
    vi.spyOn(api, 'linkEmail').mockReturnValue(pending.promise);
    await openPane();
    click('ticket-row-t-1');
    click('link-visibility-internal');
    click('link-email-submit');
    await goTo(EMAIL_B);
    pending.reject(closed());
    await settle();
    await goTo(EMAIL_A);
    expect(screen.getByTestId('tech-banner').textContent).toContain('the requester can see in the portal');
  });

  it('the list is read again also when the technician left and came back meanwhile', async () => {
    const pending = deferred<never>();
    vi.spyOn(api, 'createTicketFromEmail').mockReturnValue(pending.promise);
    await openPane();
    click('create-ticket-button');
    click('create-ticket-submit');
    await goTo(EMAIL_B);
    await goTo(EMAIL_A);
    answer = { org: ORG, openTickets: [ticket('T-9')] };
    pending.reject(new TypeError('Failed to fetch'));
    await waitFor(() => expect(screen.getByTestId('ticket-row-t-9')).toBeTruthy());
  });
});

it('a follow-up for an email without text and subject is accepted by the server', async () => {
  vi.spyOn(api, 'linkEmail').mockRejectedValue(closed());
  const create = vi.spyOn(api, 'createTicketFromEmail').mockResolvedValue({ ticket: ticket('T-10'), alreadyExisted: false });
  await openPane({ ...EMAIL_A, subject: '', body: '' });
  click('ticket-row-t-1');
  click('link-email-submit');
  fireEvent.click(await screen.findByTestId('create-followup-button'));
  await waitFor(() => expect(create).toHaveBeenCalled());
  expect(create.mock.calls[0]![0].subject.trim()).not.toBe('');
  expect(create.mock.calls[0]![0].description.trim()).not.toBe('');
  await screen.findByTestId('tech-result');
});

describe('the timer', () => {
  const running = { id: 'e-1', ticketId: 't-1', ticketInternalNumber: 'T-1', startedAt: '2026-08-15T10:00:00.000Z', description: null };
  const stopped = (id: string) => ({ entry: { id, ticketId: 't-x', durationMinutes: 20, isBillable: true } as unknown as api.TimeEntry });

  it('can be started after the other one was stopped from under the question', async () => {
    vi.spyOn(api, 'fetchRunningTimer').mockResolvedValue({ running });
    vi.spyOn(api, 'stopTimer').mockResolvedValue(stopped('e-1'));
    await openPane();
    click('ticket-row-t-2');
    await screen.findByTestId('time-stop-button');
    click('time-start-button');
    click('time-stop-button');
    await waitFor(() => expect(screen.getByTestId('time-start-button')).toBeTruthy());
    expect(screen.getByTestId('tech-result').textContent).toContain('T-1');
  });

  it('names no ticket when another timer was stopped than the one shown', async () => {
    vi.spyOn(api, 'fetchRunningTimer').mockResolvedValue({ running });
    vi.spyOn(api, 'stopTimer').mockResolvedValue(stopped('e-5'));
    await openPane();
    fireEvent.click(await screen.findByTestId('time-stop-button'));
    await waitFor(() => expect(screen.getByTestId('tech-result').textContent).toContain('20 minutes'));
    expect(screen.getByTestId('tech-result').textContent).not.toContain('T-1');
  });
});

it('the keyboard stays in the pane when the pressed button goes', async () => {
  vi.spyOn(api, 'fetchRunningTimer').mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue({ running: null });
  await openPane();
  const retry = await screen.findByTestId('time-read-retry');
  retry.focus();
  fireEvent.click(retry);
  await waitFor(() => expect(screen.queryByTestId('time-read-retry')).toBeNull());
  await waitFor(() => expect(document.activeElement).not.toBe(document.body));
});

it('one match of several organizations is not called the only one for the address', async () => {
  const person = (id: string, orgId: string) => ({
    kind: 'portal_user' as const, id, name: `Person ${id}`, email: 'a@example.com', orgId, provenance: 'address_match' as const,
  });
  answer = { org: null, contacts: [person('1', 'org-1'), person('2', 'org-2')] };
  vi.spyOn(api, 'searchOrgs').mockResolvedValue({ orgs: [ORG] });
  await openPane();
  type('org-search-input', 'Example');
  fireEvent.click(await screen.findByTestId('org-search-result-org-1'));
  expect(screen.getByTestId('contact-only-match').textContent).toContain('only match in this organization');
});
