import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// fetchWithAuth is called directly to load the org picker options.
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...a: unknown[]) => navigateTo(...a) }));

// Partner scope by default so the ownerScope selector renders.
type Claims = { scope: string | null; orgId: string | null; partnerId: string | null };
const getJwtClaims = vi.fn<() => Claims>(() => ({ scope: 'partner', orgId: null, partnerId: 'p1' }));
const known = vi.hoisted(() => ({ value: true }));
vi.mock('@/lib/authScope', () => ({ getJwtClaims: () => getJwtClaims(), useJwtClaims: () => (known.value ? { status: 'resolved', claims: getJwtClaims() } : { status: 'unresolved' }) }));

const api = vi.hoisted(() => ({
  listContractTemplates: vi.fn(),
  createContractTemplate: vi.fn(),
  archiveContractTemplate: vi.fn(),
  restoreContractTemplate: vi.fn(),
  getTemplateUsage: vi.fn(),
}));
vi.mock('../../lib/api/contractTemplates', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api/contractTemplates')>();
  return { ...orig, ...api };
});

import TemplatesPage from './TemplatesPage';

const resp = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const PARTNER_TEMPLATE = {
  id: '11111111-1111-1111-1111-111111111111',
  ownerScope: 'partner',
  orgId: null,
  partnerId: 'p1',
  name: 'MSA (All orgs)',
  description: null,
  status: 'active',
  createdBy: 'u1',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-02T00:00:00Z',
  latestVersion: {
    id: 'v1',
    templateId: '11111111-1111-1111-1111-111111111111',
    ownerScope: 'partner',
    orgId: null,
    partnerId: 'p1',
    versionNumber: 2,
    status: 'published',
    sourceType: 'authored',
    bodyHtml: '<p>Hi {{client.name}}</p>',
    mime: null,
    byteSize: null,
    sha256: 'abc',
    declaredVariables: [{ name: 'client.name', kind: 'auto' }],
    publishedAt: '2026-01-02T00:00:00Z',
    createdBy: 'u1',
    createdAt: '2026-01-02T00:00:00Z',
  },
};

const ORG_TEMPLATE = {
  id: '22222222-2222-2222-2222-222222222222',
  ownerScope: 'organization',
  orgId: 'org-1',
  partnerId: null,
  name: 'Acme SOW',
  description: 'Statement of work',
  status: 'active',
  createdBy: 'u1',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  latestVersion: null,
};

