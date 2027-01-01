/**
 * What a technician sees across steps: the result of an action, the chosen
 * ticket, an organization picked by hand, and text that survives a look at
 * another email.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getOfficeMock, type ItemSeed } from '../__tests__/officeMock';
import { TechPane } from './TechPane';
import * as api from './api';
import type { AddinTicketSummary, ContactCandidate, EmailContextResponse } from './api';

const session = {
  v: 2 as const,
  persona: 'tech' as const,
  sessionToken: 'tech-tok',
  expiresAt: Date.now() + 60_000,
  user: { id: 'u-2', email: 'tech@example.com', name: 'Tech User' },
  partner: { id: 'p-1' },
};

const ORG = { id: 'org-1', name: 'Example Org' };
const OTHER_ORG = { id: 'org-2', name: 'Second Org' };

function ticket(number: string, overrides: Partial<AddinTicketSummary> = {}): AddinTicketSummary {
  return {
    id: number.toLowerCase(), internalNumber: number, subject: `Subject ${number}`, status: 'open',
    priority: null, updatedAt: '', submitterEmail: null, matchesSubmitter: false, ...overrides,
  };
}

function person(id: string, overrides: Partial<ContactCandidate> = {}): ContactCandidate {
  return {
    kind: 'portal_user', id, name: `Person ${id}`, email: 'shared@example.com', orgId: ORG.id,
    provenance: 'address_match', ...overrides,
  };
}

const EMAIL_A: ItemSeed = {
  subject: 'Printer down', body: 'The printer is jammed.', internetMessageId: '<a@example.com>',
  from: { displayName: 'Sender A', emailAddress: 'shared@example.com' },
};
const EMAIL_B: ItemSeed = {
  subject: 'Older email', body: 'An older one.', internetMessageId: '<b@example.com>',
  from: { displayName: 'Sender B', emailAddress: 'b@example.com' },
};

/** The server: echoes the generation and answers from `answer`, which a test can change. */
let answer: Partial<EmailContextResponse>;
function serve(next: Partial<EmailContextResponse>): void {
  answer = next;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

async function openPane(seed: ItemSeed = EMAIL_A) {
  getOfficeMock().setItem(seed, 'read');
  const view = render(<TechPane session={session} />);
  await screen.findByTestId('context-card');
  return view;
}

async function goTo(seed: ItemSeed) {
  act(() => { getOfficeMock().switchItem(seed, 'read'); });
  await screen.findByTestId('context-card');
}

const value = (id: string) => (screen.getByTestId(id) as HTMLInputElement).value;
const type = (id: string, text: string) => fireEvent.change(screen.getByTestId(id), { target: { value: text } });
const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const pressed = (id: string) => screen.getByTestId(id).getAttribute('aria-pressed');

beforeEach(() => {
  serve({ org: ORG });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(api, 'fetchEmailContext').mockImplementation(async (body) => ({
    itemGeneration: body.itemGeneration, org: null, contacts: [], threadMatchedTicket: null,
    openTickets: [], recentTickets: [], orgSummary: null, inboundPathConfigured: true, ...answer,
  }));
  vi.spyOn(api, 'fetchRunningTimer').mockResolvedValue({ running: null });
  vi.spyOn(api, 'fetchWorkTypes').mockResolvedValue({ workTypes: [] });
  vi.spyOn(api, 'fetchDraft').mockImplementation(() => new Promise(() => {}));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('the pane says what it did (7)', () => {
  it('after creating: the result stays, the ticket is linked and chosen, and the list is read again', async () => {
    vi.spyOn(api, 'createTicketFromEmail').mockResolvedValue({ ticket: ticket('T-9'), alreadyExisted: false });
    await openPane();
    click('create-ticket-button');
    serve({ org: ORG, openTickets: [ticket('T-9')] });
    click('create-ticket-submit');

    await waitFor(() => expect(screen.getByTestId('tech-result').textContent).toContain('Ticket T-9 created'));
    expect(screen.queryByTestId('create-ticket-form')).toBeNull();
    expect(api.fetchEmailContext).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.getByTestId('ticket-row-t-9').textContent).toContain('Linked to this email'));
    expect(pressed('ticket-row-t-9')).toBe('true');
    // Nothing offers to link the same email again, or to make a second ticket.
    expect(screen.queryByTestId('link-email-submit')).toBeNull();
    expect(screen.queryByTestId('create-ticket-button')).toBeNull();
    expect((screen.getByTestId('time-start-button') as HTMLButtonElement).disabled).toBe(false);
  });

  it('says so when the email already had a ticket', async () => {
    vi.spyOn(api, 'createTicketFromEmail').mockResolvedValue({ ticket: ticket('T-9'), alreadyExisted: true });
    await openPane();
    click('create-ticket-button');
    click('create-ticket-submit');
    await waitFor(() => expect(screen.getByTestId('tech-result').textContent).toContain('already has a ticket: T-9'));
  });

  it('after linking: "Email linked", and the ticket stays chosen so that time can be logged', async () => {
    serve({ org: ORG, openTickets: [ticket('T-1')] });
    vi.spyOn(api, 'linkEmail').mockResolvedValue({ linked: true, commentId: 'c-1' });
    await openPane();
    click('ticket-row-t-1');
    click('link-email-submit');
    await waitFor(() => expect(screen.getByTestId('tech-result').textContent).toContain('Email linked to T-1'));
    expect(pressed('ticket-row-t-1')).toBe('true');
    expect((screen.getByTestId('time-start-button') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId('link-email-submit')).toBeNull();
    expect(api.fetchEmailContext).toHaveBeenCalledTimes(2);
  });

  it('a link that is answered after another ticket was chosen names its own ticket', async () => {
    serve({ org: ORG, openTickets: [ticket('T-1'), ticket('T-2')] });
    const link = deferred<api.LinkEmailResponse>();
    vi.spyOn(api, 'linkEmail').mockReturnValue(link.promise);
    await openPane();
    click('ticket-row-t-1');
    click('link-email-submit');
    click('ticket-row-t-2');
    // No second link while the first is on its way.
    expect((screen.getByTestId('link-email-submit') as HTMLButtonElement).disabled).toBe(true);
    link.resolve({ linked: true, commentId: 'c-1' });
    await waitFor(() => expect(screen.getByTestId('tech-result').textContent).toContain('Email linked to T-1'));
    expect(pressed('ticket-row-t-2')).toBe('true');
    expect(screen.getByTestId('ticket-row-t-1').textContent).toContain('Linked to this email');
  });

  it('a follow-up is announced and chosen', async () => {
    serve({ org: ORG, openTickets: [ticket('T-1')] });
    vi.spyOn(api, 'linkEmail').mockRejectedValue(
      new api.TechApiError(409, 'ticket_closed', { error: 'ticket_closed', ticket: { id: 't-1', internalNumber: 'T-1', emailThreadKey: null } }),
    );
    const create = vi.spyOn(api, 'createTicketFromEmail').mockResolvedValue({ ticket: ticket('T-10'), alreadyExisted: false });
    await openPane();
    click('ticket-row-t-1');
    click('link-email-submit');
    fireEvent.click(await screen.findByTestId('create-followup-button'));
    await waitFor(() => expect(screen.getByTestId('tech-result').textContent).toContain('Follow-up ticket T-10 created'));
    expect(create.mock.calls[0]![0]).toMatchObject({ orgId: 'org-1', followUpOf: { ticketId: 't-1' } });
    expect(pressed('ticket-row-t-10')).toBe('true');
  });

  it('after logging time: minutes, ticket and billable from the answer of the server', async () => {
    serve({ org: ORG, openTickets: [ticket('T-1')] });
    const log = vi.spyOn(api, 'logTime').mockResolvedValue({
      entry: { id: 'e-1', durationMinutes: 30, isBillable: true, ticketNumber: null } as api.TimeEntry,
    });
    await openPane();
    click('ticket-row-t-1');
    type('time-log-duration', '30');
    type('time-log-description', 'Fixed it');
    click('time-log-submit');
    await waitFor(() => expect(screen.getByTestId('tech-result').textContent).toContain('30 minutes logged on T-1, billable'));
    expect(log.mock.calls[0]![0]).not.toHaveProperty('isBillable');
    expect(value('time-log-description')).toBe('');
  });

  it('no answer to a create is "not known", reads the list again and keeps the text', async () => {
    vi.spyOn(api, 'createTicketFromEmail').mockRejectedValue(new TypeError('Failed to fetch'));
    await openPane();
    click('create-ticket-button');
    type('create-ticket-description', 'Typed by hand');
    click('create-ticket-submit');
    await waitFor(() => expect(screen.getByTestId('tech-banner').textContent).toContain('not known whether the ticket was created'));
    expect(screen.getByTestId('tech-banner').textContent).not.toMatch(/fail/i);
    await waitFor(() => expect(api.fetchEmailContext).toHaveBeenCalledTimes(2));
    expect(value('create-ticket-description')).toBe('Typed by hand');
  });

  it('a list that cannot be read again says so and keeps the old rows', async () => {
    serve({ org: ORG, openTickets: [ticket('T-1')] });
    vi.spyOn(api, 'linkEmail').mockResolvedValue({ linked: true, commentId: 'c-1' });
    await openPane();
    click('ticket-row-t-1');
    vi.mocked(api.fetchEmailContext).mockRejectedValueOnce(new api.TechApiError(500, 'http_500'));
    click('link-email-submit');
    await screen.findByTestId('ticket-list-stale');
    expect(screen.getByTestId('ticket-row-t-1')).toBeTruthy();
    click('ticket-list-retry');
    await waitFor(() => expect(screen.queryByTestId('ticket-list-stale')).toBeNull());
  });
});

describe('which contact (10)', () => {
  it('marks the choice and sends it as the requester', async () => {
    serve({ org: ORG, contacts: [person('1'), person('2')] });
    const create = vi.spyOn(api, 'createTicketFromEmail').mockResolvedValue({ ticket: ticket('T-9'), alreadyExisted: false });
    await openPane();
    const [, second] = screen.getAllByTestId('contact-candidate');
    fireEvent.click(second!);
    expect(second!.getAttribute('aria-pressed')).toBe('true');
    click('create-ticket-button');
    expect((screen.getByTestId('requester-candidate-2') as HTMLInputElement).checked).toBe(true);
    click('create-ticket-submit');
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0].requester).toEqual({ kind: 'portal_user', id: '2' });
  });

  it('chooses the only match and says so; a login and its own contact record are one person', async () => {
    serve({ org: ORG, contacts: [person('1', { name: 'Sam' }), person('c1', { kind: 'contact', name: 'Sam' })] });
    await openPane();
    expect(screen.queryByTestId('contact-candidate')).toBeNull();
    expect(screen.getByTestId('contact-only-match').textContent).toContain('Sam');
    click('create-ticket-button');
    expect((screen.getByTestId('requester-candidate-1') as HTMLInputElement).checked).toBe(true);
  });

  it('shows a contact without a login and says what the ticket will carry', async () => {
    serve({ org: ORG, contacts: [person('c1', { kind: 'contact', name: 'Sam' })] });
    const create = vi.spyOn(api, 'createTicketFromEmail').mockResolvedValue({ ticket: ticket('T-9'), alreadyExisted: false });
    await openPane();
    click('create-ticket-button');
    expect(screen.getByTestId('requester-no-login').textContent).toContain('Sam');
    click('create-ticket-submit');
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0].requester).toEqual({ kind: 'raw' });
  });

  it('a person of another organization is never the requester', async () => {
    serve({ org: ORG, contacts: [person('1')] });
    vi.spyOn(api, 'searchOrgs').mockResolvedValue({ orgs: [OTHER_ORG] });
    const create = vi.spyOn(api, 'createTicketFromEmail').mockResolvedValue({ ticket: ticket('T-9'), alreadyExisted: false });
    await openPane();
    click('org-change');
    type('org-search-input', 'sec');
    fireEvent.click(await screen.findByTestId('org-search-result-org-2'));
    click('create-ticket-button');
    click('create-ticket-submit');
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ orgId: 'org-2', requester: { kind: 'raw' } });
  });

  it('a person of another organization is never the requester of a follow-up', async () => {
    serve({
      org: ORG,
      contacts: [person('here'), person('there', { orgId: OTHER_ORG.id })],
      threadMatchedTicket: { id: 't-1', internalNumber: 'T-1', status: 'closed', emailThreadKey: null, orgId: ORG.id, partnerId: 'p-1' },
    });
    vi.spyOn(api, 'searchOrgs').mockResolvedValue({ orgs: [OTHER_ORG] });
    vi.spyOn(api, 'linkEmail').mockRejectedValue(
      new api.TechApiError(409, 'ticket_closed', {
        error: 'ticket_closed', ticket: { id: 't-1', internalNumber: 'T-1', emailThreadKey: null },
      }),
    );
    const create = vi.spyOn(api, 'createTicketFromEmail').mockResolvedValue({ ticket: ticket('T-10'), alreadyExisted: false });
    await openPane();
    click('org-change');
    type('org-search-input', 'Second');
    fireEvent.click(await screen.findByTestId('org-search-result-org-2'));
    click('ticket-row-t-1');
    click('link-email-submit');
    fireEvent.click(await screen.findByTestId('create-followup-button'));

    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).toMatchObject({ orgId: ORG.id, requester: { kind: 'raw' } });
  });
});

