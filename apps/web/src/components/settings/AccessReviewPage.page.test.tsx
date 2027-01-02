import { i18n, loadLocale } from '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), granted: ['*:*'] as string[] }));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: mocks.fetchWithAuth,
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (state: unknown) => unknown) => selector({
    user: { id: 'u-me', permissions: mocks.granted.map((grant) => ({ resource: grant.split(':')[0], action: grant.split(':')[1] })) },
  }), { getState: () => ({ user: { id: 'u-me' } }) }),
}));
vi.mock('@/lib/authScope', () => {
  const claims = { scope: 'partner', orgId: null, partnerId: 'p1' };
  return { getJwtClaims: () => claims, useJwtClaims: () => ({ status: 'resolved', claims }) };
});
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

import AccessReviewPage from './AccessReviewPage';

const REVIEW = { id: 'rev-1', name: 'Q4 Review', status: 'in_progress', reviewerId: 'u-me', createdAt: '2026-10-01T00:00:00Z' };
const person = (id: string, decision: string) => ({ id, userId: `u-${id}`, userName: id, userEmail: `${id}@example.test`, roleId: 'r', roleName: 'Admin', decision });
const json = (body: unknown) => new Response(JSON.stringify(body));
let items: ReturnType<typeof person>[];
const completed = () => mocks.fetchWithAuth.mock.calls.filter(([url]) => String(url).endsWith('/complete')).length;

beforeEach(() => {
  window.location.hash = '';
  window.localStorage.clear();
  vi.clearAllMocks();
  mocks.granted = ['*:*'];
  items = [person('ada', 'approved'), person('ben', 'revoked')];
  mocks.fetchWithAuth.mockImplementation(async (url: string) => {
    if (url === '/access-reviews') return json({ data: [REVIEW] });
    if (url === '/users') return json({ users: [] });
    if (url === '/access-reviews/rev-1') return json({ ...REVIEW, items });
    return json({});
  });
});

async function open() {
  render(<AccessReviewPage />);
  fireEvent.click((await screen.findAllByRole('button', { name: /^(Review|View)$/ }))[0]!);
  return screen.findByRole('dialog', { name: 'Q4 Review' });
}