describe('TemplatesPage — agreement template library', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    known.value = true;
    getJwtClaims.mockReturnValue({ scope: 'partner', orgId: null, partnerId: 'p1' });
    fetchWithAuth.mockResolvedValue(resp({ data: [{ id: 'org-1', name: 'Acme' }] }));
    api.listContractTemplates.mockResolvedValue(resp({ data: [PARTNER_TEMPLATE, ORG_TEMPLATE] }));
    api.createContractTemplate.mockResolvedValue(resp({ data: { id: 'new-1' } }));
    api.archiveContractTemplate.mockResolvedValue(resp({ data: { ok: true } }));
    api.restoreContractTemplate.mockResolvedValue(resp({ data: { ok: true } }));
    api.getTemplateUsage.mockResolvedValue(resp({ data: { quoteCount: 3, signedCount: 7 } }));
  });

  it('renders a row per template with an "All orgs" badge on partner-owned ones', async () => {
    render(<TemplatesPage />);
    await screen.findByTestId('contract-templates-tab');

    const rows = await screen.findAllByTestId('contract-template-row');
    expect(rows).toHaveLength(2);
    expect(screen.getByText('MSA (All orgs)')).toBeInTheDocument();
    expect(screen.getByText('Acme SOW')).toBeInTheDocument();

    // Partner-owned row shows the "All orgs" badge; org-owned one does not.
    const partnerRow = within(rows[0]);
    expect(partnerRow.getByTestId('contract-template-all-orgs-badge')).toBeInTheDocument();
    expect(within(rows[1]).queryByTestId('contract-template-all-orgs-badge')).not.toBeInTheDocument();
  });

  it('heads the page with its name', async () => {
    render(<TemplatesPage />);
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent('Agreement templates');
  });

  it('does not call createContractTemplate when org-scoped create has no org selected', async () => {
    render(<TemplatesPage />);
    await screen.findByTestId('contract-templates-tab');

    fireEvent.click(screen.getByTestId('contract-templates-create-btn'));
    await screen.findByTestId('contract-template-create-dialog');

    fireEvent.change(screen.getByTestId('contract-template-name'), { target: { value: 'New template' } });
    fireEvent.click(screen.getByTestId('contract-template-owner-org')); // organization scope, no org picked
    fireEvent.click(screen.getByTestId('contract-template-create-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('contract-template-create-error')).toBeInTheDocument();
    });
    expect(api.createContractTemplate).not.toHaveBeenCalled();
  });

  it('creates an org-owned template with orgId once an org is picked', async () => {
    render(<TemplatesPage />);
    await screen.findByTestId('contract-templates-tab');

    fireEvent.click(screen.getByTestId('contract-templates-create-btn'));
    await screen.findByTestId('contract-template-create-dialog');
    fireEvent.change(screen.getByTestId('contract-template-name'), { target: { value: 'New template' } });
    fireEvent.click(screen.getByTestId('contract-template-owner-org'));

    const orgSelect = screen.getByTestId('contract-template-org');
    await within(orgSelect).findByRole('option', { name: 'Acme' });
    fireEvent.change(orgSelect, { target: { value: 'org-1' } });
    fireEvent.click(screen.getByTestId('contract-template-create-submit'));

    await waitFor(() => expect(api.createContractTemplate).toHaveBeenCalled());
    expect(api.createContractTemplate.mock.calls[0][0]).toMatchObject({
      name: 'New template',
      ownerScope: 'organization',
      orgId: 'org-1',
    });
  });

  it('creates a partner-wide template with no orgId', async () => {
    render(<TemplatesPage />);
    await screen.findByTestId('contract-templates-tab');

    fireEvent.click(screen.getByTestId('contract-templates-create-btn'));
    await screen.findByTestId('contract-template-create-dialog');
    fireEvent.change(screen.getByTestId('contract-template-name'), { target: { value: 'Partner MSA' } });
    fireEvent.click(screen.getByTestId('contract-template-owner-partner'));
    fireEvent.click(screen.getByTestId('contract-template-create-submit'));

    await waitFor(() => expect(api.createContractTemplate).toHaveBeenCalled());
    const body = api.createContractTemplate.mock.calls[0][0];
    expect(body).toMatchObject({ name: 'Partner MSA', ownerScope: 'partner' });
    expect(body.orgId).toBeUndefined();
  });

  it('hides the ownerScope selector for org-scoped users', async () => {
    getJwtClaims.mockReturnValue({ scope: 'organization', orgId: 'org-1', partnerId: null });
    render(<TemplatesPage />);
    await screen.findByTestId('contract-templates-tab');

    fireEvent.click(screen.getByTestId('contract-templates-create-btn'));
    await screen.findByTestId('contract-template-create-dialog');
    expect(screen.queryByTestId('contract-template-owner-partner')).not.toBeInTheDocument();
  });
  it('navigates to the template route instead of swapping in an editor', async () => {
    render(<TemplatesPage />);
    const rows = await screen.findAllByTestId('contract-template-row');
    fireEvent.click(within(rows[0]).getByTestId('contract-template-open'));
    expect(navigateTo).toHaveBeenCalledWith('/agreements/templates/11111111-1111-1111-1111-111111111111');
    // The editor must NOT mount here — it lives on its own route now (spec §6).
    expect(screen.queryByTestId('agreement-template-editor')).not.toBeInTheDocument();
  });

  it('navigates to the new template after creating one', async () => {
    api.createContractTemplate.mockResolvedValue(resp({ data: { id: 'tpl-new' } }));
    render(<TemplatesPage />);
    await screen.findByTestId('contract-templates-tab');

    fireEvent.click(screen.getByTestId('contract-templates-create-btn'));
    await screen.findByTestId('contract-template-create-dialog');
    fireEvent.change(screen.getByTestId('contract-template-name'), { target: { value: 'Partner MSA' } });
    fireEvent.click(screen.getByTestId('contract-template-owner-partner'));
    fireEvent.click(screen.getByTestId('contract-template-create-submit'));

    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/agreements/templates/tpl-new'));
  });

  it('opens the /new dialog once the scope is known, with the partner as the owner', async () => {
    known.value = false;
    const { rerender } = render(<TemplatesPage openCreate />);
    await screen.findByTestId('contract-templates-tab');
    expect(screen.queryByTestId('contract-template-create-dialog')).toBeNull();

    known.value = true;
    rerender(<TemplatesPage openCreate />);
    expect(await screen.findByTestId('contract-template-owner-partner')).toBeChecked();
  });

  it('opens the create dialog on mount when openCreate is set (the /new route)', async () => {
    render(<TemplatesPage openCreate />);
    expect(await screen.findByTestId('contract-template-create-dialog')).toBeInTheDocument();
  });

  it('says in the create dialog that the organizations could not be read, and reads them again on Retry', async () => {
    fetchWithAuth.mockResolvedValue(resp({}, 500));
    render(<TemplatesPage />);
    fireEvent.click(await screen.findByTestId('contract-templates-create-btn'));
    fireEvent.click(screen.getByTestId('contract-template-owner-org'));
    const error = await screen.findByTestId('contract-template-org-error');
    expect(error).toHaveTextContent('could not be read');
    expect(screen.getByTestId('contract-template-org')).toBeDisabled();

    fetchWithAuth.mockResolvedValue(resp({ data: [{ id: 'org-1', name: 'Acme' }] }));
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('contract-template-org')).toHaveTextContent('Acme'));
    expect(screen.getByTestId('contract-template-org')).toBeEnabled();
    expect(screen.queryByTestId('contract-template-org-error')).toBeNull();
  });

  describe('archive asks first (F1)', () => {
    const ask = async (index = 1) => {
      const rows = await screen.findAllByTestId('contract-template-row');
      fireEvent.click(within(rows[index]!).getByTestId('contract-template-archive'));
      return screen.findByTestId('agreement-template-archive-confirm-dialog');
    };

    it('names the template, what uses it, and that it can be restored', async () => {
      render(<TemplatesPage />);
      const question = await ask();
      await waitFor(() => expect(question).toHaveTextContent('3 quotes'));
      expect(question).toHaveTextContent('7 signed agreements');
      expect(question).toHaveTextContent('Acme SOW');
      expect(question).toHaveTextContent(/you can restore it/i);
      expect(api.getTemplateUsage).toHaveBeenCalledWith(ORG_TEMPLATE.id);
      expect(api.archiveContractTemplate).not.toHaveBeenCalled();
    });

    it('says what becomes of a draft quote, and that the count leaves out waiting requests', async () => {
      render(<TemplatesPage />);
      const question = await ask();
      await waitFor(() => expect(question).toHaveTextContent('3 quotes'));
      expect(question).toHaveTextContent(/already sent keep it/i);
      expect(question).toHaveTextContent(/draft quote .* can no longer be edited/i);
      expect(question).not.toHaveTextContent(/keep working/i);
      expect(question).toHaveTextContent(/requests .* waiting for a signature are not counted/i);
    });

    it('never shows the use of the template that was asked about before', async () => {
      const answers: Record<string, (r: Response) => void> = {};
      api.getTemplateUsage.mockImplementation((id: string) => new Promise<Response>((r) => { answers[id] = r; }));
      render(<TemplatesPage />);
      await ask(0);
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      const question = await ask(1);
      const confirm = screen.getByTestId('agreement-template-archive-confirm');
      // The answer for the first template comes only now.
      await act(async () => { answers[PARTNER_TEMPLATE.id]!(resp({ data: { quoteCount: 41, signedCount: 42 } })); });
      expect(question).not.toHaveTextContent('41 quotes');
      expect(confirm).toHaveAttribute('aria-disabled', 'true');
      await act(async () => { answers[ORG_TEMPLATE.id]!(resp({ data: { quoteCount: 1, signedCount: 2 } })); });
      expect(question).toHaveTextContent('1 quotes');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      // The first one again: what was read for the second one must not stand there.
      const again = await ask(0);
      expect(again).not.toHaveTextContent('1 quotes');
      expect(screen.getByTestId('agreement-template-archive-confirm')).toHaveAttribute('aria-disabled', 'true');
    });

    it('says that the use could not be read, never "0 quotes"', async () => {
      api.getTemplateUsage.mockResolvedValue(resp({}, 500));
      render(<TemplatesPage />);
      const question = await ask();
      await waitFor(() => expect(question).toHaveTextContent(/couldn.t check what this template is used by/i));
      expect(question).not.toHaveTextContent(/0 quotes/);
      expect(screen.getByTestId('agreement-template-archive-confirm')).toHaveAttribute('aria-disabled', 'false');
    });

    it('cannot be confirmed while it still reads what uses the template', async () => {
      let answer: (r: Response) => void = () => {};
      api.getTemplateUsage.mockImplementation(() => new Promise<Response>((r) => { answer = r; }));
      render(<TemplatesPage />);
      await ask();
      const confirm = screen.getByTestId('agreement-template-archive-confirm');
      expect(confirm).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(confirm);
      expect(api.archiveContractTemplate).not.toHaveBeenCalled();
      answer(resp({ data: { quoteCount: 0, signedCount: 0 } }));
      await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    });

    it('archives the template that the question named, once, and reads the list again', async () => {
      render(<TemplatesPage />);
      await ask();
      const confirm = screen.getByTestId('agreement-template-archive-confirm');
      await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
      act(() => { confirm.click(); confirm.click(); });
      await waitFor(() => expect(api.listContractTemplates).toHaveBeenCalledTimes(2));
      expect(api.archiveContractTemplate.mock.calls).toEqual([[ORG_TEMPLATE.id]]);
    });

    it('says that the result is not known when no answer came, and reads the list again', async () => {
      api.archiveContractTemplate.mockRejectedValue(new TypeError('Failed to fetch'));
      render(<TemplatesPage />);
      await ask();
      const confirm = screen.getByTestId('agreement-template-archive-confirm');
      await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
      fireEvent.click(confirm);
      await waitFor(() => expect(api.listContractTemplates).toHaveBeenCalledTimes(2));
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/not known/i) }));
      expect(api.archiveContractTemplate).toHaveBeenCalledTimes(1);
    });
  });

  describe('restore', () => {
    beforeEach(() => {
      api.listContractTemplates.mockResolvedValue(resp({ data: [PARTNER_TEMPLATE, { ...ORG_TEMPLATE, status: 'archived' }] }));
    });

    it('offers Restore on archived rows only, and Archive on the others', async () => {
      render(<TemplatesPage />);
      const [active, archived] = await screen.findAllByTestId('contract-template-row');
      expect(within(active!).queryByTestId('contract-template-restore')).toBeNull();
      expect(within(archived!).queryByTestId('contract-template-archive')).toBeNull();
      expect(within(archived!).getByTestId('contract-template-restore')).toHaveAccessibleName('Restore Acme SOW');
    });

    it('restores without a question, once, names the template and reads the list again', async () => {
      render(<TemplatesPage />);
      const button = await screen.findByTestId('contract-template-restore');
      act(() => { button.click(); button.click(); });
      await waitFor(() => expect(api.listContractTemplates).toHaveBeenCalledTimes(2));
      expect(api.restoreContractTemplate.mock.calls).toEqual([[ORG_TEMPLATE.id]]);
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('Acme SOW') }));
    });

    it('says that the result is not known when no answer came, and reads the list again', async () => {
      api.restoreContractTemplate.mockRejectedValue(new TypeError('Failed to fetch'));
      render(<TemplatesPage />);
      fireEvent.click(await screen.findByTestId('contract-template-restore'));
      await waitFor(() => expect(api.listContractTemplates).toHaveBeenCalledTimes(2));
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/not known/i) }));
    });

    it('reads the list again when another person has restored it already', async () => {
      api.restoreContractTemplate.mockResolvedValue(resp({ error: 'x', code: 'TEMPLATE_NOT_ARCHIVED' }, 409));
      render(<TemplatesPage />);
      fireEvent.click(await screen.findByTestId('contract-template-restore'));
      await waitFor(() => expect(api.listContractTemplates).toHaveBeenCalledTimes(2));
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });
  });

  it('closes the create dialog with Escape (F4)', async () => {
    render(<TemplatesPage />);
    await screen.findAllByTestId('contract-template-row');
    fireEvent.click(screen.getByTestId('contract-templates-create-btn'));
    const dialog = await screen.findByRole('dialog', { name: 'New agreement template' });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('contract-template-create-dialog')).toBeNull());
  });
});
