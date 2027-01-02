// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@/lib/i18n';
const api = vi.hoisted(() => ({ getTrustPage: vi.fn(), getTrustControls: vi.fn(), publishTrustPage: vi.fn(), unpublishTrustPage: vi.fn(), updateTrustPage: vi.fn(), updateTrustDocuments: vi.fn(), setPartnerHome: vi.fn(), createPreviewToken: vi.fn(), trustPublicUrl: (p: string) => `https://breeze.test${p}` }));
vi.mock('@/lib/api/trustPage', () => api);
const perms = vi.hoisted(() => ({ canWrite: true }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => perms.canWrite }) }));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p1' } }) }));
vi.mock('@/lib/api/orgDocuments', () => ({ listOrgDocuments: vi.fn(async () => []) }));
import { HttpError } from '@/lib/httpError';
import TrustCenterTab from './TrustCenterTab';

const state = (over: Record<string, unknown> = {}) => ({
  page: { id: 'pg', orgId: 'o1', isPartnerHome: false, publishedAt: null, publicationRevision: 3, searchIndexable: false, showPercentages: false, showDeviceCount: false, showManagedBy: true, securityContactEmail: null, websiteUrl: null, introHtml: null, hiddenControlIds: [], publicationAuthorizedBy: null, publicationAuthorizedAt: null, lastEvaluatedAt: null, ...over },
  publicPath: '/portal/trust/nw/acme', badgePath: '/api/v1/trust/public/nw/acme/badge.svg',
  slugs: { partnerSlug: 'nw', orgSlug: 'acme', valid: true, problems: [] }, canPublish: { allowed: true, reason: null }, documents: [],
  effective: {
    values: { introHtml: null, searchIndexable: false, showPercentages: false, showDeviceCount: false, showManagedBy: true, showHistory: false, hiddenControlIds: [], frameworkView: ['nist_csf_2'] },
    sources: { introHtml: 'default', searchIndexable: 'page', showPercentages: 'page', showDeviceCount: 'page', showManagedBy: 'page', showHistory: 'default', hiddenControlIds: 'page', frameworkView: 'default' },
  },
  template: null,
  frameworkOptions: [],
});
const controls = { assessments: [], catalog: [], evaluatedAt: new Date().toISOString(), deviceCount: 0 };
const orgFetch = vi.fn() as never;

