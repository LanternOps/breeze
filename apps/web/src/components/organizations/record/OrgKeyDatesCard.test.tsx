// Date-only values (YYYY-MM-DD) are calendar dates, not instants. A zone west of
// UTC is where parsing them as UTC midnight renders the previous day (#5573 smoke).
process.env.TZ = 'America/Denver';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@/lib/i18n';
import OrgKeyDatesCard from './OrgKeyDatesCard';
import type { OrgFetch } from './orgRecordFetch';
import type { KeyDate } from '@/lib/api/orgKeyDates';
import { useAuthStore } from '@/stores/auth';

const ambientFetch = vi.fn();
vi.mock('@/stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/auth')>();
  return { ...actual, fetchWithAuth: (...args: unknown[]) => ambientFetch(...args) };
});

const showToast = vi.fn();
vi.mock('@/components/shared/Toast', () => ({ showToast: (...args: unknown[]) => showToast(...args) }));

const grant = (action: string) => ({ resource: 'contracts', action });

const ORG_ID = 'org-record-1';
const BASE = `/orgs/${ORG_ID}/key-dates`;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function keyDate(overrides: Partial<KeyDate> = {}): KeyDate {
  return {
    source: 'key_date',
    id: 'kd-1',
    label: 'Cyber insurance renewal',
    kind: 'insurance_renewal',
    date: '2026-11-01',
    recursAnnually: true,
    remindDaysBefore: 30,
    ownerUserId: null,
    portalVisible: false,
    notes: null,
    contractId: null,
    ...overrides,
  };
}

const CONTRACT_END = keyDate({
  source: 'contract_end',
  id: 'contract:c-1',
  label: 'Gold support',
  kind: 'other',
  date: '2026-10-15',
  recursAnnually: false,
  remindDaysBefore: null,
  contractId: 'c-1',
});

type Call = [string, (RequestInit & { method?: string }) | undefined];

/** In-memory key-dates API: list, create, patch, delete — all under the org path. */
function fetchFor(initial: KeyDate[]): { orgFetch: OrgFetch; calls: () => Call[] } {
  let rows = [...initial];
  const fn = vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (path === BASE && method === 'GET') return json({ data: rows });
    if (path === BASE && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as Partial<KeyDate>;
      const created = keyDate({ ...body, id: 'kd-new', source: 'key_date' });
      rows = [...rows, created];
      return json({ data: created }, 201);
    }
    if (path.startsWith(`${BASE}/`) && method === 'PATCH') {
      const id = decodeURIComponent(path.slice(BASE.length + 1));
      const body = JSON.parse(String(init?.body)) as Partial<KeyDate>;
      rows = rows.map((r) => (r.id === id ? { ...r, ...body } : r));
      return json({ data: rows.find((r) => r.id === id) });
    }
    if (path.startsWith(`${BASE}/`) && method === 'DELETE') {
      const id = decodeURIComponent(path.slice(BASE.length + 1));
      rows = rows.filter((r) => r.id !== id);
      return new Response(null, { status: 204 });
    }
    return json({ error: 'unexpected' }, 500);
  });
  return { orgFetch: fn as unknown as OrgFetch, calls: () => fn.mock.calls as unknown as Call[] };
}

beforeEach(() => {
  useAuthStore.setState({ user: { permissions: [grant('read'), grant('write')] } as never });
});

afterEach(() => {
  ambientFetch.mockClear();
  showToast.mockClear();
});

