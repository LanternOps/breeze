// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '@/lib/i18n';
const pageApi = vi.hoisted(() => ({ updateTrustPage: vi.fn(), getTrustPage: vi.fn() }));
vi.mock('@/lib/api/trustPage', () => pageApi);
const api = vi.hoisted(() => ({
  pageTrustAccessRequests: vi.fn(), approveTrustAccessRequest: vi.fn(), denyTrustAccessRequest: vi.fn(),
  revokeTrustAccessGrant: vi.fn(), resendTrustAccessGrant: vi.fn(),
}));
vi.mock('@/lib/api/trustPageAccess', () => api);
const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/shared/Toast', () => ({ showToast: toast }));
const emailFlag = vi.hoisted(() => ({ value: true as boolean | undefined }));
vi.mock('@/lib/useEmailConfigured', () => ({ useEmailConfigured: () => emailFlag.value }));
import TrustAccessSection from './TrustAccessSection';

const ok = () => new Response(JSON.stringify({ data: {} }), { status: 200 });
const fail = (status: number, code: string) => new Response(JSON.stringify({ error: 'x', code }), { status });
const orgFetch = vi.fn() as never;
const row = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  id, status, requesterEmail: `${id}@ins.test`, requesterName: `Name ${id}`, requesterCompany: 'Example Ins', purpose: 'Underwriting review',
  ndaAccepted: false, createdAt: '2026-10-17T10:00:00.000Z', emailVerifiedAt: null, decidedAt: null, decisionNote: null,
  grantExpiresAt: null, revokedAt: null, downloadCount: 0, lastDownloadedAt: null, grantedDocumentIds: [],
  expiresAt: null, expired: false, ...over,
});
const page = (over: Record<string, unknown> = {}) => ({ id: 'pg', publishedAt: '2026-10-10T00:00:00.000Z', publicationRevision: 5, ndaText: null, accessRequestCreatesTicket: false, ...over });
const gatedDoc = { documentId: 'd1', visibility: 'gated', disclosureConfirmedAt: '2026-10-01T00:00:00Z', sortOrder: 0, title: 'SOC 2', category: 'report', contentType: 'application/pdf', byteSize: 1, supersededByDocumentId: null, deleted: false };
const answer = (rows: unknown[], total = rows.length) => api.pageTrustAccessRequests.mockResolvedValue({ requests: rows, total });
/** The query of the newest read of the list. */
const asked = () => api.pageTrustAccessRequests.mock.lastCall![2] as Record<string, unknown>;
/** In the table; the same row stands in the cards of a phone. Approve is beside the row menu, the others are in it. */
const press = async (verb: string, id: string) => {
  const tr = await screen.findByTestId(`trust-access-table-row-${id}`);
  if (verb === 'approve') return fireEvent.click(within(tr).getByTestId(`trust-access-inline-approve-${id}`));
  fireEvent.click(within(tr).getByTestId(`trust-access-menu-${id}`));
  fireEvent.click(await screen.findByTestId(`trust-access-action-${verb}-${id}`));
};
const mount = (o: { canWrite?: boolean; page?: Record<string, unknown>; documents?: unknown[] } = {}) => {
  const onReload = vi.fn(async () => {});
  render(<TrustAccessSection orgId="o1" orgFetch={orgFetch} canWrite={o.canWrite ?? true} onReload={onReload}
    state={{ page: page(o.page), documents: o.documents ?? [gatedDoc] } as never} />);
  return onReload;
};

beforeEach(() => {
  vi.clearAllMocks();
  emailFlag.value = true;
  pageApi.updateTrustPage.mockResolvedValue(ok());
  answer([row('r1', 'pending_approval'), row('r2', 'approved', { grantExpiresAt: '2026-10-24T00:00:00.000Z', expiresAt: '2026-10-24T00:00:00.000Z' })]);
  window.location.hash = '#trust';
  for (const fn of [api.approveTrustAccessRequest, api.denyTrustAccessRequest, api.revokeTrustAccessGrant, api.resendTrustAccessGrant]) fn.mockResolvedValue(ok());
});