describe('TrustCenterTab', () => {
  beforeEach(() => { vi.clearAllMocks(); perms.canWrite = true; api.getTrustControls.mockResolvedValue(controls); });
  it('W2: renders every section in the plan order, the six new ones as titled seams', async () => {
    api.getTrustPage.mockResolvedValue(state());
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    await screen.findByTestId('trust-center-tab');
    const order = [
      'trust-controls-section', 'trust-declarations-section', 'trust-frameworks-section', 'trust-content-section',
      'trust-faq-section', 'trust-subprocessors-section', 'trust-documents-section', 'trust-access-section', 'trust-history-section',
    ];
    const nodes = order.map((id) => screen.getByTestId(id));
    for (let i = 1; i < nodes.length; i++) {
      // DOCUMENT_POSITION_FOLLOWING (4): each section comes after the previous one.
      expect(nodes[i - 1]!.compareDocumentPosition(nodes[i]!) & Node.DOCUMENT_POSITION_FOLLOWING, `${order[i - 1]} before ${order[i]}`).toBeTruthy();
    }
    expect(screen.getByTestId('trust-declarations-section')).toHaveTextContent('Declared controls');
    expect(screen.getByTestId('trust-history-section')).toHaveTextContent('Controls met over time');
  });
  it('shows Unpublished state and the public URL; first publish of a customer page demands the attestation', async () => {
    api.getTrustPage.mockResolvedValue(state());
    api.publishTrustPage.mockResolvedValue(new Response(JSON.stringify({ data: { page: { ...state().page, publishedAt: new Date().toISOString(), publicationRevision: 4 }, snapshotId: 's' } }), { status: 200 }));
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    expect(await screen.findByText(/Unpublished/)).toBeInTheDocument();
    expect(screen.getByText('https://breeze.test/portal/trust/nw/acme')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('trust-publish'));
    const confirm = screen.getByTestId('trust-publish-confirm');
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByTestId('trust-publish-authorized-checkbox'));
    fireEvent.change(screen.getByTestId('trust-publish-authorized-by'), { target: { value: 'Jane Doe, COO' } });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    await waitFor(() => expect(api.publishTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { expectedRevision: 3, expectedTemplateRevision: null, authorization: { authorizedBy: 'Jane Doe, COO' } }));
    expect(await screen.findByText(/Published/)).toBeInTheDocument();
  });
  it('disables Publish with an explanation when a slug is invalid or the partner is on probation', async () => {
    api.getTrustPage.mockResolvedValue({ ...state(), slugs: { partnerSlug: 'nw', orgSlug: 'Acme Dental', valid: false, problems: ['org_slug'] } });
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    expect(await screen.findByTestId('trust-publish')).toBeDisabled();
    expect(screen.getByText(/organization slug/i)).toBeInTheDocument();
  });
  it('disables Publish and shows the API reason when the trust gate denies', async () => {
    api.getTrustPage.mockResolvedValue({ ...state(), canPublish: { allowed: false, reason: 'probation_default_deny' } });
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    expect(await screen.findByTestId('trust-publish')).toBeDisabled();
    expect(screen.getByText(/still in its trial period/)).toBeInTheDocument();
  });
  it('disables every mutation button without organizations:write', async () => {
    perms.canWrite = false;
    api.getTrustPage.mockResolvedValue(state({ publishedAt: '2026-10-01T00:00:00Z' }));
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    expect(await screen.findByTestId('trust-publish')).toBeDisabled();
    expect(screen.getByTestId('trust-unpublish')).toBeDisabled();
    expect(screen.getByTestId('trust-preview')).toBeDisabled();
    expect(screen.getByTestId('trust-partner-home-switch')).toBeDisabled();
  });
  it('partner-home page skips the attestation; unpublish asks for confirmation', async () => {
    api.getTrustPage.mockResolvedValue(state({ isPartnerHome: true, publishedAt: '2026-10-01T00:00:00Z' }));
    api.unpublishTrustPage.mockResolvedValue(new Response(JSON.stringify({ data: { page: state().page } }), { status: 200 }));
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    fireEvent.click(await screen.findByTestId('trust-unpublish'));
    fireEvent.click(screen.getByTestId('trust-unpublish-confirm'));
    await waitFor(() => expect(api.unpublishTrustPage).toHaveBeenCalledWith(orgFetch, 'o1'));
  });
  it('hides the partner-home switch when the API answers PARTNER_WIDE_REQUIRED', async () => {
    api.getTrustPage.mockResolvedValue(state());
    api.setPartnerHome.mockResolvedValue(new Response(JSON.stringify({ error: 'no', code: 'PARTNER_WIDE_REQUIRED' }), { status: 403 }));
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    fireEvent.click(await screen.findByTestId('trust-partner-home-switch'));
    await waitFor(() => expect(api.setPartnerHome).toHaveBeenCalledWith(orgFetch, 'o1', true));
    await waitFor(() => expect(screen.queryByTestId('trust-partner-home-switch')).toBeNull());
  });
  it('after a stale-revision 409 the retry sends the refreshed revision', async () => {
    api.getTrustPage.mockResolvedValueOnce(state({ isPartnerHome: true })).mockResolvedValue(state({ isPartnerHome: true, publicationRevision: 4 }));
    api.publishTrustPage
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'stale', code: 'REVISION_MISMATCH' }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { page: state({ publishedAt: new Date().toISOString() }).page, snapshotId: 's' } }), { status: 200 }));
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    fireEvent.click(await screen.findByTestId('trust-publish'));
    fireEvent.click(screen.getByTestId('trust-publish-confirm'));
    await waitFor(() => expect(api.publishTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { expectedRevision: 3, expectedTemplateRevision: null }));
    await waitFor(() => expect(screen.queryByTestId('trust-publish-confirm')).toBeNull());
    fireEvent.click(screen.getByTestId('trust-publish'));
    fireEvent.click(screen.getByTestId('trust-publish-confirm'));
    await waitFor(() => expect(api.publishTrustPage).toHaveBeenLastCalledWith(orgFetch, 'o1', { expectedRevision: 4, expectedTemplateRevision: null }));
  });
  /** An edit to the documents list: an untouched one has nothing to save. */
  const touch = async () => {
    fireEvent.change(await screen.findByTestId('trust-doc-visibility-d-pol'), { target: { value: 'gated' } });
    fireEvent.click(screen.getByTestId('trust-doc-reconfirm-d-pol'));
    fireEvent.click(screen.getByTestId('trust-doc-disclosure-checkbox'));
    fireEvent.click(screen.getByTestId('trust-doc-disclosure-confirm'));
  };
  it('passes the page publication revision to the documents section (#9087)', async () => {
    api.getTrustPage.mockResolvedValue({
      ...state({ publicationRevision: 7 }),
      documents: [{ documentId: 'd-pol', visibility: 'public', disclosureConfirmedAt: '2026-10-01T00:00:00Z', sortOrder: 0, title: 'Security policy', category: 'policy', contentType: 'application/pdf', byteSize: 1, supersededByDocumentId: null, deleted: false }],
    });
    api.updateTrustDocuments.mockResolvedValue(new Response(JSON.stringify({ data: { documents: [], publicationRevision: 8 } }), { status: 200 }));
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    await touch();
    fireEvent.click(screen.getByTestId('trust-docs-save'));
    await waitFor(() => expect(api.updateTrustDocuments).toHaveBeenCalledWith(orgFetch, 'o1', [
      { documentId: 'd-pol', visibility: 'gated', disclosureConfirmed: true },
    ], 7));
  });
  it('a documents 409 reads the page again and sends the list with the refreshed revision (#9087)', async () => {
    const docs = [{ documentId: 'd-pol', visibility: 'public', disclosureConfirmedAt: '2026-10-01T00:00:00Z', sortOrder: 0, title: 'Security policy', category: 'policy', contentType: 'application/pdf', byteSize: 1, supersededByDocumentId: null, deleted: false }];
    api.getTrustPage
      .mockResolvedValueOnce({ ...state({ publicationRevision: 7 }), documents: docs })
      .mockResolvedValue({ ...state({ publicationRevision: 8 }), documents: docs });
    api.updateTrustDocuments
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'stale', code: 'REVISION_MISMATCH' }), { status: 409 }))
      .mockResolvedValue(new Response(JSON.stringify({ data: { documents: [], publicationRevision: 9 } }), { status: 200 }));
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    await touch();
    fireEvent.click(screen.getByTestId('trust-docs-save'));
    await waitFor(() => expect(api.updateTrustDocuments).toHaveBeenLastCalledWith(orgFetch, 'o1', expect.any(Array), 8));
  });
  it('publish sends the template revision the editor loaded (#9087)', async () => {
    api.getTrustPage.mockResolvedValue({ ...state({ isPartnerHome: true }), template: { revision: 6 } });
    api.publishTrustPage.mockResolvedValue(new Response(JSON.stringify({ data: { page: state({ publishedAt: new Date().toISOString() }).page, snapshotId: 's' } }), { status: 200 }));
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    fireEvent.click(await screen.findByTestId('trust-publish'));
    fireEvent.click(screen.getByTestId('trust-publish-confirm'));
    await waitFor(() => expect(api.publishTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { expectedRevision: 3, expectedTemplateRevision: 6 }));
  });
  it('a read-only user clicking the buttons triggers no request', async () => {
    perms.canWrite = false;
    api.getTrustPage.mockResolvedValue(state({ publishedAt: '2026-10-01T00:00:00Z' }));
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    for (const id of ['trust-publish', 'trust-unpublish', 'trust-preview', 'trust-partner-home-switch']) fireEvent.click(await screen.findByTestId(id));
    expect(screen.queryByTestId('trust-publish-dialog')).toBeNull();
    expect(screen.queryByTestId('trust-unpublish-confirm')).toBeNull();
    for (const k of ['publishTrustPage', 'unpublishTrustPage', 'createPreviewToken', 'setPartnerHome']) expect(api[k as 'publishTrustPage']).not.toHaveBeenCalled();
  });
});

