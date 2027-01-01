// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PortalTicketForm } from '@/lib/api';

const { createTicket, getProfile, navigateTo } = vi.hoisted(() => ({
  createTicket: vi.fn(), getProfile: vi.fn(), navigateTo: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo }));
vi.mock('@/lib/api', () => ({ portalApi: { createTicket, getProfile } }));

import { NewTicketForm } from './NewTicketForm';

const KEY = 'portal:new-ticket-draft';
const PAT = { data: { id: 'user-1', orgId: 'org-1' }, statusCode: 200 };
const TITLE = 'Printer is broken';
const TEXT = 'The printer on the second floor will not print anything at all.';

const FORM: PortalTicketForm = {
  id: 'form-1', name: 'Printer Problem', description: null, categoryId: null, defaultPriority: 'high',
  fields: [
    { key: 'model', label: 'Model', type: 'text', required: true },
    { key: 'site', label: 'Site', type: 'text', required: false, defaultValue: 'HQ' },
  ],
};

const title = () => screen.getByLabelText('Title') as HTMLInputElement;
const description = () => screen.getByLabelText('Description') as HTMLTextAreaElement;
const type = () => {
  fireEvent.change(title(), { target: { value: TITLE } });
  fireEvent.change(description(), { target: { value: TEXT } });
};
const settle = () => act(async () => { await Promise.resolve(); });
const stored = () => sessionStorage.getItem(KEY);

async function open(forms: PortalTicketForm[] = []) {
  const view = render(<NewTicketForm forms={forms} />);
  await settle();
  return view;
}

/** Types on one visit, then leaves the page without sending. */
async function leaveWithText() {
  const view = await open();
  type();
  fireEvent.change(screen.getByLabelText('Priority'), { target: { value: 'urgent' } });
  view.unmount();
}

