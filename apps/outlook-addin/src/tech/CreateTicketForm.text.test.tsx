/** The customer's words reach the ticket (8), and the form stays within what the server takes (18). */
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CreateTicketForm } from './CreateTicketForm';
import { LinkEmailAction } from './LinkEmailAction';
import * as api from './api';
import type { EmailIdentity } from './emailIdentity';

const identity: EmailIdentity = {
  mode: 'read', subject: 'Printer down', from: { email: 'a@example.com', name: 'Sender' }, sender: null,
  conversationId: null, internetMessageId: '<a@example.com>', references: [], inReplyTo: null,
  headerCapable: true, sharedMailbox: false,
};

const LONG = `${'x'.repeat(2980)} serial number 12345`;

function props(overrides: Partial<ComponentProps<typeof CreateTicketForm>> = {}) {
  return {
    context: {
      itemGeneration: 0, org: { id: 'org-1', name: 'Example Org' }, contacts: [], threadMatchedTicket: null,
      openTickets: [], recentTickets: [], orgSummary: null, inboundPathConfigured: true,
    },
    identity, bodyText: LONG, orgOverride: null, onDone: vi.fn(), onBanner: vi.fn(), ...overrides,
  };
}

const draft = { subject: 'AI subject', summary: 'A short summary.', suggestedTimeMinutes: 5, inputTokens: 1, outputTokens: 1 };
const description = () => screen.getByTestId('create-ticket-description') as HTMLTextAreaElement;

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('CreateTicketForm text', () => {
  it('takes the whole email, and puts the summary above it', async () => {
    let answer!: (v: api.DraftResponse) => void;
    vi.spyOn(api, 'fetchDraft').mockReturnValue(new Promise((r) => { answer = r; }));
    render(<CreateTicketForm {...props()} />);
    expect(description().value).toBe(LONG);
    await act(async () => { answer({ draft }); });
    expect(description().value.startsWith('Summary:\nA short summary.')).toBe(true);
    expect(description().value.endsWith('serial number 12345')).toBe(true);
  });

  it('never replaces what was typed; the summary is offered', async () => {
    let answer!: (v: api.DraftResponse) => void;
    vi.spyOn(api, 'fetchDraft').mockReturnValue(new Promise((r) => { answer = r; }));
    render(<CreateTicketForm {...props()} />);
    fireEvent.change(description(), { target: { value: 'My own words' } });
    await act(async () => { answer({ draft }); });
    expect(description().value).toBe('My own words');
    fireEvent.click(screen.getByTestId('use-ai-summary'));
    expect(description().value).toBe('Summary:\nA short summary.\n\nMy own words');
    expect(screen.queryByTestId('use-ai-summary')).toBeNull();
  });

  it('says where an email was cut that is longer than the server takes', () => {
    vi.spyOn(api, 'fetchDraft').mockReturnValue(new Promise(() => {}));
    render(<CreateTicketForm {...props({ bodyText: 'y'.repeat(120_000) })} />);
    expect(description().value.length).toBeLessThanOrEqual(100_000);
    expect(description().value).toContain('[The email was cut here: ');
    expect(screen.getByTestId('create-ticket-cut').textContent).toContain('120,000');
  });

  it('holds the subject to 255 characters', () => {
    vi.spyOn(api, 'fetchDraft').mockReturnValue(new Promise(() => {}));
    render(<CreateTicketForm {...props({ identity: { ...identity, subject: 's'.repeat(300) } })} />);
    const subject = screen.getByTestId('create-ticket-subject') as HTMLInputElement;
    expect(subject.value).toHaveLength(255);
    expect(subject.maxLength).toBe(255);
    expect(screen.getByTestId('create-ticket-subject-cut')).toBeTruthy();
  });

  it('reads a refusal as a sentence, without a code', async () => {
    vi.spyOn(api, 'fetchDraft').mockReturnValue(new Promise(() => {}));
    vi.spyOn(api, 'createTicketFromEmail').mockRejectedValue(new api.TechApiError(403, 'forbidden'));
    const onBanner = vi.fn();
    render(<CreateTicketForm {...props({ onBanner })} />);
    fireEvent.click(screen.getByTestId('create-ticket-submit'));
    await waitFor(() => expect(onBanner).toHaveBeenCalledWith(expect.stringContaining('may not create tickets')));
    expect(onBanner).not.toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });
});

describe('LinkEmailAction text', () => {
  const base = { ticket: { id: 't-1', internalNumber: 'T-1' }, identity, orgId: 'org-1', onDone: vi.fn(), onBanner: vi.fn() };

  it('a follow-up carries the whole email', async () => {
    vi.spyOn(api, 'linkEmail').mockRejectedValue(
      new api.TechApiError(409, 'ticket_closed', { ticket: { id: 't-1', internalNumber: 'T-1', emailThreadKey: null } }),
    );
    const create = vi.spyOn(api, 'createTicketFromEmail').mockReturnValue(new Promise(() => {}));
    render(<LinkEmailAction {...base} bodyText={LONG} />);
    fireEvent.click(screen.getByTestId('link-email-submit'));
    fireEvent.click(await screen.findByTestId('create-followup-button'));
    expect(create.mock.calls[0]![0].description).toBe(LONG);
  });

  it('a linked email that is too long says where it was cut', () => {
    const link = vi.spyOn(api, 'linkEmail').mockReturnValue(new Promise(() => {}));
    render(<LinkEmailAction {...base} bodyText={'z'.repeat(250_000)} />);
    expect(screen.getByTestId('link-email-cut').textContent).toContain('250,000');
    fireEvent.click(screen.getByTestId('link-email-submit'));
    const sent = link.mock.calls[0]![1].bodyText;
    expect(sent.length).toBeLessThan(100_000);
    expect(sent).toContain('[The email was cut here: ');
  });
});