describe('an organization chosen by hand (11)', () => {
  it('claims nothing about tickets that were not looked up', async () => {
    serve({ org: null });
    vi.spyOn(api, 'searchOrgs').mockResolvedValue({ orgs: [OTHER_ORG] });
    await openPane();
    type('org-search-input', 'sec');
    fireEvent.click(await screen.findByTestId('org-search-result-org-2'));
    expect(screen.getByTestId('context-card-org').textContent).toContain('Second Org');
    expect(screen.queryByTestId('ticket-list-empty')).toBeNull();
    expect(screen.getByTestId('ticket-list-not-looked-up').textContent).toContain('Tickets of this organization were not looked up');
  });

  it('a wrong match can be changed, and the tickets of the first organization go', async () => {
    serve({ org: ORG, openTickets: [ticket('T-1')] });
    vi.spyOn(api, 'searchOrgs').mockResolvedValue({ orgs: [OTHER_ORG, ORG] });
    await openPane();
    click('ticket-row-t-1');
    click('org-change');
    type('org-search-input', 'org');
    fireEvent.click(await screen.findByTestId('org-search-result-org-2'));
    expect(screen.getByTestId('context-card-org').textContent).toContain('Second Org');
    expect(screen.queryByTestId('ticket-row-t-1')).toBeNull();
    expect(screen.queryByTestId('link-email-action')).toBeNull();
    // Back to the one the server knows: its tickets are there again.
    click('org-change');
    type('org-search-input', 'org');
    fireEvent.click(await screen.findByTestId('org-search-result-org-1'));
    expect(screen.getByTestId('ticket-row-t-1')).toBeTruthy();
  });
});

