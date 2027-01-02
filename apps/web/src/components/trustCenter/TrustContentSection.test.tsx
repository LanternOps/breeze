// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { applyLocale } from '@/lib/i18n';
const api = vi.hoisted(() => ({ updateTrustPage: vi.fn(), getTrustPage: vi.fn() }));
const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('@/components/shared/Toast', () => toast);
vi.mock('@/lib/api/trustPage', () => api);
vi.mock('@/components/common/RichTextEditor', () => ({
  default: ({ value, onChange, testId }: { value: string; onChange: (h: string) => void; testId: string }) => (
    <textarea data-testid={testId} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));
import TrustContentSection from './TrustContentSection';

const page = { id: 'pg', orgId: 'o1', isPartnerHome: false, publishedAt: null, publicationRevision: 3, searchIndexable: false, showPercentages: false, showDeviceCount: false, showManagedBy: true, securityContactEmail: null, websiteUrl: null, introHtml: '<p>Hi</p>', hiddenControlIds: [], publicationAuthorizedBy: null, publicationAuthorizedAt: null, lastEvaluatedAt: null };
/** Mirror of the API's GET effective block: page value when set, else the built-in default. */
const effectiveOf = (pg: Record<string, unknown>) => {
  const d: Record<string, unknown> = { introHtml: null, searchIndexable: false, showPercentages: false, showDeviceCount: false, showManagedBy: true, showHistory: false, hiddenControlIds: [], frameworkView: ['nist_csf_2'] };
  const values: Record<string, unknown> = {}; const sources: Record<string, string> = {};
  for (const k of Object.keys(d)) { const v = pg[k]; values[k] = v ?? d[k]; sources[k] = v == null ? 'default' : 'page'; }
  if (values.introHtml === '') values.introHtml = null;
  return { values, sources };
};
const orgFetch = vi.fn() as never;
const mount = (canWrite = true, pg: Record<string, unknown> = page, effective = effectiveOf(pg)) => {
  const onReload = vi.fn(async () => {});
  render(<TrustContentSection orgId="o1" orgFetch={orgFetch} state={{ page: pg, effective } as never} canWrite={canWrite} onReload={onReload} />);
  return onReload;
};

describe('TrustContentSection', () => {
  beforeEach(() => { vi.clearAllMocks(); api.updateTrustPage.mockResolvedValue(new Response(JSON.stringify({ data: {} }), { status: 200 })); });
  it('saves what was changed: contact and website', async () => {
    const onReload = mount();
    fireEvent.change(screen.getByTestId('trust-content-contact'), { target: { value: 'sec@acme.test' } });
    fireEvent.change(screen.getByTestId('trust-content-website'), { target: { value: 'https://acme.test' } });
    fireEvent.click(screen.getByTestId('trust-content-save'));
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { securityContactEmail: 'sec@acme.test', websiteUrl: 'https://acme.test', expectedRevision: 3 }));
    await waitFor(() => expect(onReload).toHaveBeenCalled());
  });
  it("an emptied intro saves as the page's explicit '' (no intro), never null (inherit)", async () => {
    mount();
    fireEvent.change(screen.getByTestId('trust-content-intro'), { target: { value: '<p></p>' } });
    fireEvent.click(screen.getByTestId('trust-content-save'));
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', expect.objectContaining({ introHtml: '' })));
  });
  describe('W02g intro inheritance', () => {
    const inherited = (introHtml: string | null, source: string) => ({
      values: { ...effectiveOf(page).values, introHtml }, sources: { ...effectiveOf(page).sources, introHtml: source },
    });
    it('a page with no intro of its own (null) shows the inherited intro read-only, with its source', () => {
      mount(true, { ...page, introHtml: null }, inherited('<p>From template</p>', 'template'));
      expect(screen.getByTestId('trust-content-intro-mode-template')).toBeChecked();
      expect(screen.getByTestId('trust-content-intro-inherited')).toHaveValue('<p>From template</p>');
      expect(screen.getByTestId('trust-content-intro-inherited-wrap')).toHaveAttribute('inert');
      expect(screen.queryByTestId('trust-content-intro')).toBeNull();
      expect(screen.getByTestId('trust-inheritance-introHtml')).toHaveTextContent('Partner template');
    });
    it('inheriting with nothing to inherit says so', () => {
      mount(true, { ...page, introHtml: null }, inherited(null, 'default'));
      expect(screen.getByTestId('trust-content-intro-inherited-empty')).toBeInTheDocument();
      expect(screen.getByTestId('trust-inheritance-introHtml')).toHaveTextContent('Breeze default');
    });
    it('"Use the partner template intro" saves introHtml: null (inherit)', async () => {
      mount();
      fireEvent.click(screen.getByTestId('trust-content-intro-mode-template'));
      fireEvent.click(screen.getByTestId('trust-content-save'));
      await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', expect.objectContaining({ introHtml: null })));
    });
    it('switching a page with its own intro to the template says the inherited one appears after saving', () => {
      mount();
      fireEvent.click(screen.getByTestId('trust-content-intro-mode-template'));
      expect(screen.getByTestId('trust-content-intro-inherited-after-save')).toBeInTheDocument();
      expect(screen.queryByTestId('trust-content-intro-inherited-empty')).toBeNull();
    });
    it('"No intro" saves the explicit empty intro \'\'', async () => {
      mount(true, { ...page, introHtml: null }, inherited('<p>From template</p>', 'template'));
      fireEvent.click(screen.getByTestId('trust-content-intro-mode-none'));
      expect(screen.queryByTestId('trust-content-intro-inherited')).toBeNull();
      fireEvent.click(screen.getByTestId('trust-content-save'));
      await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', expect.objectContaining({ introHtml: '' })));
    });
    it('a page whose own intro is \'\' opens in "No intro"', () => {
      mount(true, { ...page, introHtml: '' }, inherited(null, 'page'));
      expect(screen.getByTestId('trust-content-intro-mode-none')).toBeChecked();
    });
    it('"Custom" starts from the inherited intro and saves it as the page\'s own', async () => {
      mount(true, { ...page, introHtml: null }, inherited('<p>From template</p>', 'template'));
      fireEvent.click(screen.getByTestId('trust-content-intro-mode-custom'));
      expect(screen.getByTestId('trust-content-intro')).toHaveValue('<p>From template</p>');
      fireEvent.change(screen.getByTestId('trust-content-intro'), { target: { value: '<p>Ours</p>' } });
      fireEvent.click(screen.getByTestId('trust-content-save'));
      await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', expect.objectContaining({ introHtml: '<p>Ours</p>' })));
    });
  });
  it('rejects a non-https website inline and blocks Save', () => {
    mount();
    fireEvent.change(screen.getByTestId('trust-content-website'), { target: { value: 'http://acme.test' } });
    expect(screen.getByTestId('trust-content-website-error')).toBeInTheDocument();
    expect(screen.getByTestId('trust-content-save')).toBeDisabled();
  });
  it('shows the intro counter and disables inputs without write', () => {
    mount(false);
    expect(screen.getByTestId('trust-content-counter')).toHaveTextContent('9 of 5,000 characters, formatting included');
    expect(screen.getByTestId('trust-content-contact')).toBeDisabled();
    expect(screen.getByTestId('trust-content-save')).toBeDisabled();
    expect(screen.getByTestId('trust-content-intro-wrap')).toHaveAttribute('inert');
  });
  it('writes the numbers of the intro counter as the language does', async () => {
    await act(async () => { await applyLocale('de-DE'); });
    try {
      mount();
      fireEvent.change(screen.getByTestId('trust-content-intro'), { target: { value: `<p>${'x'.repeat(1227)}</p>` } });
      expect(screen.getByTestId('trust-content-counter')).toHaveTextContent('1.234 von 5.000 Zeichen, Formatierung eingerechnet');
    } finally {
      await act(async () => { await applyLocale('en'); });
    }
  });
  it('counts an emptied intro as what is sent: nothing', () => {
    mount();
    fireEvent.change(screen.getByTestId('trust-content-intro'), { target: { value: '<p></p>' } });
    expect(screen.getByTestId('trust-content-counter')).toHaveTextContent(/^0 of 5,000/);
  });
  it('editable render is not inert', () => {
    mount();
    expect(screen.getByTestId('trust-content-intro-wrap')).not.toHaveAttribute('inert');
  });
  it('blocks Save and shows the too-long message past 5,000 characters', () => {
    mount();
    fireEvent.change(screen.getByTestId('trust-content-intro'), { target: { value: 'x'.repeat(5001) } });
    expect(screen.getByTestId('trust-content-intro-error')).toHaveTextContent('too long');
    expect(screen.getByTestId('trust-content-save')).toBeDisabled();
  });
});