describe('TrustCenterTab: text typed in a section', () => {
  const ok = (page: unknown) => new Response(JSON.stringify({ data: { page } }), { status: 200 });
  const type = (value: string) => fireEvent.change(screen.getByTestId('trust-content-contact'), { target: { value } });
  beforeEach(() => { vi.clearAllMocks(); perms.canWrite = true; api.getTrustControls.mockResolvedValue(controls); });

  it('stays when the page cannot be read again after another section saved; the person is told and can try again', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    api.getTrustPage.mockResolvedValueOnce(state()).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(state({ showPercentages: true, publicationRevision: 4 }));
    api.updateTrustPage.mockResolvedValue(ok({ ...state().page, showPercentages: true, publicationRevision: 4 }));
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    await screen.findByTestId('trust-content-contact');
    type('mine@example.com');
    fireEvent.click(screen.getByTestId('trust-toggle-showPercentages'));
    expect(await screen.findByTestId('trust-reread-error')).toBeInTheDocument();
    expect(screen.getByTestId('trust-content-contact')).toHaveValue('mine@example.com');
    fireEvent.click(screen.getByTestId('trust-reread-retry'));
    await waitFor(() => expect(screen.queryByTestId('trust-reread-error')).toBeNull());
    expect(screen.getByTestId('trust-content-contact')).toHaveValue('mine@example.com');
    err.mockRestore();
  });

  it('is saved with the new revision after a publish, and the page is read again before the sections get it', async () => {
    api.getTrustPage.mockResolvedValueOnce(state({ isPartnerHome: true }))
      .mockResolvedValue(state({ isPartnerHome: true, publishedAt: '2026-10-01T00:00:00Z', websiteUrl: 'https://theirs.example.com', publicationRevision: 5 }));
    api.publishTrustPage.mockResolvedValue(new Response(JSON.stringify({ data: { page: state({ isPartnerHome: true, publishedAt: '2026-10-01T00:00:00Z', publicationRevision: 5 }).page, snapshotId: 's' } }), { status: 200 }));
    api.updateTrustPage.mockResolvedValue(ok({ ...state({ isPartnerHome: true, securityContactEmail: 'mine@example.com' }).page, publicationRevision: 6 }));
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    await screen.findByTestId('trust-content-contact');
    type('mine@example.com');
    fireEvent.click(screen.getByTestId('trust-publish'));
    fireEvent.click(screen.getByTestId('trust-publish-confirm'));
    await waitFor(() => expect(screen.getByTestId('trust-content-website')).toHaveValue('https://theirs.example.com'));
    fireEvent.click(screen.getByTestId('trust-content-save'));
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { securityContactEmail: 'mine@example.com', expectedRevision: 5 }));
  });
});

