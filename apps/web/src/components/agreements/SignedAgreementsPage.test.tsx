import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// fetchWithAuth is called directly to load the org-name lookup (same idiom as TemplatesPage).
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', async (original) => ({
  ...(await original<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const docsApi = vi.hoisted(() => ({
  listContractDocuments: vi.fn(),
  linkContractDocument: vi.fn(),
}));
vi.mock('../../lib/api/contractDocuments', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api/contractDocuments')>();
  return { ...orig, ...docsApi };
});

const requestsApi = vi.hoisted(() => ({
  listAgreementRequests: vi.fn(),
  getAgreementRequestLink: vi.fn(),
  voidAgreementRequest: vi.fn(),
  deleteAgreementRequest: vi.fn(),
}));
vi.mock('../../lib/api/agreementRequests', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api/agreementRequests')>();
  return { ...orig, ...requestsApi };
});

const download = vi.hoisted(() => vi.fn());
vi.mock('../billing/shared/usePdfDownload', () => ({ downloadPdf: download }));

const contractsApi = vi.hoisted(() => ({
  listContracts: vi.fn(),
}));
vi.mock('../../lib/api/contracts', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api/contracts')>();
  return { ...orig, ...contractsApi };
});


// The dialog has its own suite; here it is a stub that exposes the props the
// page passes and a way to fire onRecorded.
vi.mock('./RecordSignedAgreementDialog', () => ({
  default: (p: { open: boolean; lockedOrgId?: string; lockedContractId?: string; onRecorded: (id: string) => void; onResultUnknown: () => void }) =>
    p.open ? (
      <div data-testid="agreements-record-dialog" data-org={p.lockedOrgId ?? ''} data-contract={p.lockedContractId ?? ''}>
        <button type="button" data-testid="stub-recorded" onClick={() => p.onRecorded('sa-1')} />
        <button type="button" data-testid="stub-record-unknown" onClick={() => p.onResultUnknown()} />
      </div>
    ) : null,
}));

// The send dialog has its own suite; here it exposes the props the page passes
// and a way to fire onSent.
vi.mock('./SendAgreementDialog', () => ({
  default: (p: { open: boolean; lockedOrgId?: string; lockedContractId?: string; onSent: () => void }) =>
    p.open ? (
      <div data-testid="agreements-send-dialog" data-org={p.lockedOrgId ?? ''} data-contract={p.lockedContractId ?? ''}>
        <button type="button" data-testid="stub-sent" onClick={() => p.onSent()} />
      </div>
    ) : null,
}));

import { useAuthStore } from '../../stores/auth';
import { rowAction, rowOffers, tableRow } from '@/__tests__/listRowKit';
import SignedAgreementsPage from './SignedAgreementsPage';

const perms = {
  set granted(grants: Set<string>) {
    const permissions = [...grants].map((grant) => ({ resource: grant.split(':')[0], action: grant.split(':')[1] }));
    useAuthStore.setState({ user: { permissions } as never, tokens: { accessToken: 'token' } as never, preferencesUnread: false });
  },
};
/** The rows of the table with this mark; the phone cards beside it hold the same rows. */
const rowsWith = async (mark: string) => (await screen.findAllByTestId(mark))
  .map((cell) => cell.closest('tr')).filter((row) => row !== null);
const documentRows = () => rowsWith('contract-document-row');
const press = async (label: string) => fireEvent.click(rowAction((await documentRows())[0]!, label));

const resp = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const UNATTACHED_DOC = {
  id: 'doc-1',
  orgId: 'org-1',
  contractId: null,
  quoteId: 'q-1',
  templateId: 't-1',
  templateVersionId: 'v-1',
  templateName: 'MSA',
  templateVersionNumber: 2,
  signerName: 'Jane Doe',
  signedAt: '2026-06-15T00:00:00Z',
  signerEmail: null,
  acceptanceOrigin: 'customer',
  acceptanceMethod: 'typed-signature',
  acceptanceReference: null,
  evidenceAvailable: true,
  sourceKind: 'quote',
  agreementRequestId: null,
  mime: 'application/pdf',
  quoteNumber: 'Q-2026-0001',
  byteSize: 2048,
  sha256: 'a'.repeat(64),
  createdAt: '2026-06-15T00:00:00Z',
};

const REQUEST_ROW = {
  id: 'ar-1', orgId: 'org-1', status: 'sent', templateId: 't-1', templateVersionId: 'v-1', contractId: null,
  label: null, coverMessage: null, variableValues: {}, expiresAt: null, sentAt: '2026-11-01T00:00:00Z',
  firstViewedAt: null, signedAt: null, declinedAt: null, voidedAt: null, expiredAt: null, declineReason: null,
  voidReason: null, reminderCount: 0, createdAt: '2026-11-01T00:00:00Z', templateName: 'MSA',
  templateVersionNumber: 2, signedAgreementId: null, recipients: ['a@acme.test'],
};