describe('TrustContentSection: a change made elsewhere is not written over', () => {
  const saved = (pg: Record<string, unknown>) => new Response(JSON.stringify({ data: { page: pg } }), { status: 200 });
  const stale = () => new Response(JSON.stringify({ error: 'stale', code: 'REVISION_MISMATCH' }), { status: 409 });
  const stateOf = (pg: Record<string, unknown>) => ({ page: pg, effective: effectiveOf(pg) });
  const el = (pg: Record<string, unknown>, onReload: () => Promise<void> = async () => {}) => (
    <TrustContentSection orgId="o1" orgFetch={orgFetch} state={stateOf(pg) as never} canWrite onReload={onReload} />
  );
  const own = { ...page, securityContactEmail: 'old@example.com', websiteUrl: 'https://old.example.com' };
  const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
  const clickSave = () => fireEvent.click(screen.getByTestId('trust-content-save'));
  beforeEach(() => { vi.clearAllMocks(); });

  it('sends only the changed field and the revision its values come from', async () => {
    api.updateTrustPage.mockResolvedValue(saved({ ...own, introHtml: '<p>New</p>', publicationRevision: 4 }));
    render(el(own));
    expect(screen.getByTestId('trust-content-save')).toBeDisabled();
    type('trust-content-intro', '<p>New</p>');
    clickSave();
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { introHtml: '<p>New</p>', expectedRevision: 3 }));
    expect(api.updateTrustPage).toHaveBeenCalledTimes(1);
  });

  it('a field only the other side changed is taken over, and the own one is saved without a question', async () => {
    const theirs = { ...own, securityContactEmail: 'new@example.com', publicationRevision: 4 };
    api.updateTrustPage.mockResolvedValueOnce(stale()).mockResolvedValueOnce(saved({ ...theirs, introHtml: '<p>New</p>', publicationRevision: 5 }));
    api.getTrustPage.mockResolvedValue(stateOf(theirs));
    render(el(own));
    type('trust-content-intro', '<p>New</p>');
    clickSave();
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenLastCalledWith(orgFetch, 'o1', { introHtml: '<p>New</p>', expectedRevision: 4 }));
    await waitFor(() => expect(screen.getByTestId('trust-content-contact')).toHaveValue('new@example.com'));
    expect(screen.getByTestId('trust-content-taken-over')).toHaveTextContent('Security contact email');
    expect(screen.queryByTestId('trust-content-conflict-email')).toBeNull();
  });

  it('a field both changed shows both values; nothing is sent until the person chooses, and "keep mine" saves it', async () => {
    const theirs = { ...own, securityContactEmail: 'theirs@example.com', publicationRevision: 4 };
    api.updateTrustPage.mockResolvedValueOnce(stale()).mockResolvedValueOnce(saved({ ...theirs, securityContactEmail: 'mine@example.com', publicationRevision: 5 }));
    api.getTrustPage.mockResolvedValue(stateOf(theirs));
    render(el(own));
    type('trust-content-contact', 'mine@example.com');
    clickSave();
    const box = await screen.findByTestId('trust-content-conflict-email');
    expect(box).toHaveTextContent('theirs@example.com');
    expect(box).toHaveTextContent('mine@example.com');
    expect(screen.getByTestId('trust-content-contact')).toHaveValue('mine@example.com');
    await waitFor(() => expect(box).toHaveFocus());
    expect(screen.getByTestId('trust-content-save')).toBeDisabled();
    expect(api.updateTrustPage).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('trust-content-conflict-email-keep'));
    expect(screen.getByTestId('trust-content-contact')).toHaveFocus();
    clickSave();
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenLastCalledWith(orgFetch, 'o1', { securityContactEmail: 'mine@example.com', expectedRevision: 4 }));
  });

  it('"use the saved value" takes the other value and leaves nothing to save', async () => {
    const theirs = { ...own, websiteUrl: 'https://theirs.example.com', publicationRevision: 4 };
    api.updateTrustPage.mockResolvedValueOnce(stale());
    api.getTrustPage.mockResolvedValue(stateOf(theirs));
    render(el(own));
    type('trust-content-website', 'https://mine.example.com');
    clickSave();
    fireEvent.click(await screen.findByTestId('trust-content-conflict-website-use'));
    expect(screen.getByTestId('trust-content-website')).toHaveValue('https://theirs.example.com');
    expect(screen.queryByTestId('trust-content-conflict-website')).toBeNull();
    expect(screen.getByTestId('trust-content-save')).toBeDisabled();
  });

  it('shows a saved intro as text in the choice, never as markup', async () => {
    const theirs = { ...own, introHtml: '<p>Their <strong>words</strong></p>', publicationRevision: 4 };
    api.updateTrustPage.mockResolvedValueOnce(stale());
    api.getTrustPage.mockResolvedValue(stateOf(theirs));
    render(el(own));
    type('trust-content-intro', '<p>Mine</p>');
    clickSave();
    const box = await screen.findByTestId('trust-content-conflict-intro');
    expect(box).toHaveTextContent('Their words');
    expect(box.querySelector('strong')).toBeNull();
  });

  it("another section's own save moves the revision on and keeps the typed text", async () => {
    api.updateTrustPage.mockResolvedValue(saved({ ...own, securityContactEmail: 'mine@example.com', publicationRevision: 5 }));
    const { rerender } = render(el(own));
    type('trust-content-contact', 'mine@example.com');
    rerender(el({ ...own, publicationRevision: 4 }));
    expect(screen.getByTestId('trust-content-contact')).toHaveValue('mine@example.com');
    clickSave();
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenCalledWith(orgFetch, 'o1', { securityContactEmail: 'mine@example.com', expectedRevision: 4 }));
  });

  it('goes on with the revision of its own save, and a late older answer does not put old values back', async () => {
    api.updateTrustPage.mockResolvedValueOnce(saved({ ...own, securityContactEmail: 'mine@example.com', publicationRevision: 4 }))
      .mockResolvedValueOnce(saved({ ...own, securityContactEmail: 'mine@example.com', websiteUrl: 'https://mine.example.com', publicationRevision: 5 }));
    const { rerender } = render(el(own));
    type('trust-content-contact', 'mine@example.com');
    clickSave();
    await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    rerender(el({ ...own }));
    expect(screen.getByTestId('trust-content-contact')).toHaveValue('mine@example.com');
    type('trust-content-website', 'https://mine.example.com');
    await waitFor(() => expect(screen.getByTestId('trust-content-save')).toBeEnabled());
    clickSave();
    await waitFor(() => expect(api.updateTrustPage).toHaveBeenLastCalledWith(orgFetch, 'o1', { websiteUrl: 'https://mine.example.com', expectedRevision: 4 }));
  });

  it('keeps text typed while the save is under way, and sends one request for two clicks', async () => {
    let release: (r: Response) => void = () => {};
    api.updateTrustPage.mockReturnValueOnce(new Promise<Response>((r) => { release = r; }));
    render(el(own));
    type('trust-content-contact', 'mine@example.com');
    clickSave(); clickSave();
    type('trust-content-contact', 'mine2@example.com');
    release(saved({ ...own, securityContactEmail: 'mine@example.com', publicationRevision: 4 }));
    await waitFor(() => expect(screen.getByTestId('trust-content-save')).toBeEnabled());
    expect(api.updateTrustPage).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('trust-content-contact')).toHaveValue('mine2@example.com');
    expect(screen.queryByTestId('trust-content-conflict-email')).toBeNull();
  });

  it('a value taken back while the save runs does not come back over a change made elsewhere', async () => {
    let release: (r: Response) => void = () => {};
    const theirs = { ...own, securityContactEmail: 'theirs@example.com', publicationRevision: 4 };
    api.updateTrustPage.mockReturnValueOnce(new Promise<Response>((r) => { release = r; }));
    api.getTrustPage.mockResolvedValue(stateOf(theirs));
    render(el(own));
    type('trust-content-contact', 'mine@example.com');
    clickSave();
    type('trust-content-contact', 'old@example.com');
    release(stale());
    await waitFor(() => expect(screen.getByTestId('trust-content-contact')).toHaveValue('theirs@example.com'));
    await waitFor(() => expect(screen.getByTestId('trust-content-contact')).toBeEnabled());
    expect(api.updateTrustPage).toHaveBeenCalledTimes(1);
    expect(toast.showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it.each(['conflict', 'unread'])('a save that ends with "%s" after the tab was left says so, with the section', async (end) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    let release: (r: Response) => void = () => {};
    api.updateTrustPage.mockReturnValueOnce(new Promise<Response>((r) => { release = r; }));
    if (end === 'conflict') api.getTrustPage.mockResolvedValue(stateOf({ ...own, securityContactEmail: 'theirs@example.com', publicationRevision: 4 }));
    else api.getTrustPage.mockRejectedValue(new Error('offline'));
    const { unmount } = render(el(own));
    type('trust-content-contact', 'mine@example.com');
    clickSave();
    unmount();
    release(stale());
    await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/^Page content: not saved/) })));
    expect(toast.showToast).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it('keeps the typed text and says so when the page cannot be read again', async () => {
    api.updateTrustPage.mockResolvedValueOnce(stale());
    api.getTrustPage.mockRejectedValue(new Error('offline'));
    render(el(own));
    type('trust-content-contact', 'mine@example.com');
    clickSave();
    await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('could not be read again') })));
    expect(screen.getByTestId('trust-content-contact')).toHaveValue('mine@example.com');
    await waitFor(() => expect(screen.getByTestId('trust-content-save')).toBeEnabled());
  });
});