// POST, PATCH and DELETE /orgs/:orgId/key-dates require contracts.write.
describe('OrgKeyDatesCard follows contracts:write', () => {
  it.each([
    ['contracts:read and contracts:write', [grant('read'), grant('write')], true],
    ['contracts:read alone', [grant('read')], false],
    ['another write permission', [grant('read'), { resource: 'organizations', action: 'write' }], false],
    ['permissions still loading', undefined, false],
  ] as const)('%s', async (_name, permissions, offered) => {
    useAuthStore.setState({ user: { permissions } as never });
    const { orgFetch } = fetchFor([keyDate(), CONTRACT_END]);
    render(<OrgKeyDatesCard orgId={ORG_ID} orgFetch={orgFetch} />);
    expect((await screen.findByTestId('key-date-row-kd-1')).textContent).toContain('Cyber insurance renewal');
    expect(screen.getByTestId('key-date-row-contract:c-1').textContent).toContain('Gold support');
    for (const id of ['key-date-add', 'key-date-edit-kd-1', 'key-date-delete-kd-1']) {
      expect(screen.queryByTestId(id) !== null, id).toBe(offered);
    }
  });
});

describe('OrgKeyDatesCard', () => {
  it('lists rows by date through orgFetch; contract ends are read-only, key dates are editable', async () => {
    const { orgFetch, calls } = fetchFor([keyDate(), CONTRACT_END]);
    render(<OrgKeyDatesCard orgId={ORG_ID} orgFetch={orgFetch} />);

    const contractRow = await screen.findByTestId('key-date-row-contract:c-1');
    const keyRow = screen.getByTestId('key-date-row-kd-1');

    // Sorted by date: the contract end (Oct 15) precedes the insurance renewal (Nov 1).
    const card = screen.getByTestId('org-key-dates');
    const ids = Array.from(card.querySelectorAll('[data-testid^="key-date-row-"]')).map((el) => el.getAttribute('data-testid'));
    expect(ids).toEqual(['key-date-row-contract:c-1', 'key-date-row-kd-1']);

    expect(within(contractRow).getByText('Contract end')).toBeTruthy();
    expect(within(contractRow).queryByTestId('key-date-edit-contract:c-1')).toBeNull();
    expect(within(contractRow).queryByTestId('key-date-delete-contract:c-1')).toBeNull();

    expect(within(keyRow).getByText('Insurance renewal')).toBeTruthy();
    // 2026-11-01 must render as November 1st in every timezone, never October 31st.
    expect(within(keyRow).getByText(/11\/1\/2026/)).toBeTruthy();
    expect(within(keyRow).getByTestId('key-date-edit-kd-1')).toBeTruthy();
    expect(within(keyRow).getByTestId('key-date-delete-kd-1')).toBeTruthy();

    expect(calls().some(([path]) => path === BASE)).toBe(true);
    expect(ambientFetch).not.toHaveBeenCalled();
  });

  it('shows the empty copy when there are no key dates', async () => {
    const { orgFetch } = fetchFor([]);
    render(<OrgKeyDatesCard orgId={ORG_ID} orgFetch={orgFetch} />);
    await waitFor(() => expect(screen.getByTestId('org-key-dates').textContent).toContain('No key dates recorded.'));
  });

  it('creates a key date by POSTing the form through orgFetch and toasts on success', async () => {
    const { orgFetch, calls } = fetchFor([]);
    render(<OrgKeyDatesCard orgId={ORG_ID} orgFetch={orgFetch} />);
    await screen.findByTestId('key-date-add');
    expect(screen.queryByTestId('key-date-form')).toBeNull();

    await userEvent.click(screen.getByTestId('key-date-add'));
    const form = await screen.findByTestId('key-date-form');
    await userEvent.type(within(form).getByLabelText('Label'), 'SOC 2 audit');
    await userEvent.selectOptions(within(form).getByLabelText('Type'), 'audit');
    const dateInput = within(form).getByLabelText('Date') as HTMLInputElement;
    await userEvent.clear(dateInput);
    await userEvent.type(dateInput, '2027-03-01');
    await userEvent.click(within(form).getByLabelText('Show in customer portal'));
    await userEvent.clear(within(form).getByLabelText('Remind (days before)'));
    await userEvent.type(within(form).getByLabelText('Remind (days before)'), '14');
    await userEvent.click(screen.getByTestId('key-date-form-save'));

    await waitFor(() => expect(screen.getByTestId('key-date-row-kd-new')).toBeTruthy());
    const post = calls().find(([path, init]) => path === BASE && init?.method === 'POST');
    expect(post).toBeTruthy();
    expect(JSON.parse(String(post![1]!.body))).toEqual({
      label: 'SOC 2 audit',
      kind: 'audit',
      date: '2027-03-01',
      recursAnnually: false,
      remindDaysBefore: 14,
      portalVisible: true,
      notes: null,
    });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Key date saved' }));
    expect(screen.queryByTestId('key-date-form')).toBeNull();
    expect(ambientFetch).not.toHaveBeenCalled();
  });

  it('edits an existing key date with a PATCH through orgFetch', async () => {
    const { orgFetch, calls } = fetchFor([keyDate()]);
    render(<OrgKeyDatesCard orgId={ORG_ID} orgFetch={orgFetch} />);
    await userEvent.click(await screen.findByTestId('key-date-edit-kd-1'));
    const form = await screen.findByTestId('key-date-form');
    const label = within(form).getByLabelText('Label') as HTMLInputElement;
    expect(label.value).toBe('Cyber insurance renewal');
    await userEvent.clear(label);
    await userEvent.type(label, 'Cyber cover');
    await userEvent.click(screen.getByTestId('key-date-form-save'));

    await waitFor(() => expect(screen.getByTestId('key-date-row-kd-1').textContent).toContain('Cyber cover'));
    const patch = calls().find(([path, init]) => path === `${BASE}/kd-1` && init?.method === 'PATCH');
    expect(patch).toBeTruthy();
    expect(JSON.parse(String(patch![1]!.body))).toMatchObject({ label: 'Cyber cover', kind: 'insurance_renewal' });
  });

  it('deletes only after the question, never on the first click', async () => {
    const { orgFetch, calls } = fetchFor([keyDate()]);
    const windowConfirm = vi.spyOn(window, 'confirm');
    render(<OrgKeyDatesCard orgId={ORG_ID} orgFetch={orgFetch} />);

    await userEvent.click(await screen.findByTestId('key-date-delete-kd-1'));
    // The first click asks; nothing is sent yet.
    expect(calls().some(([, init]) => init?.method === 'DELETE')).toBe(false);
    expect(screen.getByTestId('key-date-row-kd-1')).toBeTruthy();

    await userEvent.click(screen.getByTestId('key-date-delete-confirm-kd-1'));
    await waitFor(() => expect(screen.queryByTestId('key-date-row-kd-1')).toBeNull());
    expect(calls().some(([path, init]) => path === `${BASE}/kd-1` && init?.method === 'DELETE')).toBe(true);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Key date deleted' }));
    expect(windowConfirm).not.toHaveBeenCalled();
    windowConfirm.mockRestore();
  });

  it('does not delete when the question is dismissed, and the focus is on Delete again', async () => {
    const { orgFetch, calls } = fetchFor([keyDate()]);
    render(<OrgKeyDatesCard orgId={ORG_ID} orgFetch={orgFetch} />);
    await userEvent.click(await screen.findByTestId('key-date-delete-kd-1'));
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByTestId('key-date-delete-confirm-kd-1')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('key-date-delete-kd-1')).toHaveFocus());
    expect(calls().some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  it('shows the server message, not the empty state, when the list request fails', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const orgFetch = vi.fn(async () => json({ error: 'boom' }, 500)) as unknown as OrgFetch;
      render(<OrgKeyDatesCard orgId={ORG_ID} orgFetch={orgFetch} />);
      const error = await screen.findByTestId('org-key-dates-error');
      expect(error).toHaveTextContent('Could not load key dates.');
      expect(error).toHaveTextContent('boom');
      expect(screen.getByTestId('org-key-dates').textContent).not.toContain('No key dates recorded.');
      expect(errSpy).toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('falls back to the generic load-failed copy when the response is not a list', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const orgFetch = vi.fn(async () => json({ data: { nope: true } })) as unknown as OrgFetch;
      render(<OrgKeyDatesCard orgId={ORG_ID} orgFetch={orgFetch} />);
      const error = await screen.findByTestId('org-key-dates-error');
      expect(error).toHaveTextContent('Could not load key dates.');
    } finally {
      errSpy.mockRestore();
    }
  });

  const PAGE = '<!doctype html><title>x</title>';
  it.each([
    ['500 without a text', () => new Response(PAGE, { status: 500 })],
    ['500 with the text of a fault', () => json({ error: 'Internal Server Error' }, 500)],
    ['200 that is not JSON', () => new Response(PAGE, { status: 200 })],
    ['no answer', () => { throw new DOMException('The operation timed out', 'TimeoutError'); }],
  ])('%s: the sentence of the card, and Try again repairs it with the focus in the card', async (_name, fault) => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { orgFetch } = fetchFor([keyDate()]);
      vi.mocked(orgFetch).mockImplementationOnce(async () => fault());
      vi.mocked(orgFetch).mockImplementationOnce(async () => fault());
      render(<OrgKeyDatesCard orgId={ORG_ID} orgFetch={orgFetch} />);
      const error = await screen.findByTestId('org-key-dates-error');
      expect(error).toHaveTextContent('Could not load key dates.');
      expect(error).not.toHaveTextContent(/Request failed|Malformed|Internal Server Error|\b[25]00\b/);

      // Fails again: the notice is back, with the focus on its button.
      await userEvent.click(screen.getByTestId('org-key-dates-error-retry'));
      await waitFor(() => expect(screen.getByTestId('org-key-dates-error-retry')).toHaveFocus());
      await userEvent.keyboard('{Enter}');
      await screen.findByTestId('key-date-row-kd-1');
      expect(screen.queryByTestId('org-key-dates-error')).toBeNull();
      await waitFor(() => expect(screen.getByRole('group', { name: 'Key dates' })).toHaveFocus());
    } finally {
      errSpy.mockRestore();
    }
  });

  it('a refused list offers no second try', async () => {
    render(<OrgKeyDatesCard orgId={ORG_ID} orgFetch={vi.fn(async () => json({ error: 'no' }, 403)) as unknown as OrgFetch} />);
    await screen.findByTestId('org-key-dates-denied');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});