describe('SignedAgreementsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    perms.granted = new Set(['agreements:read', 'agreements:write', 'contracts:read', 'organizations:read']);
    window.history.replaceState(null, '', '/agreements/signed');
    fetchWithAuth.mockResolvedValue(resp({ data: [{ id: 'org-1', name: 'Acme' }] }));
    docsApi.listContractDocuments.mockResolvedValue(resp({ data: [UNATTACHED_DOC] }));
    contractsApi.listContracts.mockResolvedValue(resp({ data: [{ id: 'ct-1', name: 'Acme MSA', orgId: 'org-1' }] }));
    docsApi.linkContractDocument.mockResolvedValue(resp({ data: { ...UNATTACHED_DOC, contractId: 'ct-1' } }));
    requestsApi.listAgreementRequests.mockResolvedValue(resp({ data: [REQUEST_ROW] }));
  });

  it('fetches the whole inventory by default and renders a row per document', async () => {
    render(<SignedAgreementsPage />);
    await screen.findByTestId('signed-agreements-tab');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Signed agreements');

    await waitFor(() =>
      expect(docsApi.listContractDocuments).toHaveBeenCalledWith(expect.objectContaining({ linked: 'all' })),
    );
    const rows = await documentRows();
    expect(rows).toHaveLength(1);
    expect(within(rows[0]!).getByText(/MSA/)).toBeInTheDocument();
    expect(within(rows[0]!).getByText('Jane Doe')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('Acme')).toBeInTheDocument();
  });

  it('shows an empty state when there are no unattached documents', async () => {
    docsApi.listContractDocuments.mockResolvedValue(resp({ data: [] }));
    render(<SignedAgreementsPage />);
    await waitFor(() => expect(screen.getByTestId('contract-documents-empty')).toBeInTheDocument());
  });

  it('surfaces an error (not an empty "no contracts") when the contract fetch fails', async () => {
    contractsApi.listContracts.mockResolvedValue(resp({ error: 'boom' }, 500));
    render(<SignedAgreementsPage />);
    const rows = await documentRows();
    fireEvent.click(rowAction(rows[0]!, 'Link to contract'));

    await screen.findByTestId('contract-document-link-dialog');
    // The failure renders the link-error, never the misleading "No contracts" copy.
    await screen.findByTestId('contract-document-link-error');
    expect(screen.queryByText(/No contracts found/i)).not.toBeInTheDocument();
  });

  it('links a document to a contract and reloads the list', async () => {
    render(<SignedAgreementsPage />);
    const rows = await documentRows();
    fireEvent.click(rowAction(rows[0]!, 'Link to contract'));

    await screen.findByTestId('contract-document-link-dialog');
    await waitFor(() => expect(contractsApi.listContracts).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-1' })));

    const select = screen.getByTestId('contract-document-link-select');
    await within(select).findByRole('option', { name: 'Acme MSA' });
    fireEvent.change(select, { target: { value: 'ct-1' } });
    fireEvent.click(screen.getByTestId('contract-document-link-confirm'));

    await waitFor(() => expect(docsApi.linkContractDocument).toHaveBeenCalledWith('doc-1', 'ct-1'));
    // reloads after a successful link
    await waitFor(() => expect(docsApi.listContractDocuments).toHaveBeenCalledTimes(2));
  });
  it('offers every contract of the organization, not only the first page (F1)', async () => {
    const page = (from: number, n: number) => resp({ data: Array.from({ length: n }, (_, i) => ({ id: `ct-${from + i}`, name: `Contract ${from + i}`, orgId: 'org-1' })) });
    contractsApi.listContracts.mockImplementation(async (q: { cursor?: string }) => (q.cursor === 'ct-99' ? page(100, 3) : page(0, 100)));
    render(<SignedAgreementsPage />);
    await press('Link to contract');
    const select = await screen.findByTestId('contract-document-link-select');
    expect(within(select).getByRole('option', { name: 'Contract 102' })).toBeInTheDocument();
    expect(contractsApi.listContracts.mock.calls.map((c) => c[0])).toEqual([
      { orgId: 'org-1', limit: 100 }, { orgId: 'org-1', limit: 100, cursor: 'ct-99' },
    ]);
  });

  it('closes the link dialog with Escape and sends nothing (F4)', async () => {
    render(<SignedAgreementsPage />);
    await press('Link to contract');
    await screen.findByTestId('contract-document-link-select');
    const dialog = screen.getByRole('dialog', { name: 'Link to a contract' });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('contract-document-link-dialog')).toBeNull());
    expect(docsApi.linkContractDocument).not.toHaveBeenCalled();
  });

  it('says that the result of a link is not known when no answer came, and reads again (F4)', async () => {
    docsApi.linkContractDocument.mockRejectedValue(new TypeError('Failed to fetch'));
    render(<SignedAgreementsPage />);
    await press('Link to contract');
    fireEvent.change(await screen.findByTestId('contract-document-link-select'), { target: { value: 'ct-1' } });
    fireEvent.click(screen.getByTestId('contract-document-link-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/not known/i) })));
    await waitFor(() => expect(docsApi.listContractDocuments).toHaveBeenCalledTimes(2));
    expect(docsApi.linkContractDocument).toHaveBeenCalledTimes(1);
  });

  it('refetches with linked=unlinked when the Unlinked only chip is turned on', async () => {
    render(<SignedAgreementsPage />);
    await screen.findByTestId('signed-agreements-tab');
    fireEvent.click(screen.getByTestId('signed-agreements-unlinked-filter'));
    await waitFor(() =>
      expect(docsApi.listContractDocuments).toHaveBeenLastCalledWith(
        expect.objectContaining({ linked: 'unlinked' }),
      ),
    );
    expect(window.location.hash).toContain('unlinked=1');
  });

  it('pins to one org and hides the Organization column when lockedOrgId is set', async () => {
    render(<SignedAgreementsPage lockedOrgId="org-1" />);
    await waitFor(() =>
      expect(docsApi.listContractDocuments).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: 'org-1', linked: 'all' }),
      ),
    );
    expect(screen.queryByText('Organization')).not.toBeInTheDocument();
  });

  it('takes the name of its organization from the record, and reads no organizations', async () => {
    const organizationReads = () => fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith('/orgs/organizations')).length;
    const read = render(<SignedAgreementsPage lockedOrgId="org-1" />);
    await waitFor(() => expect(organizationReads()).toBe(1));
    read.unmount();
    fetchWithAuth.mockClear();
    render(<SignedAgreementsPage lockedOrgId="org-1" lockedOrgName="Name of the record" />);
    await documentRows();
    // The search of the list finds a row by the organization's name too.
    fireEvent.change(screen.getByTestId('contract-documents-filter-search'), { target: { value: 'name of the record' } });
    expect(await documentRows()).not.toHaveLength(0);
    expect(organizationReads()).toBe(0);
  });

  it('pins to one contract, hides the Contract column and offers no link action', async () => {
    render(<SignedAgreementsPage lockedContractId="ct-1" />);
    await waitFor(() =>
      expect(docsApi.listContractDocuments).toHaveBeenCalledWith(expect.objectContaining({ contractId: 'ct-1' })),
    );
    const rows = await documentRows();
    expect(rowOffers(rows[0]!)).toEqual(['Download PDF', 'Original']);
    expect(screen.queryByText('Contract')).not.toBeInTheDocument();
  });

  it('renders the acceptance subtitle from the quote, signer and signed date', async () => {
    render(<SignedAgreementsPage />);
    const rows = await documentRows();
    expect(within(rows[0]!).getByTestId('signed-agreement-subtitle'))
      .toHaveTextContent(/Q-2026-0001.*Jane Doe/);
  });

  it('says acceptance evidence is unavailable instead of a blank signer on a legacy row (#8865 W1b)', async () => {
    docsApi.listContractDocuments.mockResolvedValue(resp({
      data: [{
        ...UNATTACHED_DOC, quoteId: null, quoteNumber: null, signerName: null, signedAt: null,
        acceptanceOrigin: null, acceptanceMethod: null, evidenceAvailable: false,
      }],
    }));
    render(<SignedAgreementsPage />);
    const rows = await documentRows();
    expect(within(rows[0]!).getByTestId('signed-agreement-signer'))
      .toHaveTextContent('Accepted via quote — acceptance evidence unavailable');
    // The subtitle says the same thing instead of "Signed by — on —".
    const subtitle = within(rows[0]!).getByTestId('signed-agreement-subtitle');
    expect(subtitle).toHaveTextContent('Accepted via quote — acceptance evidence unavailable');
    expect(subtitle).not.toHaveTextContent('—  on');
    expect(subtitle.textContent).not.toMatch(/by — on —/);
  });

  it('says "recorded by MSP" with the method and "scanned copy" for a request-sourced on-behalf image (#8865 W1c)', async () => {
    docsApi.listContractDocuments.mockResolvedValue(resp({
      data: [{
        ...UNATTACHED_DOC, sourceKind: 'request', agreementRequestId: 'ar-1', quoteId: null, quoteNumber: null,
        acceptanceOrigin: 'on_behalf', acceptanceMethod: 'purchase_order', mime: 'image/png',
      }],
    }));
    render(<SignedAgreementsPage />);
    const rows = await documentRows();
    const subtitle = within(rows[0]!).getByTestId('signed-agreement-subtitle');
    expect(subtitle).toHaveTextContent('recorded by MSP — Purchase order');
    expect(subtitle).toHaveTextContent('Jane Doe');
    expect(subtitle).toHaveTextContent('scanned copy');
    // Not the customer-acceptance wording.
    expect(subtitle).not.toHaveTextContent(/Accepted with quote/);
    // The certified copy is always a PDF, even for a scan; the original is its own button.
    expect(rowOffers(rows[0]!)).toEqual(expect.arrayContaining(['Download PDF', 'Original']));
  });

  it('keeps a PDF on-behalf row free of the scanned-copy suffix and names the quote', async () => {
    docsApi.listContractDocuments.mockResolvedValue(resp({
      data: [{ ...UNATTACHED_DOC, acceptanceOrigin: 'on_behalf', acceptanceMethod: 'verbal' }],
    }));
    render(<SignedAgreementsPage />);
    const rows = await documentRows();
    const subtitle = within(rows[0]!).getByTestId('signed-agreement-subtitle');
    expect(subtitle).toHaveTextContent('recorded by MSP — Verbally / by phone');
    expect(subtitle).toHaveTextContent('via quote Q-2026-0001');
    expect(subtitle).not.toHaveTextContent('scanned copy');
    expect(rowOffers(rows[0]!)).toContain('Download PDF');
  });

  it('names the contract and the template of a row, both as links', async () => {
    docsApi.listContractDocuments.mockResolvedValue(resp({ data: [{ ...UNATTACHED_DOC, contractId: 'ct-9', contractName: 'Acme managed services' }] }));
    render(<SignedAgreementsPage />);
    const rows = await documentRows();
    const contract = within(rows[0]!).getByTestId('signed-agreement-contract-link');
    expect(contract).toHaveAttribute('href', '/contracts/ct-9');
    expect(contract).toHaveTextContent('Acme managed services');
    // A long name is cut, so that the buttons of the row stay in view.
    expect(contract.parentElement).toHaveClass('max-w-48');
    expect(contract.firstElementChild).toHaveClass('truncate');
    const template = within(rows[0]!).getByRole('link', { name: /MSA/ });
    expect(template).toHaveAttribute('href', '/agreements/templates/t-1');
  });

  it('says that a row is linked, without a dead link, when the contract is not named to this reader', async () => {
    docsApi.listContractDocuments.mockResolvedValue(resp({ data: [{ ...UNATTACHED_DOC, contractId: 'ct-9', contractName: null }] }));
    render(<SignedAgreementsPage />);
    const rows = await documentRows();
    expect(within(rows[0]!).queryByTestId('signed-agreement-contract-link')).toBeNull();
    expect(within(rows[0]!).getByText('Linked to a contract')).toBeInTheDocument();
  });

  it('links the organization of a row', async () => {
    render(<SignedAgreementsPage />);
    const row = (await documentRows())[0]!;
    expect(await within(row).findByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-1');
  });

  it('keeps "Unlinked only" in the address while another view is open, also after a reload', async () => {
    const page = render(<SignedAgreementsPage />);
    fireEvent.click(await screen.findByTestId('signed-agreements-unlinked-filter'));
    fireEvent.click(screen.getByTestId('agreements-status-pending'));
    expect(new URLSearchParams(window.location.hash.slice(1)).get('status')).toBe('pending');
    expect(new URLSearchParams(window.location.hash.slice(1)).get('unlinked')).toBe('1');
    page.unmount();
    render(<SignedAgreementsPage />);
    fireEvent.click(await screen.findByTestId('agreements-status-signed'));
    expect(screen.getByTestId('signed-agreements-unlinked-filter')).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(docsApi.listContractDocuments).toHaveBeenLastCalledWith(expect.objectContaining({ linked: 'unlinked' })));
  });

  it('shows the unlinked-specific empty state only when the chip is on', async () => {
    docsApi.listContractDocuments.mockResolvedValue(resp({ data: [] }));
    render(<SignedAgreementsPage />);
    const empty = await screen.findByTestId('contract-documents-empty');
    expect(empty).toHaveTextContent(/No signed agreements yet/i);
    fireEvent.click(screen.getByTestId('signed-agreements-unlinked-filter'));
    await waitFor(() =>
      expect(screen.getByTestId('contract-documents-empty')).toHaveTextContent(/No unlinked signed agreements/i),
    );
  });

  describe('certified vs original downloads (#9075 W2c)', () => {
    it('downloads the certified PDF by default and the original (MIME-correct name) from the secondary button', async () => {
      docsApi.listContractDocuments.mockResolvedValue(resp({ data: [{ ...UNATTACHED_DOC, mime: 'image/png' }] }));
      render(<SignedAgreementsPage />);
      const rows = await documentRows();
      fireEvent.click(rowAction(rows[0]!, 'Download PDF'));
      await waitFor(() => expect(download).toHaveBeenLastCalledWith({
        path: '/contracts/contract-documents/doc-1/pdf?copy=certified',
        filename: 'signed-agreement-doc-1.pdf',
        errorMessage: expect.any(String),
        onResponse: expect.any(Function),
      }));
      fireEvent.click(rowAction(rows[0]!, 'Original'));
      await waitFor(() => expect(download).toHaveBeenLastCalledWith({
        path: '/contracts/contract-documents/doc-1/pdf?copy=original',
        filename: 'signed-agreement-doc-1-original.png',
        errorMessage: expect.any(String),
      }));
    });

    async function certifiedOnResponse() {
      docsApi.listContractDocuments.mockResolvedValue(resp({ data: [{ ...UNATTACHED_DOC, mime: 'image/png' }] }));
      render(<SignedAgreementsPage />);
      const rows = await documentRows();
      fireEvent.click(rowAction(rows[0]!, 'Download PDF'));
      await waitFor(() => expect(download).toHaveBeenCalled());
      return download.mock.lastCall![0].onResponse as (res: Response) => { filename?: string } | void;
    }

    it('saves under the -original name and warns when the API fell back to the original copy', async () => {
      const onResponse = await certifiedOnResponse();
      showToast.mockClear();
      const out = onResponse(new Response('x', { headers: { 'X-Agreement-Copy': 'original', 'Content-Type': 'image/png' } }));
      expect(out).toEqual({ filename: 'signed-agreement-doc-1-original.png' });
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'warning',
        message: expect.stringMatching(/certified copy couldn.t be produced/i),
      }));
    });

    it('keeps the .pdf name and shows no warning for a normal certified response', async () => {
      const onResponse = await certifiedOnResponse();
      showToast.mockClear();
      const out = onResponse(new Response('x', { headers: { 'Content-Type': 'application/pdf' } }));
      expect(out).toBeUndefined();
      expect(showToast).not.toHaveBeenCalled();
    });
  });

  describe('status chips (#9075 W2c)', () => {
    it('defaults to Signed (aria-pressed) and does not load requests', async () => {
      render(<SignedAgreementsPage />);
      await documentRows();
      expect(screen.getByTestId('agreements-status-signed')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('agreements-status-pending')).toHaveAttribute('aria-pressed', 'false');
      expect(requestsApi.listAgreementRequests).not.toHaveBeenCalled();
    });

    it('switches views, writes #status= and hides the unlinked chip off the signed view', async () => {
      render(<SignedAgreementsPage />);
      await documentRows();
      fireEvent.click(screen.getByTestId('agreements-status-pending'));
      expect(await rowsWith('agreement-request-row')).toHaveLength(1);
      expect(window.location.hash).toBe('#status=pending');
      expect(requestsApi.listAgreementRequests).toHaveBeenLastCalledWith({ status: 'pending', orgId: undefined, contractId: undefined });
      expect(screen.queryByTestId('signed-agreements-unlinked-filter')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('agreements-status-closed'));
      await waitFor(() => expect(window.location.hash).toBe('#status=closed'));
      await waitFor(() =>
        expect(requestsApi.listAgreementRequests).toHaveBeenLastCalledWith({ status: 'closed', orgId: undefined, contractId: undefined }));

      fireEvent.click(screen.getByTestId('agreements-status-signed'));
      await waitFor(() => expect(window.location.hash).toBe(''));
      await documentRows();
    });

    it('loads the request list from a #status=pending deep link', async () => {
      window.location.hash = 'status=pending';
      render(<SignedAgreementsPage />);
      expect(await rowsWith('agreement-request-row')).toHaveLength(1);
      expect(screen.getByTestId('agreements-status-pending')).toHaveAttribute('aria-pressed', 'true');
    });

    it('keeps #unlinked=1 deep links working on the signed view', async () => {
      window.location.hash = 'unlinked=1';
      render(<SignedAgreementsPage />);
      await waitFor(() =>
        expect(docsApi.listContractDocuments).toHaveBeenCalledWith(expect.objectContaining({ linked: 'unlinked' })));
      expect(screen.getByTestId('agreements-status-signed')).toHaveAttribute('aria-pressed', 'true');
    });

    it('in the organization record, the view and the unlinked filter survive a reload beside the open tab', async () => {
      window.history.replaceState(null, '', '/organizations/org-1#billing&invoices.status=sent');
      const first = render(<SignedAgreementsPage lockedOrgId="org-1" />);
      await documentRows();
      fireEvent.click(screen.getByTestId('signed-agreements-unlinked-filter'));
      await waitFor(() => expect(docsApi.listContractDocuments).toHaveBeenLastCalledWith({ orgId: 'org-1', linked: 'unlinked' }));
      fireEvent.click(screen.getByTestId('agreements-status-pending'));
      await rowsWith('agreement-request-row');
      expect(window.location.hash).toMatch(/^#billing&invoices\.status=sent&/);
      first.unmount();

      render(<SignedAgreementsPage lockedOrgId="org-1" />);
      expect(await rowsWith('agreement-request-row')).toHaveLength(1);
      expect(requestsApi.listAgreementRequests).toHaveBeenLastCalledWith({ status: 'pending', orgId: 'org-1', contractId: undefined });
      fireEvent.click(screen.getByTestId('agreements-status-signed'));
      expect(await screen.findByTestId('signed-agreements-unlinked-filter')).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(screen.getByTestId('signed-agreements-unlinked-filter'));
      expect(window.location.hash).toBe('#billing&invoices.status=sent');
    });

    it('in the organization record, the keys of another list in the address are not its own', async () => {
      window.location.hash = 'billing&status=closed&unlinked=1&agreements.status=wrong';
      render(<SignedAgreementsPage lockedOrgId="org-1" />);
      await documentRows();
      expect(screen.getByTestId('agreements-status-signed')).toHaveAttribute('aria-pressed', 'true');
      expect(docsApi.listContractDocuments).toHaveBeenLastCalledWith({ orgId: 'org-1', linked: 'all' });
    });

    it('in a contract, the view stays local and the address is not touched', async () => {
      window.location.hash = 'status=closed&agreements.status=closed';
      render(<SignedAgreementsPage lockedContractId="ct-1" />);
      await documentRows();
      expect(screen.getByTestId('agreements-status-signed')).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(screen.getByTestId('agreements-status-pending'));
      await rowsWith('agreement-request-row');
      expect(window.location.hash).toBe('#status=closed&agreements.status=closed');
    });

    it('pins requests to the contract in the contract embed', async () => {
      render(<SignedAgreementsPage lockedContractId="ct-1" />);
      await documentRows();
      fireEvent.click(screen.getByTestId('agreements-status-pending'));
      await rowsWith('agreement-request-row');
      expect(requestsApi.listAgreementRequests).toHaveBeenLastCalledWith({ status: 'pending', orgId: undefined, contractId: 'ct-1' });
    });
  });

  describe('Send for signature entry point (#9075 W2c)', () => {
    it('needs both agreements:send and agreements:write', async () => {
      perms.granted = new Set(['agreements:send']);
      const { unmount } = render(<SignedAgreementsPage />);
      await screen.findByTestId('agreements-record-open');
      expect(screen.queryByTestId('agreements-send-open')).not.toBeInTheDocument();
      unmount();
      perms.granted = new Set(['agreements:write']);
      render(<SignedAgreementsPage />);
      await screen.findByTestId('signed-agreements-tab');
      expect(screen.queryByTestId('agreements-send-open')).not.toBeInTheDocument();
    });

    it('opens the dialog; org and contract embeds pass their locks through', async () => {
      perms.granted = new Set(['agreements:send', 'agreements:write']);
      const { unmount } = render(<SignedAgreementsPage />);
      fireEvent.click(await screen.findByTestId('agreements-send-open'));
      expect(await screen.findByTestId('agreements-send-dialog')).toHaveAttribute('data-org', '');
      unmount();
      const second = render(<SignedAgreementsPage lockedOrgId="org-1" />);
      fireEvent.click(await screen.findByTestId('agreements-send-open'));
      expect(await screen.findByTestId('agreements-send-dialog')).toHaveAttribute('data-org', 'org-1');
      second.unmount();
      render(<SignedAgreementsPage lockedContractId="ct-1" />);
      fireEvent.click(await screen.findByTestId('agreements-send-open'));
      expect(await screen.findByTestId('agreements-send-dialog')).toHaveAttribute('data-contract', 'ct-1');
    });

    it('switches to the pending view and reloads after a send', async () => {
      perms.granted = new Set(['agreements:send', 'agreements:write']);
      render(<SignedAgreementsPage />);
      fireEvent.click(await screen.findByTestId('agreements-send-open'));
      fireEvent.click(await screen.findByTestId('stub-sent'));
      expect(await rowsWith('agreement-request-row')).toHaveLength(1);
      expect(window.location.hash).toBe('#status=pending');
      expect(screen.queryByTestId('agreements-send-dialog')).not.toBeInTheDocument();
    });
  });

  describe('Record signed agreement entry point (#8865 W1c)', () => {
    it('renders the button only when the user holds agreements:send', async () => {
      render(<SignedAgreementsPage />);
      await screen.findByTestId('signed-agreements-tab');
      expect(screen.queryByTestId('agreements-record-open')).not.toBeInTheDocument();
    });

    // #9075 W2a (OD7 B): record-signed moved from agreements:write to agreements:send.
    it('hides the button from a holder of agreements:write alone', async () => {
      perms.granted = new Set(['agreements:read', 'agreements:write']);
      render(<SignedAgreementsPage />);
      await screen.findByTestId('signed-agreements-tab');
      expect(screen.queryByTestId('agreements-record-open')).not.toBeInTheDocument();
    });

    it('opens the dialog and reloads the list after a recording', async () => {
      perms.granted = new Set(['agreements:send']);
      render(<SignedAgreementsPage />);
      fireEvent.click(await screen.findByTestId('agreements-record-open'));
      expect(await screen.findByTestId('agreements-record-dialog')).toHaveAttribute('data-org', '');
      const before = docsApi.listContractDocuments.mock.calls.length;
      fireEvent.click(screen.getByTestId('stub-recorded'));
      await waitFor(() => expect(docsApi.listContractDocuments.mock.calls.length).toBeGreaterThan(before));
      expect(screen.queryByTestId('agreements-record-dialog')).not.toBeInTheDocument();
    });

    it.each(['stub-recorded', 'stub-record-unknown'])('%s goes to the signed view without the unlinked filter, so that the new agreement is on screen (F2)', async (outcome) => {
      perms.granted = new Set(['agreements:send']);
      window.location.hash = '#unlinked=1';
      requestsApi.listAgreementRequests.mockResolvedValue(resp({ data: [] }));
      render(<SignedAgreementsPage />);
      await documentRows();
      fireEvent.click(screen.getByTestId('agreements-status-closed'));
      await screen.findByTestId('agreement-requests-empty');
      docsApi.listContractDocuments.mockClear();
      fireEvent.click(screen.getByTestId('agreements-record-open'));
      fireEvent.click(await screen.findByTestId(outcome));
      expect(screen.queryByTestId('agreements-record-dialog')).toBeNull();
      expect(await documentRows()).toHaveLength(1);
      expect(screen.getByTestId('agreements-status-signed')).toHaveAttribute('aria-pressed', 'true');
      expect(docsApi.listContractDocuments).toHaveBeenLastCalledWith(expect.objectContaining({ linked: 'all' }));
      expect(docsApi.listContractDocuments).toHaveBeenCalledTimes(1);
    });

    it('is available in the org embed with the org locked', async () => {
      perms.granted = new Set(['agreements:send']);
      render(<SignedAgreementsPage lockedOrgId="org-1" />);
      fireEvent.click(await screen.findByTestId('agreements-record-open'));
      expect(await screen.findByTestId('agreements-record-dialog')).toHaveAttribute('data-org', 'org-1');
    });

    it('is available in the contract embed with org-less contract lock', async () => {
      perms.granted = new Set(['agreements:send']);
      render(<SignedAgreementsPage lockedContractId="ct-1" />);
      fireEvent.click(await screen.findByTestId('agreements-record-open'));
      expect(await screen.findByTestId('agreements-record-dialog')).toHaveAttribute('data-contract', 'ct-1');
    });
  });

  describe('as a shared list', () => {
    const LINKED = { ...UNATTACHED_DOC, id: 'doc-2', templateName: 'Work order', signerName: 'Ann Early', signedAt: '2026-01-02T00:00:00Z', quoteNumber: null, quoteId: null, contractId: 'ct-9', contractName: 'Support' };
    const names = async () => (await documentRows()).map((row) => within(row).getAllByRole('link')[0]!.textContent);
    beforeEach(() => { docsApi.listContractDocuments.mockResolvedValue(resp({ data: [UNATTACHED_DOC, LINKED] })); });

    it('sorts all agreements by the day they were signed, and searches them by the names they link to', async () => {
      render(<SignedAgreementsPage />);
      expect(await names()).toEqual(['MSA — v2', 'Work order — v2']);
      fireEvent.click(screen.getByRole('button', { name: /^Sort by Signed/ }));
      expect(await names()).toEqual(['Work order — v2', 'MSA — v2']);
      expect(window.location.hash).toBe('#sort=signedAt.asc');
      fireEvent.change(screen.getByTestId('contract-documents-filter-search'), { target: { value: 'support' } });
      expect(await names()).toEqual(['Work order — v2']);
    });

    it('does not search the people who signed: what is searched for stands in the address', async () => {
      render(<SignedAgreementsPage />);
      await documentRows();
      fireEvent.change(screen.getByTestId('contract-documents-filter-search'), { target: { value: 'Jane' } });
      expect(await screen.findByTestId('contract-documents-state-no-match')).toBeInTheDocument();
    });

    it('puts neither who signed nor the contract into a title', async () => {
      render(<SignedAgreementsPage />);
      await documentRows();
      const titles = [...document.querySelectorAll('[title]')].map((el) => el.getAttribute('title')).join(' ');
      expect(titles).not.toMatch(/Jane|Ann|Support|Accepted/);
    });

    it.each([['agreements:write'], ['contracts:read']])('does not offer the link to a contract to who has only %s', async (grant) => {
      perms.granted = new Set(['agreements:read', grant]);
      render(<SignedAgreementsPage />);
      expect(rowOffers(await tableRow('MSA — v2'))).toEqual(['Download PDF', 'Original']);
    });

    it('keeps the rows, the order and the address while it reads again after a link', async () => {
      render(<SignedAgreementsPage />);
      await documentRows();
      fireEvent.click(screen.getByRole('button', { name: /^Sort by Signed/ }));
      let answer: (r: Response) => void = () => {};
      docsApi.listContractDocuments.mockImplementation(() => new Promise<Response>((r) => { answer = r; }));
      fireEvent.click(rowAction(await tableRow('MSA — v2'), 'Link to contract'));
      expect(await screen.findByTestId('contract-document-link-name')).toHaveTextContent('MSA — v2 · Acme');
      fireEvent.change(await screen.findByTestId('contract-document-link-select'), { target: { value: 'ct-1' } });
      fireEvent.click(screen.getByTestId('contract-document-link-confirm'));
      await waitFor(() => expect(screen.queryByTestId('contract-document-link-dialog')).toBeNull());
      expect(await names()).toEqual(['Work order — v2', 'MSA — v2']);
      answer(resp({ data: [{ ...UNATTACHED_DOC, contractId: 'ct-1', contractName: 'Acme MSA' }, LINKED] }));
      await tableRow('Acme MSA');
      expect(rowOffers(await tableRow('MSA — v2'))).toEqual(['Download PDF', 'Original']);
      expect(await names()).toEqual(['Work order — v2', 'MSA — v2']);
      expect(window.location.hash).toBe('#sort=signedAt.asc');
    });

    it('a second press on a copy that is still being prepared asks for nothing', async () => {
      let done: () => void = () => {};
      download.mockImplementation(() => new Promise<void>((r) => { done = r; }));
      render(<SignedAgreementsPage />);
      await press('Download PDF');
      await press('Download PDF');
      expect(download).toHaveBeenCalledTimes(1);
      done();
      download.mockResolvedValue(undefined);
      await waitFor(() => expect(rowAction(document.querySelector('tbody tr') as HTMLElement, 'Download PDF')).not.toHaveAttribute('aria-disabled', 'true'));
    });

    it('a view that is left takes its page, order and search with it, and Back brings them again', async () => {
      window.history.replaceState(null, '', '/agreements/signed#unlinked=1&sort=signer.desc&q=msa');
      render(<SignedAgreementsPage />);
      await documentRows();
      fireEvent.click(screen.getByTestId('agreements-status-pending'));
      await waitFor(() => expect(window.location.hash).toBe('#status=pending&unlinked=1'));
      window.history.back();
      await waitFor(() => expect(window.location.hash).toBe('#unlinked=1&sort=signer.desc&q=msa'));
      await documentRows();
      expect(screen.getByTestId('contract-documents-filter-search')).toHaveValue('msa');
    });

    it('in the organization record, its order stands under the prefix of this list', async () => {
      window.history.replaceState(null, '', '/organizations/org-1#billing&sort=number.asc');
      render(<SignedAgreementsPage lockedOrgId="org-1" />);
      await documentRows();
      fireEvent.click(screen.getByRole('button', { name: /^Sort by Signer/ }));
      expect(window.location.hash).toBe('#billing&sort=number.asc&agreements.sort=signer.asc');
    });
  });
});
