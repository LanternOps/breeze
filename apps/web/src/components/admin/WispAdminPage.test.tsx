import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
}));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import WispAdminPage from './WispAdminPage';
import { wispPartner } from './adminPagesTestServer';

function jsonRes(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';

const overview = {
  partners: [
    {
      partnerId: P1, partnerName: 'Acme MSP', plan: 'pro', activeGrants: 3,
      pausedGrants: { budget_exhausted: 2, grantor_suspended: 1 },
      assessmentsToday: 7, specialistRequestsToday: 4, openConcerns: 5, budgetExhaustedGrantsToday: 2,
    },
    {
      partnerId: P2, partnerName: 'Globex IT', plan: 'starter', activeGrants: 0,
      pausedGrants: {}, assessmentsToday: 0, specialistRequestsToday: 0, openConcerns: 0, budgetExhaustedGrantsToday: 0,
    },
  ],
};

const grants = {
  grants: [
    {
      id: 'g1', orgId: null, grantorUserId: 'aaaaaaaa-0000-4000-8000-000000000000', grantorName: 'Ada Lovelace',
      status: 'active', pausedReason: null, expiresAt: '2027-01-01T00:00:00.000Z',
      budgetCentsPerDay: 500, floorTickMinutes: 15, currentRevisionId: 'r1', assessmentsToday: 3,
    },
    {
      id: 'g2', orgId: 'org-uuid-1234', grantorUserId: 'bbbbbbbb-0000-4000-8000-000000000000', grantorName: null,
      status: 'paused', pausedReason: 'budget_exhausted', expiresAt: '2027-02-01T00:00:00.000Z',
      budgetCentsPerDay: 100, floorTickMinutes: 30, currentRevisionId: 'r2', assessmentsToday: 1,
    },
  ],
};

beforeEach(() => {
  fetchWithAuth.mockReset();
  window.history.replaceState(null, '', '/admin/wisp');
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
  useOrgStore.setState({ organizations: [], organizationsLoaded: true });
});

/** The rows stand in the table and, for a phone, as cards: what the table shows. */
const inTable = () => within(screen.getByTestId('wisp-admin-table'));
const findInTable = async (testId: string) => (await screen.findAllByTestId(testId)).find((part) => part.closest('table'))!;

describe('WispAdminPage', () => {
  it('the loaded heading carries the wisp Beta badge', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(overview));
    render(<WispAdminPage />);
    await screen.findByTestId(`wisp-admin-table-row-${P1}`);
    expect(screen.getByRole('heading', { level: 1 })).toContainElement(screen.getByTestId('maturity-badge-wisp'));
  });

  it.each([
    [403, 'wisp-admin-locked'],
    [404, 'wisp-admin-disabled'],
  ])('the shared heading carries the wisp Beta badge (%i)', async (status, testId) => {
    fetchWithAuth.mockResolvedValue(jsonRes({ error: status === 404 ? 'wisp_disabled' : 'forbidden' }, status));
    render(<WispAdminPage />);
    await screen.findByTestId(testId);
    expect(screen.getByRole('heading', { level: 1 })).toContainElement(screen.getByTestId('maturity-badge-wisp'));
  });

  it('renders one row per partner and expands a partner to list its grants', async () => {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/admin/wisp/overview') return Promise.resolve(jsonRes(overview));
      if (url === `/admin/wisp/grants?partnerId=${P1}`) return Promise.resolve(jsonRes(grants));
      return Promise.resolve(jsonRes({ error: `unexpected ${String(url)}` }, 500));
    });
    render(<WispAdminPage />);
    const row = await screen.findByTestId(`wisp-admin-table-row-${P1}`);
    expect(screen.getByTestId(`wisp-admin-table-row-${P2}`)).toBeTruthy();
    expect(row.textContent).toContain('Acme MSP');
    expect(inTable().queryByTestId(`wisp-admin-grants-${P1}`)).toBeNull();

    fireEvent.click(within(row).getByRole('button', { name: 'Acme MSP' }));
    const panel = await findInTable(`wisp-admin-grants-${P1}`);
    await waitFor(() => expect(panel.textContent).toContain('Ada Lovelace'));
    expect(panel.textContent).toContain('Partner-wide');
    expect(panel.textContent).toContain('bbbbbbbb');
    expect(panel.textContent).toContain('org-uuid-1234');
    expect(fetchWithAuth).toHaveBeenCalledWith(`/admin/wisp/grants?partnerId=${P1}`);

    // Status, paused reason, budget and tick map through their labels per grant.
    const g1 = inTable().getByTestId('wisp-admin-grant-g1');
    expect(g1.textContent).toContain('Active');
    expect(g1.textContent).toContain('—');
    expect(g1.textContent).toContain('500');
    expect(g1.textContent).toContain('15');
    const g2 = inTable().getByTestId('wisp-admin-grant-g2');
    expect(g2.textContent).toContain('Paused');
    expect(g2.textContent).toContain('Budget exhausted');
    expect(g2.textContent).toContain('100');
    expect(g2.textContent).toContain('30');
  });

  it('sums paused grants and breaks them down by reason, falling back to the raw reason key', async () => {
    const P3 = '33333333-3333-4333-8333-333333333333';
    fetchWithAuth.mockResolvedValue(jsonRes({
      partners: [
        ...overview.partners,
        { ...overview.partners[1], partnerId: P3, partnerName: 'Initech', pausedGrants: { future_reason: 4 } },
      ],
    }));
    render(<WispAdminPage />);

    const p1 = await findInTable(`wisp-admin-paused-${P1}`);
    expect(p1.textContent).toContain('3');
    expect(p1.textContent).toContain('Budget exhausted: 2');
    expect(p1.textContent).toContain('Grantor suspended: 1');

    const p2 = inTable().getByTestId(`wisp-admin-paused-${P2}`);
    expect(p2.textContent).toBe('0');
    expect(p2.getAttribute('title')).toBeNull();

    expect(inTable().getByTestId(`wisp-admin-paused-${P3}`).textContent).toContain('future_reason: 4');
  });

  it('shows a per-partner grants error with retry, and re-fetches on re-expand after an error', async () => {
    let grantsCalls = 0;
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/admin/wisp/overview') return Promise.resolve(jsonRes(overview));
      if (url === `/admin/wisp/grants?partnerId=${P1}`) {
        grantsCalls += 1;
        if (grantsCalls === 1) return Promise.resolve(jsonRes({ error: 'boom' }, 500));
        if (grantsCalls === 2) return Promise.reject(new Error('network down'));
        return Promise.resolve(jsonRes(grants));
      }
      return Promise.resolve(jsonRes({ error: `unexpected ${String(url)}` }, 500));
    });
    render(<WispAdminPage />);
    const toggle = await findInTable(`wisp-admin-partner-toggle-${P1}`);

    // 1st fetch: HTTP 500 → error state, not "no grants".
    fireEvent.click(toggle);
    await findInTable(`wisp-admin-grants-retry-${P1}`);
    expect(inTable().getByTestId(`wisp-admin-grants-${P1}`).textContent).not.toContain('This partner has no grants');

    // Collapse and re-expand after an error re-fetches; 2nd fetch throws → still error.
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await waitFor(() => expect(grantsCalls).toBe(2));
    await findInTable(`wisp-admin-grants-retry-${P1}`);

    // Retry succeeds.
    fireEvent.click(inTable().getByTestId(`wisp-admin-grants-retry-${P1}`));
    await waitFor(() => expect(inTable().getByTestId(`wisp-admin-grants-${P1}`).textContent).toContain('Ada Lovelace'));
    expect(grantsCalls).toBe(3);
  });

  it('toggles a partner from its keyboard-reachable button and collapses on a second press', async () => {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/admin/wisp/overview') return Promise.resolve(jsonRes(overview));
      if (url === `/admin/wisp/grants?partnerId=${P1}`) return Promise.resolve(jsonRes(grants));
      return Promise.resolve(jsonRes({ error: `unexpected ${String(url)}` }, 500));
    });
    render(<WispAdminPage />);
    const toggle = await findInTable(`wisp-admin-partner-toggle-${P1}`);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(toggle);
    await findInTable(`wisp-admin-grants-${P1}`);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(toggle);
    expect(inTable().queryByTestId(`wisp-admin-grants-${P1}`)).toBeNull();
    // Collapsing and the one expand fetched grants exactly once.
    expect(fetchWithAuth.mock.calls.filter(([u]) => String(u).startsWith('/admin/wisp/grants'))).toHaveLength(1);
  });

  it('treats a 200 without a partners array as an error, not an empty fleet', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuth.mockResolvedValue(jsonRes({ data: [] }));
    render(<WispAdminPage />);
    await screen.findByTestId('wisp-admin-error');
    expect(screen.queryByTestId('wisp-admin-empty')).toBeNull();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('moves the whole page to the lock / disabled state when a grants fetch returns 403 / 404 wisp_disabled', async () => {
    for (const [status, body, testId] of [
      [403, { error: 'x' }, 'wisp-admin-locked'],
      [404, { error: 'wisp_disabled' }, 'wisp-admin-disabled'],
    ] as const) {
      fetchWithAuth.mockReset();
      fetchWithAuth.mockImplementation((url: string) =>
        Promise.resolve(url === '/admin/wisp/overview' ? jsonRes(overview) : jsonRes(body, status)),
      );
      const { unmount } = render(<WispAdminPage />);
      fireEvent.click(await findInTable(`wisp-admin-partner-toggle-${P1}`));
      await screen.findByTestId(testId);
      unmount();
    }
  });

  it('shows the platform-admin lock state on 403', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ error: 'platform admin access required' }, 403));
    render(<WispAdminPage />);
    await screen.findByTestId('wisp-admin-locked');
  });

  it('shows the disabled notice on a 404 whose body says wisp_disabled', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ error: 'wisp_disabled' }, 404));
    render(<WispAdminPage />);
    const notice = await screen.findByTestId('wisp-admin-disabled');
    expect(notice.textContent).toContain('BREEZE_WISP_ENABLED');
  });

  // #10141: the routes were missing and the router's generic 404 read as "not enabled".
  it.each([
    ['a generic route 404', { error: 'Not Found' }],
    ['a 404 with a non-JSON body', null],
  ])('shows the error state, not "disabled", on %s', async (_label, body) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuth.mockResolvedValue(
      body === null
        ? ({ ok: false, status: 404, json: async () => { throw new SyntaxError('Unexpected token <'); } } as unknown as Response)
        : jsonRes(body, 404),
    );
    render(<WispAdminPage />);
    const error = await screen.findByTestId('wisp-admin-error');
    expect(error.textContent).toContain('Failed to load the Wisp overview');
    expect(screen.queryByTestId('wisp-admin-disabled')).toBeNull();
    spy.mockRestore();
  });

  it('shows a per-partner grants error, not "disabled", when the grants fetch is a generic 404', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuth.mockImplementation((url: string) =>
      Promise.resolve(url === '/admin/wisp/overview' ? jsonRes(overview) : jsonRes({ error: 'Not Found' }, 404)),
    );
    render(<WispAdminPage />);
    fireEvent.click(await findInTable(`wisp-admin-partner-toggle-${P1}`));
    await findInTable(`wisp-admin-grants-retry-${P1}`);
    expect(screen.queryByTestId('wisp-admin-disabled')).toBeNull();
    spy.mockRestore();
  });

  it('shows an error with retry', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'boom' }, 500));
    fetchWithAuth.mockResolvedValueOnce(jsonRes(overview));
    render(<WispAdminPage />);
    await screen.findByTestId('wisp-admin-error');
    fireEvent.click(screen.getByTestId('wisp-admin-retry'));
    await screen.findByTestId(`wisp-admin-table-row-${P1}`);
  });

  it('shows the empty state', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ partners: [] }));
    render(<WispAdminPage />);
    const el = await screen.findByTestId('wisp-admin-empty');
    expect(el.textContent).toContain('No partners have Wisp grants yet');
  });
});