beforeEach(() => {
  sessionStorage.clear();
  getProfile.mockResolvedValue(PAT);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('NewTicketForm keeps an unsent request', () => {
  it('comes back with title, description and priority after an expired session', async () => {
    createTicket.mockResolvedValueOnce({ error: 'Session expired', statusCode: 401 });
    const view = await open();
    type();
    fireEvent.change(screen.getByLabelText('Priority'), { target: { value: 'urgent' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create ticket' }));
    await waitFor(() => expect(createTicket).toHaveBeenCalledTimes(1));
    view.unmount();

    await open();
    expect(title().value).toBe(TITLE);
    expect(description().value).toBe(TEXT);
    expect((screen.getByLabelText('Priority') as HTMLSelectElement).value).toBe('urgent');
    expect(screen.getByTestId('portal-ticket-draft-restored').getAttribute('role')).toBe('status');

    // What came back is what is sent, the chosen priority included.
    createTicket.mockResolvedValueOnce({ data: { id: 'ticket-9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create ticket' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/tickets/ticket-9'));
    expect(createTicket).toHaveBeenLastCalledWith({ subject: TITLE, description: TEXT, priority: 'urgent' });
    expect(stored()).toBeNull();
  });

  it('opens the free-text form straight away when the page also offers request types', async () => {
    await leaveWithText();
    await open([FORM]);
    expect(title().value).toBe(TITLE);
    expect(description().value).toBe(TEXT);
    expect((screen.getByLabelText('Priority') as HTMLSelectElement).value).toBe('urgent');
  });

  it('comes back to the chosen request type with its answers', async () => {
    const view = await open([FORM]);
    fireEvent.click(screen.getByTestId('portal-ticket-form-card-form-1'));
    await settle();
    expect(stored()).toBeNull(); // opening a form is not typing
    fireEvent.change(screen.getByTestId('ticket-form-field-model'), { target: { value: 'LaserJet' } });
    fireEvent.change(screen.getByTestId('portal-ticket-form-description'), { target: { value: 'Jams daily' } });
    view.unmount();

    await open([FORM]);
    expect((screen.getByTestId('ticket-form-field-model') as HTMLInputElement).value).toBe('LaserJet');
    expect((screen.getByTestId('ticket-form-field-site') as HTMLInputElement).value).toBe('HQ');
    expect((screen.getByTestId('portal-ticket-form-description') as HTMLTextAreaElement).value).toBe('Jams daily');
    expect((screen.getByTestId('portal-ticket-form-priority') as HTMLSelectElement).value).toBe('high');

    fireEvent.click(screen.getByTestId('portal-ticket-form-back'));
    await settle();
    expect(stored()).toBeNull();
  });

  it('starts empty when the request type has been withdrawn', async () => {
    const view = await open([FORM]);
    fireEvent.click(screen.getByTestId('portal-ticket-form-card-form-1'));
    fireEvent.change(screen.getByTestId('ticket-form-field-model'), { target: { value: 'LaserJet' } });
    view.unmount();
    await open([{ ...FORM, id: 'form-2' }]);
    expect(screen.getByTestId('portal-ticket-form-card-form-2')).toBeTruthy();
    expect(screen.queryByTestId('portal-ticket-draft-restored')).toBeNull();
  });
});

describe('the kept request belongs to one person at one company, for a limited time', () => {
  it.each([
    ['another person', { id: 'user-2', orgId: 'org-1' }],
    ['another company', { id: 'user-1', orgId: 'org-2' }],
  ])('%s never sees it, and it is removed', async (_n, data) => {
    await leaveWithText();
    getProfile.mockResolvedValue({ data, statusCode: 200 });
    await open();
    expect(title().value).toBe('');
    expect(stored()).toBeNull();
  });

  it('is gone after a day', async () => {
    await leaveWithText();
    const later = Date.now() + 24 * 60 * 60 * 1000 + 1;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    await open();
    expect(title().value).toBe('');
    expect(stored()).toBeNull();
  });

  it('keeps nothing when it cannot tell whose text it is', async () => {
    getProfile.mockResolvedValue({ error: 'Network error' });
    await open();
    type();
    await settle();
    expect(stored()).toBeNull();
    expect(getProfile).toHaveBeenCalledWith({ redirectOnUnauthorized: false });
  });

  it('is removed by Cancel', async () => {
    await open();
    type();
    await settle();
    expect(stored()).not.toBeNull();
    const cancel = screen.getByRole('link', { name: 'Cancel' });
    cancel.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(cancel);
    expect(stored()).toBeNull();
  });

  it('stays when Cancel is opened in another tab: the form is still here', async () => {
    await open();
    type();
    await settle();
    const cancel = screen.getByRole('link', { name: 'Cancel' });
    cancel.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(cancel, { ctrlKey: true });
    expect(stored()).not.toBeNull();
  });

  it('a visit without a keystroke does not extend the day', async () => {
    await leaveWithText();
    const savedAt = JSON.parse(stored()!).savedAt as number;
    vi.spyOn(Date, 'now').mockReturnValue(savedAt + 60_000);
    const view = await open();
    expect(title().value).toBe(TITLE);
    expect(JSON.parse(stored()!).savedAt).toBe(savedAt);
    fireEvent.change(title(), { target: { value: 'Printer is still broken' } });
    await settle();
    expect(JSON.parse(stored()!).savedAt).toBe(savedAt + 60_000);
    view.unmount();
  });

  it('asks again after a failed answer, and then keeps what was typed', async () => {
    vi.useFakeTimers();
    getProfile.mockResolvedValueOnce({ error: 'Network error' });
    await open();
    type();
    expect(stored()).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(getProfile).toHaveBeenCalledTimes(2);
    expect(stored()).toContain(TEXT);
  });

  it('survives unusable or foreign content in the store', async () => {
    sessionStorage.setItem(KEY, '{"nonsense":');
    await open();
    expect(title().value).toBe('');
    expect(stored()).toBeNull();
  });

  it('still works when the browser refuses storage', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    createTicket.mockResolvedValue({ data: { id: 'ticket-9' } });
    await open();
    type();
    fireEvent.click(screen.getByRole('button', { name: 'Create ticket' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/tickets/ticket-9'));
  });
});

describe('a late answer about who is signed in', () => {
  function lateAnswer() {
    let resolve!: (v: unknown) => void;
    getProfile.mockReturnValue(new Promise((r) => { resolve = r; }));
    return () => act(async () => { resolve(PAT); });
  }

  it('does not overwrite what was typed meanwhile, and keeps that instead', async () => {
    await leaveWithText();
    const answer = lateAnswer();
    await open();
    fireEvent.change(title(), { target: { value: 'Something newer' } });
    await answer();
    expect(title().value).toBe('Something newer');
    expect(stored()).toContain('Something newer');
  });

  it('opens the kept text in place of a request type that was opened but not filled in', async () => {
    await leaveWithText();
    const answer = lateAnswer();
    await open([FORM]);
    fireEvent.click(screen.getByTestId('portal-ticket-form-card-form-1'));
    await answer();
    expect(title().value).toBe(TITLE);
    expect(screen.queryByTestId('ticket-form-field-model')).toBeNull();
  });

  it('does not bring back a request that was cancelled meanwhile', async () => {
    const answer = lateAnswer();
    await open();
    type();
    const cancel = screen.getByRole('link', { name: 'Cancel' });
    cancel.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(cancel);
    await answer();
    expect(stored()).toBeNull();
  });

  it('does not keep a request that was already sent', async () => {
    const answer = lateAnswer();
    createTicket.mockResolvedValue({ data: { id: 'ticket-9' } });
    await open();
    type();
    fireEvent.click(screen.getByRole('button', { name: 'Create ticket' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    await answer();
    expect(stored()).toBeNull();
  });
});