describe('OrgKeyDatesCard with the keyboard', () => {
  const SECOND = keyDate({ id: 'kd-2', label: 'Lease ends', date: '2026-12-01' });
  const at = (id: string) => screen.getByTestId(id);

  async function tabTo(user: ReturnType<typeof userEvent.setup>, id: string) {
    for (let i = 0; i < 40 && document.activeElement !== screen.queryByTestId(id); i += 1) await user.tab();
    expect(at(id)).toHaveFocus();
  }
  const press = async (user: ReturnType<typeof userEvent.setup>, id: string) => {
    await tabTo(user, id);
    await user.keyboard('{Enter}');
  };
  const ask = async (user: ReturnType<typeof userEvent.setup>, id: string) => {
    await press(user, `key-date-delete-${id}`);
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
  };
  async function show(rows: KeyDate[]) {
    const api = fetchFor(rows);
    render(<OrgKeyDatesCard orgId={ORG_ID} orgFetch={api.orgFetch} />);
    await screen.findByTestId(rows.length ? `key-date-row-${rows[0]!.id}` : 'key-date-add');
    return { ...api, user: userEvent.setup() };
  }

  it('one long word of the notes breaks inside the card', async () => {
    await show([keyDate({ notes: 'x'.repeat(200) })]);
    expect(screen.getByText('x'.repeat(200))).toHaveClass('[overflow-wrap:anywhere]');
  });

  it('names the date in its buttons', async () => {
    await show([keyDate(), SECOND]);
    expect(at('key-date-edit-kd-1')).toHaveAccessibleName('Edit key date: Cyber insurance renewal');
    expect(at('key-date-delete-kd-2')).toHaveAccessibleName('Delete: Lease ends');
  });

  it('after a delete the focus is in the row that took the place', async () => {
    const { user } = await show([keyDate(), SECOND]);
    await ask(user, 'kd-1');
    await press(user, 'key-date-delete-confirm-kd-1');
    await waitFor(() => expect(screen.queryByTestId('key-date-row-kd-1')).toBeNull());
    await waitFor(() => expect(at('key-date-edit-kd-2')).toHaveFocus());
  });

  it('after the last date is deleted the focus is on the heading', async () => {
    const { user } = await show([keyDate(), CONTRACT_END]);
    await ask(user, 'kd-1');
    await press(user, 'key-date-delete-confirm-kd-1');
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Key dates' })).toHaveFocus());
  });

  it('a refused delete leaves the question open with the focus on it', async () => {
    const { user, orgFetch } = await show([keyDate()]);
    await ask(user, 'kd-1');
    vi.mocked(orgFetch).mockResolvedValueOnce(json({ error: 'no' }, 409));
    await press(user, 'key-date-delete-confirm-kd-1');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(at('key-date-delete-confirm-kd-1')).toHaveFocus();
    expect(at('key-date-row-kd-1')).toBeTruthy();
  });

  it.each(['cancel', 'save'])('Edit puts the focus in the form, and %s puts it back on Edit', async (end) => {
    const { user } = await show([keyDate(), SECOND]);
    await press(user, 'key-date-edit-kd-2');
    expect(screen.getByLabelText('Label')).toHaveFocus();
    expect(screen.getByRole('form', { name: 'Edit key date: Lease ends' })).toBeTruthy();
    await press(user, `key-date-form-${end}`);
    await waitFor(() => expect(at('key-date-edit-kd-2')).toHaveFocus());
  });

  it.each(['cancel', 'save'])('Add puts the focus in the form, and %s puts it back on Add', async (end) => {
    const { user } = await show([]);
    await press(user, 'key-date-add');
    expect(screen.getByLabelText('Label')).toHaveFocus();
    await user.type(screen.getByLabelText('Label'), 'Audit');
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2027-03-01' } });
    await press(user, `key-date-form-${end}`);
    await waitFor(() => expect(at('key-date-add')).toHaveFocus());
    expect(screen.queryByTestId('key-date-form')).toBeNull();
  });

  it('while it saves, Save keeps the focus, sends nothing twice and Cancel waits', async () => {
    const { user, orgFetch, calls } = await show([keyDate()]);
    await press(user, 'key-date-edit-kd-1');
    let answer!: (res: Response) => void;
    vi.mocked(orgFetch).mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    await press(user, 'key-date-form-save');
    await user.keyboard('{Enter}');
    expect(at('key-date-form-save')).toHaveFocus();
    expect(at('key-date-form-save')).toHaveAttribute('aria-disabled', 'true');
    await user.click(at('key-date-form-cancel'));
    expect(at('key-date-form')).toBeTruthy();
    expect(calls().filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
    answer(json({ error: 'no' }, 400));
    await waitFor(() => expect(at('key-date-form-save')).not.toHaveAttribute('aria-disabled', 'true'));
    expect(at('key-date-form')).toBeTruthy();
  });

  it('an answer that comes late does not close the form of another date', async () => {
    const { user, orgFetch } = await show([keyDate(), SECOND]);
    await press(user, 'key-date-edit-kd-1');
    let answer!: (res: Response) => void;
    vi.mocked(orgFetch).mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    await press(user, 'key-date-form-save');
    await press(user, 'key-date-edit-kd-2');
    answer(json({ data: keyDate() }));
    await screen.findByTestId('key-date-edit-kd-1');
    expect(screen.getByLabelText('Label')).toHaveValue('Lease ends');
    expect(screen.getByLabelText('Label')).toHaveFocus();
  });

  it('breaks a long label into a second line', async () => {
    const label = 'Renewal of the insurance of every branch office in the harbour';
    render(<OrgKeyDatesCard orgId={ORG_ID} orgFetch={fetchFor([keyDate({ label })]).orgFetch} />);
    const shown = await screen.findByText(label);
    expect(shown).not.toHaveClass('truncate');
    expect(shown).toHaveClass('[overflow-wrap:anywhere]');
  });
});