describe('TrustCenterTab: the focus after "Try again"', () => {
  let err: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.clearAllMocks(); perms.canWrite = true; api.getTrustControls.mockResolvedValue(controls);
    err = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => err.mockRestore());
  const press = async (id: string) => {
    const button = await screen.findByTestId(id);
    button.focus();
    fireEvent.click(button);
  };

  it('goes to the first heading when the page loads', async () => {
    api.getTrustPage.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(state());
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    await press('trust-retry');
    await screen.findByTestId('trust-center-tab');
    await waitFor(() => expect(document.activeElement).toBe(screen.getAllByRole('heading')[0]));
  });

  it('comes back to "Try again" when it fails again; meanwhile the page says that it loads', async () => {
    let fail: (e: Error) => void = () => {};
    api.getTrustPage.mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    await press('trust-retry');
    expect(await screen.findByTestId('trust-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('trust-retry')).toBeNull();
    await act(async () => { fail(new Error('offline')); });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('trust-retry')));
    expect(api.getTrustPage).toHaveBeenCalledTimes(2);
  });

  it('is not lost either above sections that stay, and a second press asks nothing twice', async () => {
    let answer: (v: unknown) => void = () => {};
    api.getTrustPage.mockResolvedValueOnce(state()).mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    api.updateTrustPage.mockResolvedValue(new Response(JSON.stringify({ data: { page: { ...state().page, showPercentages: true, publicationRevision: 4 } } }), { status: 200 }));
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    fireEvent.click(await screen.findByTestId('trust-toggle-showPercentages'));
    await press('trust-reread-retry');
    fireEvent.click(screen.getByTestId('trust-reread-retry'));
    expect(api.getTrustPage).toHaveBeenCalledTimes(3);
    await act(async () => { answer(state({ showPercentages: true, publicationRevision: 4 })); });
    await waitFor(() => expect(screen.queryByTestId('trust-reread-error')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getAllByRole('heading')[0]));
  });
});

describe('TrustCenterTab: the control results alone cannot be read', () => {
  beforeEach(() => {
    vi.clearAllMocks(); perms.canWrite = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    api.getTrustPage.mockResolvedValue(state());
  });

  it('Retry reads only them, and gives one message when it fails again', async () => {
    api.getTrustControls.mockRejectedValueOnce(new Error('500')).mockRejectedValueOnce(new Error('500')).mockResolvedValue(controls);
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    const retry = await screen.findByTestId('trust-controls-retry');
    // A page that could not be read now would be a second message.
    api.getTrustPage.mockRejectedValue(new Error('500'));
    fireEvent.click(retry);
    await waitFor(() => expect(api.getTrustControls).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('trust-controls-retry')).not.toHaveAttribute('aria-disabled'));
    expect(screen.queryByTestId('trust-reread-error')).toBeNull();
    fireEvent.click(screen.getByTestId('trust-controls-retry'));
    await waitFor(() => expect(screen.queryByTestId('trust-controls-unavailable')).toBeNull());
    expect(api.getTrustPage).toHaveBeenCalledTimes(1);
  });

  it('a late answer for the organization before does not land on this one', async () => {
    let late: (value: unknown) => void = () => {};
    api.getTrustControls.mockRejectedValueOnce(new Error('500'))
      .mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }))
      .mockRejectedValue(new Error('500'));
    const view = render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    fireEvent.click(await screen.findByTestId('trust-controls-retry'));
    view.rerender(<TrustCenterTab orgId="o2" orgFetch={orgFetch} />);
    await waitFor(() => expect(api.getTrustPage).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('trust-controls-unavailable')).toBeInTheDocument();
    await act(async () => { late(controls); });
    expect(screen.getByTestId('trust-controls-unavailable')).toBeInTheDocument();
  });

  it('says nothing when the session ended', async () => {
    api.getTrustControls.mockRejectedValue(new HttpError(401));
    render(<TrustCenterTab orgId="o1" orgFetch={orgFetch} />);
    expect(await screen.findByTestId('trust-controls-section')).toBeInTheDocument();
    expect(screen.queryByTestId('trust-controls-unavailable')).toBeNull();
  });
});