describe('AccessReviewPage', () => {
  it('calls the last sign-in what the users page calls it, in the window and in the report', async () => {
    let csv: Blob | undefined;
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (blob: Blob) => { csv = blob; return 'blob:x'; }, revokeObjectURL: vi.fn() }));
    const dialog = await open();
    expect(within(dialog).getByRole('columnheader', { name: 'Last login' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Generate Report' }));
    await waitFor(() => expect(csv).toBeDefined());
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(csv!);
    });
    expect(text).toContain('Last login');
    expect(text).toContain('"Status","In Progress"');
    expect(text).not.toContain('in_progress');
    expect(text).not.toContain('Last Active');
    vi.unstubAllGlobals();
  });

  it('asks on the page before it completes a review, and says who loses access', async () => {
    const native = vi.fn(() => true);
    vi.stubGlobal('confirm', native);
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Complete Review' }));
    const question = await screen.findByTestId('access-review-complete-dialog');
    expect(native).not.toHaveBeenCalled();
    expect(question).toHaveTextContent('Complete Q4 Review?');
    expect(question).toHaveTextContent('revoke access for 1 user.');
    expect(completed()).toBe(0);
    fireEvent.click(screen.getByTestId('access-review-complete-confirm'));
    await waitFor(() => expect(completed()).toBe(1));
    vi.unstubAllGlobals();
  });

  it('offers no decision and no new review without users:write', async () => {
    mocks.granted = ['users:read'];
    items = [person('ada', 'pending')];
    const dialog = await open();
    for (const name of ['Approve', 'Revoke', 'Approve selected', 'Revoke selected', 'Notify Reviewers', 'Complete Review']) {
      expect(within(dialog).queryByRole('button', { name }), name).toBeNull();
    }
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Generate Report' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New Review', hidden: true })).toBeNull();
  });

  it('asks before a typed reason is lost', async () => {
    const dialog = await open();
    fireEvent.change(within(dialog).getAllByPlaceholderText('Reason (optional)')[0]!, { target: { value: 'left the team' } });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(within(dialog).getAllByPlaceholderText('Reason (optional)')[0]).toHaveValue('left the team');
  });

  it('says before completing that typed reasons are lost', async () => {
    const dialog = await open();
    fireEvent.change(within(dialog).getAllByPlaceholderText('Reason (optional)')[0]!, { target: { value: 'left the team' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Complete Review' }));
    expect(await screen.findByTestId('access-review-complete-dialog')).toHaveTextContent('A reason that you typed is not saved and will be lost.');
  });

  it('keeps the list and its search while it is read again after a new review', async () => {
    render(<AccessReviewPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'New Review' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Review Name'), { target: { value: 'Q1' } });
    let answer = (_: Response) => {};
    mocks.fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method) return Promise.resolve(json({ id: 'rev-2' }));
      if (url === '/access-reviews') return new Promise((resolve) => { answer = resolve; });
      return Promise.resolve(json({}));
    });
    for (const name of ['Next', 'Next', 'Create Review']) fireEvent.click(await within(dialog).findByRole('button', { name }));
    await waitFor(() => expect(mocks.fetchWithAuth.mock.calls.filter(([url, init]) => url === '/access-reviews' && !init?.method)).toHaveLength(2));
    const shown = screen.queryAllByText('Q4 Review');
    await act(async () => answer(json({ data: [REVIEW] })));
    expect(shown).not.toHaveLength(0);
  });

  it('asks before a filled form for a new review is lost', async () => {
    render(<AccessReviewPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'New Review' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Review Name'), { target: { value: 'Q1' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('writes the report and the permissions in the language of the reader', async () => {
    let csv: Blob | undefined;
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (blob: Blob) => { csv = blob; return 'blob:x'; }, revokeObjectURL: vi.fn() }));
    items = [{ ...person('ada', 'approved'), permissions: ['devices:read', '*:*'] } as ReturnType<typeof person>];
    await loadLocale('de-DE');
    await act(async () => { await i18n.changeLanguage('de-DE'); });
    try {
      render(<AccessReviewPage />);
      fireEvent.click((await within(await screen.findByTestId('access-reviews-table')).findAllByRole('button', { name: 'Überprüfung' }))[0]!);
      const dialog = await screen.findByRole('dialog', { name: 'Q4 Review' });
      expect(within(dialog).queryByText('devices:read')).toBeNull();
      expect(within(dialog).getByText('Geräte: Lesen')).toBeInTheDocument();
      expect(within(dialog).getByText('*:*')).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: i18n.t('settings:accessReviewPage.generateReport') }));
      await waitFor(() => expect(csv).toBeDefined());
      const text = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.readAsText(csv!);
      });
      for (const english of ['Review Name', 'Due Date', 'Permissions', 'Self-Decided', 'devices:read']) expect(text, english).not.toContain(english);
      expect(text).toContain('"Name der Überprüfung","Q4 Review"');
      expect(text).toContain('Geräte: Lesen | *:*');
    } finally {
      vi.unstubAllGlobals();
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  it('leads from a person in the window to that user', async () => {
    const dialog = await open();
    expect(within(dialog).getByRole('link', { name: 'ada' })).toHaveAttribute('href', '/settings/users#u-ada');
  });

  it('shows a status and a decision without a label as they are, in the window and in the report', async () => {
    let csv: Blob | undefined;
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (blob: Blob) => { csv = blob; return 'blob:x'; }, revokeObjectURL: vi.fn() }));
    items = [person('ada', 'deferred')];
    const odd = { ...REVIEW, status: 'paused' };
    mocks.fetchWithAuth.mockImplementation(async (url: string) => {
      if (url === '/access-reviews') return json({ data: [odd] });
      if (url === '/access-reviews/rev-1') return json({ ...odd, items });
      return json({ users: [] });
    });
    const dialog = await open();
    expect(within(dialog).getByText('paused')).toBeInTheDocument();
    expect(within(dialog).getByText('deferred')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Generate Report' }));
    await waitFor(() => expect(csv).toBeDefined());
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(csv!);
    });
    expect(text).toContain('"Status","paused"');
    expect(text).toContain('"deferred"');
    vi.unstubAllGlobals();
  });

  it('opens the mail program through a mail link, so that a typed reason raises no question about leaving', async () => {
    mocks.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({ success: false, reason: 'email_not_configured' });
      if (url === '/access-reviews') return json({ data: [REVIEW] });
      if (url === '/users') return json({ users: [{ id: 'u-me', name: 'Me', email: 'me@example.test' }] });
      return json({ ...REVIEW, items });
    });
    const links: string[] = [];
    const onClick = (event: MouseEvent) => {
      const link = (event.target as Element).closest('a');
      if (link) { links.push(link.href); event.preventDefault(); }
    };
    document.addEventListener('click', onClick);
    try {
      const dialog = await open();
      fireEvent.change(within(dialog).getAllByPlaceholderText('Reason (optional)')[0]!, { target: { value: 'left the team' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Notify Reviewers' }));
      await waitFor(() => expect(links).toEqual([expect.stringMatching(/^mailto:me@example\.test\?subject=/)]));
    } finally {
      document.removeEventListener('click', onClick);
    }
  });

  it('asks before a name leads away from a typed reason, and does not without one', async () => {
    const native = vi.fn(() => false);
    vi.stubGlobal('confirm', native);
    try {
      const dialog = await open();
      const name = within(dialog).getByRole('link', { name: 'ada' });
      fireEvent.click(name);
      expect(native).not.toHaveBeenCalled();
      fireEvent.change(within(dialog).getAllByPlaceholderText('Reason (optional)')[0]!, { target: { value: 'left the team' } });
      // False: the page is not left.
      expect(fireEvent.click(name)).toBe(false);
      expect(native).toHaveBeenCalledTimes(1);
      expect(within(dialog).getAllByPlaceholderText('Reason (optional)')[0]).toHaveValue('left the team');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('writes no cell into the report that a spreadsheet would run as a formula', async () => {
    let csv: Blob | undefined;
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (blob: Blob) => { csv = blob; return 'blob:x'; }, revokeObjectURL: vi.fn() }));
    const risky = ['=1+1', '+1+1', '-1+1', '@SUM(A1)'];
    items = risky.map((text, index) => ({ ...person(`p${index}`, 'approved'), userName: text, notes: text }) as ReturnType<typeof person>);
    try {
      const dialog = await open();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Generate Report' }));
      await waitFor(() => expect(csv).toBeDefined());
      const text = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.readAsText(csv!);
      });
      for (const cell of risky) {
        expect(text.split(`"'${cell}"`), cell).toHaveLength(3); // the name and the reason
        expect(text, cell).not.toContain(`"${cell}"`);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