describe('as a shared list', () => {
  const many = Array.from({ length: 60 }, (_, i) => wispPartner({
    partnerId: `p${i}`, partnerName: `Partner ${String(i).padStart(2, '0')}`, openConcerns: i === 55 ? 99 : 0, pausedGrants: i === 41 ? { user_paused: 12 } : {},
  }));
  const serve = (partners: unknown[] = many) => fetchWithAuth.mockImplementation(async (url: string) => jsonRes(url.startsWith('/admin/wisp/grants') ? grants : { partners }));
  const names = () => within(screen.getByTestId('wisp-admin-table')).getAllByRole('button', { name: /^Partner \d\d$/ }).map((button) => button.textContent);

  it('turns the pages in the browser and says how many partners there are', async () => {
    serve();
    render(<WispAdminPage />);
    expect(await screen.findByTestId('wisp-admin-pager-range')).toHaveTextContent('1–50 of 60');
    fireEvent.click(screen.getByTestId('wisp-admin-pager-next'));
    await waitFor(() => expect(names()).toHaveLength(10));
    expect(window.location.hash).toContain('page=2');
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('finds a partner of another page by name, and keeps the search in the address', async () => {
    serve();
    render(<WispAdminPage />);
    await screen.findByTestId('wisp-admin-table');
    fireEvent.change(screen.getByRole('textbox', { name: 'Search by partner' }), { target: { value: ' PARTNER 57 ' } });
    await waitFor(() => expect(names()).toEqual(['Partner 57']));
    expect(window.location.hash).toContain('q=');
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it.each([['openConcerns', 'Partner 55'], ['pausedGrants', 'Partner 41']])('sorts all partners by %s, not only those of the page', async (column, first) => {
    serve();
    render(<WispAdminPage />);
    await screen.findByTestId('wisp-admin-table');
    for (let presses = 0; presses < 2 && names()[0] !== first; presses += 1) {
      fireEvent.click(screen.getByTestId(`wisp-admin-table-sort-${column}`));
    }
    await waitFor(() => expect(names()[0]).toBe(first));
  });

  it('Refresh keeps the rows, the search and the open partner while it reads', async () => {
    serve();
    render(<WispAdminPage />);
    await screen.findByTestId('wisp-admin-table');
    fireEvent.change(screen.getByRole('textbox', { name: 'Search by partner' }), { target: { value: 'Partner 57' } });
    await waitFor(() => expect(names()).toEqual(['Partner 57']));
    fireEvent.click(inTable().getByTestId('wisp-admin-partner-toggle-p57'));
    await waitFor(() => expect(inTable().getByTestId('wisp-admin-grants-p57')).toHaveTextContent('Ada Lovelace'));

    const settle = new Map<string, (answer: Response) => void>();
    fetchWithAuth.mockImplementation((url: string) => new Promise<Response>((resolve) => { settle.set(url, resolve); }));
    fireEvent.click(screen.getByTestId('wisp-admin-refresh'));
    expect(names()).toEqual(['Partner 57']);
    expect(inTable().getByTestId('wisp-admin-grants-p57')).toHaveTextContent('Ada Lovelace');
    // The counts of a partner and the grants below them are of the same moment.
    settle.get('/admin/wisp/overview')!(jsonRes({ partners: many.map((partner) => ({ ...partner, activeGrants: 77 })) }));
    settle.get('/admin/wisp/grants?partnerId=p57')!(jsonRes({ grants: [{ ...grants.grants[0], grantorName: 'Grace Hopper' }] }));
    await waitFor(() => expect(screen.getByTestId('wisp-admin-table-row-p57')).toHaveTextContent('77'));
    await waitFor(() => expect(inTable().getByTestId('wisp-admin-grants-p57')).toHaveTextContent('Grace Hopper'));
    expect(names()).toEqual(['Partner 57']);
  });

  it('an older answer never replaces a newer one', async () => {
    const settle: ((answer: Response) => void)[] = [];
    fetchWithAuth.mockImplementation(() => new Promise<Response>((resolve) => { settle.push(resolve); }));
    render(<WispAdminPage />);
    fireEvent.click(screen.getByTestId('wisp-admin-refresh'));
    settle[1]!(jsonRes({ partners: [wispPartner({ partnerName: 'Newer' })] }));
    await screen.findByTestId('wisp-admin-table');
    settle[0]!(jsonRes({ error: 'boom' }, 500));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('wisp-admin-error')).toBeNull();
    expect(inTable().getByRole('button', { name: 'Newer' })).toBeInTheDocument();
  });

  describe('the grants of a partner, and the page read again', () => {
    /** Every read waits; `reads` has them in the order they were sent. */
    const held = () => {
      const reads: { url: string; answer: (body: unknown, status?: number) => Promise<void> }[] = [];
      fetchWithAuth.mockImplementation((url: string) => new Promise<Response>((resolve) => {
        reads.push({ url, answer: async (body, status) => { await act(async () => { resolve(jsonRes(body, status)); await new Promise((done) => setTimeout(done, 5)); }); } });
      }));
      return reads;
    };
    const page = { partners: [wispPartner({ partnerId: 'p9' })] };
    const openPartner = async () => {
      serve([wispPartner({ partnerId: 'p9' })]);
      render(<WispAdminPage />);
      fireEvent.click(await findInTable('wisp-admin-partner-toggle-p9'));
      await waitFor(() => expect(inTable().getByTestId('wisp-admin-grants-p9')).toHaveTextContent('Ada Lovelace'));
    };

    it.each([
      [403, { error: 'forbidden' }, 'wisp-admin-locked'],
      [404, { error: 'wisp_disabled' }, 'wisp-admin-disabled'],
    ])('an answer of %i to grants that were asked for before the page was read again ends nothing', async (status, body, testId) => {
      serve([wispPartner({ partnerId: 'p9' })]);
      render(<WispAdminPage />);
      const toggle = await findInTable('wisp-admin-partner-toggle-p9');
      const reads = held();
      fireEvent.click(toggle);
      fireEvent.click(screen.getByTestId('wisp-admin-refresh'));
      expect(reads.map(({ url }) => url)).toEqual(['/admin/wisp/grants?partnerId=p9', '/admin/wisp/overview', '/admin/wisp/grants?partnerId=p9']);
      await reads[1]!.answer(page);
      await reads[0]!.answer(body, status);
      expect(screen.queryByTestId(testId)).toBeNull();
      expect(screen.getByTestId('wisp-admin-table-row-p9')).toBeInTheDocument();
      await reads[2]!.answer(grants);
      expect(inTable().getByTestId('wisp-admin-grants-p9')).toHaveTextContent('Ada Lovelace');
    });

    it.each([
      [403, { error: 'forbidden' }, 'wisp-admin-locked'],
      [404, { error: 'wisp_disabled' }, 'wisp-admin-disabled'],
    ])('an answer of %i to the newest grants ends the page, and the counts that arrive after it do not open it again', async (status, body, testId) => {
      await openPartner();
      const reads = held();
      fireEvent.click(screen.getByTestId('wisp-admin-refresh'));
      await reads[1]!.answer(body, status);
      expect(screen.getByTestId(testId)).toBeInTheDocument();
      await reads[0]!.answer(page);
      expect(screen.getByTestId(testId)).toBeInTheDocument();
    });

    it('says that the grants of the open partner are being read again, and keeps them until then', async () => {
      await openPartner();
      const shown = () => inTable().getByTestId('wisp-admin-grants-p9');
      expect(within(shown()).queryByRole('status')).toBeNull();
      const reads = held();
      fireEvent.click(screen.getByTestId('wisp-admin-refresh'));
      expect(within(shown()).getByRole('status')).toHaveTextContent('Loading grants again. The ones shown are from before.');
      expect(shown()).toHaveTextContent('Ada Lovelace');
      // The counts are new by now; the grants below them are not yet.
      await reads[0]!.answer(page);
      expect(within(shown()).getByRole('status')).toBeInTheDocument();
      await reads[1]!.answer({ grants: [{ ...grants.grants[0], grantorName: 'Grace Hopper' }] });
      expect(within(shown()).queryByRole('status')).toBeNull();
      expect(shown()).toHaveTextContent('Grace Hopper');
    });

    it('says so as well when the partner had no grants, or when they could not be read before', async () => {
      await openPartner();
      for (const before of [{ status: 200, body: { grants: [] }, text: 'This partner has no grants' }, { status: 500, body: {}, text: 'Failed to load grants' }]) {
        fetchWithAuth.mockImplementation(async (url: string) => (url === '/admin/wisp/overview' ? jsonRes(page) : jsonRes(before.body, before.status)));
        fireEvent.click(screen.getByTestId('wisp-admin-refresh'));
        await waitFor(() => expect(inTable().getByTestId('wisp-admin-grants-p9')).toHaveTextContent(before.text));
        const reads = held();
        fireEvent.click(screen.getByTestId('wisp-admin-refresh'));
        expect(inTable().getByTestId('wisp-admin-grants-p9')).toHaveTextContent('Loading grants...');
        expect(inTable().getByTestId('wisp-admin-grants-p9')).not.toHaveTextContent(before.text);
        await reads[0]!.answer(page);
        await reads[1]!.answer(grants);
      }
    });

    it('Retry after the page could not be read again reads the open grants too', async () => {
      await openPartner();
      const reads = held();
      fireEvent.click(screen.getByTestId('wisp-admin-refresh'));
      await reads[0]!.answer({}, 500);
      fireEvent.click(screen.getByTestId('wisp-admin-retry'));
      expect(reads.map(({ url }) => url)).toEqual(Array(2).fill(['/admin/wisp/overview', '/admin/wisp/grants?partnerId=p9']).flat());
      // Of the read before the retry: it ends nothing.
      await reads[1]!.answer({ error: 'forbidden' }, 403);
      await reads[2]!.answer(page);
      await reads[3]!.answer(grants);
      expect(screen.queryByTestId('wisp-admin-locked')).toBeNull();
      expect(inTable().getByTestId('wisp-admin-grants-p9')).toHaveTextContent('Ada Lovelace');
    });
  });

  it('a phone gets a card for each partner, which opens the grants too', async () => {
    serve([wispPartner({ partnerId: 'p9' })]);
    render(<WispAdminPage />);
    const cards = within(await screen.findByTestId('wisp-admin-cards'));
    fireEvent.click(cards.getByRole('button', { name: 'Acme MSP' }));
    await waitFor(() => expect(cards.getByTestId('wisp-admin-grants-p9')).toHaveTextContent('Ada Lovelace'));
  });

  it('names the organization of a grant that the viewer knows, as a link to its record', async () => {
    useOrgStore.setState({ organizations: [{ id: 'org-uuid-1234', name: 'Example Customer' }] as never, organizationsLoaded: true });
    serve([wispPartner({ partnerId: 'p9' })]);
    render(<WispAdminPage />);
    fireEvent.click(await findInTable('wisp-admin-partner-toggle-p9'));
    await waitFor(() => expect(inTable().getByRole('link', { name: 'Example Customer' })).toHaveAttribute('href', expect.stringContaining('org-uuid-1234')));
  });
});