describe('unfinished text (16)', () => {
  it('comes back with "Draft restored" after a look at another email', async () => {
    await openPane();
    click('create-ticket-button');
    type('create-ticket-description', 'Ten minutes of work');
    await goTo(EMAIL_B);
    expect(screen.queryByTestId('create-ticket-form')).toBeNull();
    await goTo(EMAIL_A);
    expect(value('create-ticket-description')).toBe('Ten minutes of work');
    expect(screen.getByTestId('create-ticket-restored').textContent).toContain('Draft restored');
  });

  it('a half-written time entry comes back with its ticket', async () => {
    serve({ org: ORG, openTickets: [ticket('T-1')] });
    await openPane();
    click('ticket-row-t-1');
    type('time-log-duration', '45');
    type('time-log-description', 'Half a note');
    await goTo(EMAIL_B);
    expect(value('time-log-description')).toBe('');
    await goTo(EMAIL_A);
    expect(value('time-log-description')).toBe('Half a note');
    expect(value('time-log-duration')).toBe('45');
    expect(screen.getByTestId('time-restored').textContent).toContain('Draft restored');
    expect(pressed('ticket-row-t-1')).toBe('true');
  });

  it('choosing a ticket or closing the form does not lose the text; "Start over" does', async () => {
    serve({ org: ORG, openTickets: [ticket('T-1')] });
    await openPane();
    click('create-ticket-button');
    type('create-ticket-description', 'Typed');
    click('ticket-row-t-1');
    click('create-ticket-button');
    expect(value('create-ticket-description')).toBe('Typed');
    click('create-ticket-start-over');
    expect(value('create-ticket-description')).toBe('The printer is jammed.');
  });

  it('a create answered while another email is open leaves no draft that invites a second ticket', async () => {
    const create = deferred<api.FromEmailResponse>();
    vi.spyOn(api, 'createTicketFromEmail').mockReturnValue(create.promise);
    await openPane();
    click('create-ticket-button');
    type('create-ticket-description', 'Typed');
    click('create-ticket-submit');
    await goTo(EMAIL_B);
    create.resolve({ ticket: ticket('T-9'), alreadyExisted: false });
    await settle();
    expect(screen.queryByText(/T-9/)).toBeNull();
    await goTo(EMAIL_A);
    expect(screen.queryByTestId('create-ticket-form')).toBeNull();
    expect(screen.getByTestId('tech-result').textContent).toContain('Ticket T-9 created');
    expect(screen.getByTestId('ticket-row-t-9').textContent).toContain('Linked to this email');
  });

  it('a create still on its way cannot be sent a second time after coming back', async () => {
    const create = deferred<api.FromEmailResponse>();
    const spy = vi.spyOn(api, 'createTicketFromEmail').mockReturnValue(create.promise);
    await openPane();
    click('create-ticket-button');
    type('create-ticket-description', 'Typed');
    click('create-ticket-submit');
    await goTo(EMAIL_B);
    await goTo(EMAIL_A);
    expect((screen.getByTestId('create-ticket-submit') as HTMLButtonElement).disabled).toBe(true);
    create.reject(new api.TechApiError(403, 'forbidden'));
    await waitFor(() => expect((screen.getByTestId('create-ticket-submit') as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByTestId('tech-banner').textContent).toContain('may not create tickets');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a time entry answered while another email is open is not offered again', async () => {
    serve({ org: ORG, openTickets: [ticket('T-1')] });
    const log = deferred<api.LogTimeResponse>();
    vi.spyOn(api, 'logTime').mockReturnValue(log.promise);
    await openPane();
    click('ticket-row-t-1');
    type('time-log-duration', '30');
    type('time-log-description', 'Work');
    click('time-log-submit');
    await goTo(EMAIL_B);
    log.resolve({ entry: { id: 'e', durationMinutes: 30, isBillable: false } as api.TimeEntry });
    await settle();
    expect(screen.queryByText(/30 minutes logged/)).toBeNull();
    await goTo(EMAIL_A);
    expect(value('time-log-description')).toBe('');
    expect(screen.getByTestId('tech-result').textContent).toContain('30 minutes logged on T-1, not billable');
  });
});

describe('a failed read (19)', () => {
  it('offers "Try again" in place of what did not load, in a sentence', async () => {
    vi.mocked(api.fetchEmailContext).mockRejectedValueOnce(new api.TechApiError(500, 'http_500'));
    getOfficeMock().setItem(EMAIL_A, 'read');
    render(<TechPane session={session} />);
    const error = await screen.findByTestId('tech-error-state');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).not.toContain('http_500');
    click('tech-error-retry');
    await screen.findByTestId('context-card');
    expect(screen.queryByTestId('tech-error-state')).toBeNull();
  });

  it('leaves nothing on the next email', async () => {
    vi.mocked(api.fetchEmailContext).mockRejectedValueOnce(new api.TechApiError(500, 'http_500'));
    getOfficeMock().setItem(EMAIL_A, 'read');
    render(<TechPane session={session} />);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    await goTo(EMAIL_B);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('tech-banner')).toBeNull();
  });
});

describe('the ticket list leads somewhere (20)', () => {
  it('"Open ticket" shows the other ticket, marked and chosen, and the old message goes', async () => {
    serve({ org: ORG, openTickets: [ticket('T-1')] });
    vi.spyOn(api, 'linkEmail').mockRejectedValue(
      new api.TechApiError(409, 'message_linked_elsewhere', {
        error: 'message_linked_elsewhere', ticket: ticket('T-77', { subject: 'The other one', status: 'on_hold' }),
      }),
    );
    await openPane();
    click('ticket-row-t-1');
    click('link-email-submit');
    fireEvent.click(await screen.findByTestId('open-other-ticket-button'));
    const row = screen.getByTestId('ticket-row-t-77');
    expect(row.textContent).toContain('The other one');
    expect(row.textContent).toContain('On hold');
    expect(row.textContent).toContain('Linked to this email');
    expect(row.getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('link-conflict-elsewhere')).toBeNull();
    expect(within(screen.getByTestId('time-widget')).getByText(/T-77/)).toBeTruthy();
  });
});