describe('TrustAccessSection', () => {
  it('lists the requests with status, requester, company, purpose and expiry', async () => {
    mount();
    const r1 = await screen.findByTestId('trust-access-table-row-r1');
    expect(within(r1).getByText('Awaiting your decision')).toBeInTheDocument();
    expect(within(r1).getByText('Name r1')).toBeInTheDocument();
    expect(within(r1).getByText('Example Ins')).toBeInTheDocument();
    expect(within(r1).getByText('Underwriting review')).toBeInTheDocument();
    expect(screen.getByTestId('trust-access-table-row-r2')).toHaveTextContent('Approved');
  });

  it('a mail address breaks at the @ before it breaks inside a word', async () => {
    mount();
    const mail = within(await screen.findByTestId('trust-access-table-row-r1')).getByText('r1@ins.test');
    expect(mail.innerHTML).toBe('r1<wbr>@ins<wbr>.test');
    expect(mail).toHaveClass('break-words');
    expect(mail).not.toHaveClass('break-all');
  });

  it('Approve calls the API through runAction and reloads the list', async () => {
    mount();
    await press('approve', 'r1');
    await waitFor(() => expect(api.approveTrustAccessRequest).toHaveBeenCalledWith(orgFetch, 'o1', 'r1'));
    await waitFor(() => expect(api.pageTrustAccessRequests).toHaveBeenCalledTimes(2));
  });

  it('Approve without MFA shows the MFA message (403 MFA_REQUIRED)', async () => {
    api.approveTrustAccessRequest.mockResolvedValueOnce(fail(403, 'MFA_REQUIRED'));
    mount();
    await press('approve', 'r1');
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/requires multi-factor authentication/) })));
    expect(api.pageTrustAccessRequests).toHaveBeenCalledTimes(1);   // a refused approve does not reload
  });

  it('Deny asks for confirmation and sends the note', async () => {
    mount();
    await press('deny', 'r1');
    fireEvent.change(await screen.findByTestId('trust-access-deny-note'), { target: { value: 'Please sign the NDA first' } });
    fireEvent.click(screen.getByTestId('trust-access-deny-confirm'));
    await waitFor(() => expect(api.denyTrustAccessRequest).toHaveBeenCalledWith(orgFetch, 'o1', 'r1', 'Please sign the NDA first'));
  });

  it('Revoke (confirmed) and Resend act on an approved grant', async () => {
    mount();
    await press('revoke', 'r2');
    fireEvent.click(await screen.findByTestId('trust-access-revoke-confirm'));
    await waitFor(() => expect(api.revokeTrustAccessGrant).toHaveBeenCalledWith(orgFetch, 'o1', 'r2'));
    await press('resend', 'r2');
    await waitFor(() => expect(api.resendTrustAccessGrant).toHaveBeenCalledWith(orgFetch, 'o1', 'r2'));
  });

  it('read-only users see the table without actions or settings controls', async () => {
    mount({ canWrite: false });
    await screen.findByTestId('trust-access-table-row-r1');
    expect(screen.queryByTestId('trust-access-inline-approve-r1')).toBeNull();
    expect(screen.queryByTestId('trust-access-menu-r2')).toBeNull();
    expect(screen.getByTestId('trust-access-nda')).toBeDisabled();
    expect(screen.getByTestId('trust-access-save')).toBeDisabled();
  });

  it('saves the NDA text and ticket switch with the page revision', async () => {
    const onReload = mount();
    fireEvent.change(screen.getByTestId('trust-access-nda'), { target: { value: '  Keep it confidential.  ' } });
    fireEvent.click(screen.getByTestId('trust-access-ticket'));
    fireEvent.click(screen.getByTestId('trust-access-save'));
    await waitFor(() => expect(pageApi.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', {
      ndaText: 'Keep it confidential.', accessRequestCreatesTicket: true, expectedRevision: 5,
    }));
    await waitFor(() => expect(onReload).toHaveBeenCalled());
  });

  it('an emptied NDA saves as null', async () => {
    mount({ page: { ndaText: 'Old terms' } });
    fireEvent.change(screen.getByTestId('trust-access-nda'), { target: { value: '   ' } });
    fireEvent.click(screen.getByTestId('trust-access-save'));
    await waitFor(() => expect(pageApi.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', expect.objectContaining({ ndaText: null })));
  });

  describe('settings changed elsewhere are not written over', () => {
    const el = (over: Record<string, unknown>) => (
      <TrustAccessSection orgId="o1" orgFetch={orgFetch} canWrite onReload={async () => {}} state={{ page: page(over), documents: [gatedDoc] } as never} />
    );
    const old = { ndaText: 'Old terms' };
    const nda = () => screen.getByTestId('trust-access-nda');
    const typeNda = (value: string) => fireEvent.change(nda(), { target: { value } });
    const save = () => fireEvent.click(screen.getByTestId('trust-access-save'));

    it('terms saved by a colleague, seen through a reload, stay when only the ticket setting is saved', async () => {
      const { rerender } = render(el(old));
      fireEvent.click(screen.getByTestId('trust-access-ticket'));
      rerender(el({ ndaText: 'Their terms', publicationRevision: 6 }));
      expect(nda()).toHaveValue('Their terms');
      expect(screen.getByTestId('trust-access-taken-over')).toHaveTextContent('Non-disclosure terms');
      expect(screen.getByTestId('trust-access-ticket')).toBeChecked();
      save();
      await waitFor(() => expect(pageApi.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { accessRequestCreatesTicket: true, expectedRevision: 6 }));
    });

    it('a 409 reads the page again and shows both terms; "keep mine" saves on the new revision', async () => {
      pageApi.updateTrustPage.mockResolvedValueOnce(fail(409, 'REVISION_MISMATCH'));
      pageApi.getTrustPage.mockResolvedValue({ page: page({ ndaText: 'Their terms', publicationRevision: 6 }), documents: [gatedDoc] });
      render(el(old));
      typeNda('My terms');
      save();
      expect(await screen.findByTestId('trust-access-conflict-nda-saved')).toHaveTextContent('Their terms');
      expect(screen.getByTestId('trust-access-conflict-nda-own')).toHaveTextContent('My terms');
      expect(screen.getByTestId('trust-access-save')).toBeDisabled();
      await waitFor(() => expect(screen.getByTestId('trust-access-conflict-nda-keep')).toBeEnabled());
      fireEvent.click(screen.getByTestId('trust-access-conflict-nda-keep'));
      expect(nda()).toHaveFocus();
      save();
      await waitFor(() => expect(pageApi.updateTrustPage).toHaveBeenLastCalledWith(orgFetch, 'o1', { ndaText: 'My terms', expectedRevision: 6 }));
    });

    it('a 409 for a change to something else sends the terms again', async () => {
      pageApi.updateTrustPage.mockResolvedValueOnce(fail(409, 'REVISION_MISMATCH'));
      pageApi.getTrustPage.mockResolvedValue({ page: page({ ...old, publicationRevision: 8 }), documents: [gatedDoc] });
      render(el(old));
      typeNda('My terms');
      save();
      await waitFor(() => expect(pageApi.updateTrustPage).toHaveBeenLastCalledWith(orgFetch, 'o1', { ndaText: 'My terms', expectedRevision: 8 }));
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });

    it('untouched settings have nothing to save, and two quick clicks send one request', async () => {
      render(el(old));
      expect(screen.getByTestId('trust-access-save')).toBeDisabled();
      typeNda('My terms');
      save();
      save();
      await waitFor(() => expect(screen.getByTestId('trust-access-save')).toBeEnabled());
      expect(pageApi.updateTrustPage).toHaveBeenCalledTimes(1);
    });
  });

  it('shows "Requests open once the page is published" for an unpublished page with gated documents', async () => {
    mount({ page: { publishedAt: null } });
    expect(await screen.findByTestId('trust-access-unpublished')).toHaveTextContent('Requests open once the page is published');
  });

  it('hints how to accept requests when no document is gated', async () => {
    mount({ documents: [{ ...gatedDoc, visibility: 'public' }] });
    expect(await screen.findByTestId('trust-access-no-gated')).toBeInTheDocument();
    expect(screen.queryByTestId('trust-access-unpublished')).toBeNull();
  });

  it('asks the server for the open requests first, one page, and says how many there are', async () => {
    answer([row('r1', 'pending_approval')], 137);
    mount();
    await screen.findByTestId('trust-access-table-row-r1');
    expect(api.pageTrustAccessRequests).toHaveBeenCalledWith(orgFetch, 'o1', expect.objectContaining({ offset: 0, sort: undefined, status: undefined }), expect.any(AbortSignal));
    expect(screen.getByTestId('trust-access-pager-range')).toHaveTextContent('137');
    fireEvent.click(screen.getByTestId('trust-access-pager-next'));
    await waitFor(() => expect(asked().offset).toBe(asked().limit));
  });

  it('filters by the status the address names, which a press can set', async () => {
    mount();
    await screen.findByTestId('trust-access-table-row-r1');
    fireEvent.click(screen.getByTestId('trust-access-filter-quick-pending_approval'));
    await waitFor(() => expect(asked().status).toBe('pending_approval'));
    expect(window.location.hash).toMatch(/^#trust&access\.filters=/);
    // The same address opens the same list.
    cleanup();
    mount();
    await waitFor(() => expect(asked().status).toBe('pending_approval'));
  });

  it('sorts on the server, over every request', async () => {
    mount();
    fireEvent.click(await screen.findByTestId('trust-access-table-sort-company'));
    await waitFor(() => expect(asked()).toMatchObject({ sort: 'company', order: 'asc' }));
  });

  it('searches on the server and keeps the name out of the address', async () => {
    mount();
    await screen.findByTestId('trust-access-table-row-r1');
    fireEvent.change(screen.getByTestId('trust-access-filter-search'), { target: { value: 'r1@ins.test' } });
    await waitFor(() => expect(asked().search).toBe('r1@ins.test'));
    expect(window.location.href).not.toMatch(/ins\.test|q=/);
  });

  it('repeats no name, address or purpose in a title attribute', async () => {
    const purpose = `Name r1 writes: ${'why '.repeat(60)}`;
    answer([row('r1', 'pending_approval', { purpose })]);
    const { container } = render(<div />);
    mount();
    const tr = await screen.findByTestId('trust-access-table-row-r1');
    expect(within(tr).getByTestId('trust-access-menu-r1')).toHaveAccessibleName('Actions for Name r1');
    for (const el of container.ownerDocument.querySelectorAll('[title]')) expect(el.getAttribute('title')).not.toMatch(/Name r1|ins\.test|Example Ins/);
    const more = within(tr).getByTestId('trust-access-purpose-r1');
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(more);
    expect(within(tr).getByText('Show less')).toHaveAttribute('aria-expanded', 'true');
  });

  it('an open request offers no Revoke, a lapsed grant offers nothing', async () => {
    answer([row('r1', 'pending_verification'), row('r3', 'approved', { expired: true, expiresAt: '2026-10-24T00:00:00.000Z' })]);
    mount();
    const tr = await screen.findByTestId('trust-access-table-row-r1');
    fireEvent.click(within(tr).getByTestId('trust-access-menu-r1'));
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual(['Deny']);
    expect(screen.queryByTestId('trust-access-menu-r3')).toBeNull();
    expect(within(screen.getByTestId('trust-access-table-row-r3')).getByText('Expired')).toBeInTheDocument();
  });

  it('reads the list again when somebody else decided the request meanwhile', async () => {
    api.approveTrustAccessRequest.mockResolvedValueOnce(fail(409, 'INVALID_STATE'));
    mount();
    await press('approve', 'r1');
    await waitFor(() => expect(api.pageTrustAccessRequests).toHaveBeenCalledTimes(2));
  });

  it('a request that is gone leaves the list', async () => {
    api.approveTrustAccessRequest.mockResolvedValueOnce(fail(404, 'NOT_FOUND'));
    mount();
    await screen.findByTestId('trust-access-table-row-r1');
    answer([row('r2', 'approved')]);
    await press('approve', 'r1');
    await waitFor(() => expect(screen.queryByTestId('trust-access-table-row-r1')).toBeNull());
  });

  it('after an answer the row shows its new state, on the same page with the same search and order', async () => {
    const many = (status: string) => [row('r1', status), ...Array.from({ length: 49 }, (_, i) => row(`x${i}`, 'pending_approval'))];
    answer(many('pending_approval'), 120);
    mount();
    fireEvent.change(await screen.findByTestId('trust-access-filter-search'), { target: { value: 'ins' } });
    await waitFor(() => expect(asked()).toMatchObject({ search: 'ins' }));
    fireEvent.click(screen.getByTestId('trust-access-table-sort-requester'));
    await waitFor(() => expect(asked()).toMatchObject({ sort: 'requester' }));
    fireEvent.click(screen.getByTestId('trust-access-pager-next'));
    await waitFor(() => expect(asked()).toMatchObject({ offset: 50 }));
    await screen.findByTestId('trust-access-table-row-r1');
    const before = asked();
    answer(many('approved'), 120);
    await press('approve', 'r1');
    await waitFor(() => expect(screen.getByTestId('trust-access-table-row-r1')).toHaveTextContent('Approved'));
    expect(asked()).toEqual(before);
  });

  it('when the last request of the last page is gone, the page before it is shown', async () => {
    window.location.hash = '#trust&access.page=2';
    api.pageTrustAccessRequests.mockImplementation(async (_f: unknown, _o: unknown, q: { offset: number }) => (
      q.offset > 0 ? { requests: [], total: 1 } : { requests: [row('r1', 'pending_approval')], total: 1 }));
    mount();
    expect(await screen.findByTestId('trust-access-table-row-r1')).toBeInTheDocument();
  });

  it('a refused denial keeps the note for the next try', async () => {
    api.denyTrustAccessRequest.mockResolvedValueOnce(fail(500, 'X'));
    mount();
    await press('deny', 'r1');
    fireEvent.change(await screen.findByTestId('trust-access-deny-note'), { target: { value: 'Sign first' } });
    fireEvent.click(screen.getByTestId('trust-access-deny-confirm'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    await press('deny', 'r1');
    expect(await screen.findByTestId('trust-access-deny-note')).toHaveValue('Sign first');
  });

  it('a failed read says so and can be tried again', async () => {
    api.pageTrustAccessRequests.mockRejectedValueOnce(new Error('down'));
    mount();
    fireEvent.click(await screen.findByTestId('trust-access-state-retry'));
    expect(await screen.findByTestId('trust-access-table-row-r1')).toBeInTheDocument();
  });

  it('says that there are no requests yet', async () => {
    answer([]);
    mount();
    expect(await screen.findByTestId('trust-access-empty')).toHaveTextContent('No requests yet.');
  });

  describe('no email transport (#9256)', () => {
    it('Approve says the requester was emailed when email is configured', async () => {
      mount();
      await press('approve', 'r1');
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/requester was emailed/) })));
    });

    it('Approve says the requester was NOT emailed when email is not configured', async () => {
      emailFlag.value = false;
      mount();
      await press('approve', 'r1');
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/No email service is configured.*not emailed/) })));
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/was emailed/) }));
    });

    it('Approve keeps the default copy while the capability is unknown', async () => {
      emailFlag.value = undefined;
      mount();
      await press('approve', 'r1');
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/requester was emailed/) })));
    });

    it('Resend says a new link was emailed when configured', async () => {
      mount();
      await press('resend', 'r2');
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/new download link was emailed/) })));
    });

    it('Resend says it was NOT emailed when email is not configured', async () => {
      emailFlag.value = false;
      mount();
      await press('resend', 'r2');
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/No email service is configured.*not emailed/) })));
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/was emailed/) }));
    });
  });
});
