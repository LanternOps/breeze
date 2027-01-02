import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (original) => ({
  ...(await original<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

// Replace the tiptap editor with a plain textarea — this test targets the
// editor shell (versions, publish, attach affordances), not rich-text editing.
vi.mock('../common/RichTextEditor', () => ({
  default: ({ value, onChange, testId }: { value: string; onChange: (v: string) => void; testId: string }) => (
    <textarea data-testid={testId} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

const api = vi.hoisted(() => ({
  getContractTemplate: vi.fn(),
  createTemplateVersion: vi.fn(),
  uploadTemplateVersion: vi.fn(),
  publishTemplateVersion: vi.fn(),
  getTemplateVersion: vi.fn(),
  getTemplateUsage: vi.fn(),
  archiveContractTemplate: vi.fn(),
  restoreContractTemplate: vi.fn(),
  updateContractTemplate: vi.fn(),
}));
vi.mock('../../lib/api/contractTemplates', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api/contractTemplates')>();
  return { ...orig, ...api };
});

import { navigateTo } from '@/lib/navigation';
import { useAuthStore } from '../../stores/auth';
import AgreementTemplateEditor from './AgreementTemplateEditor';
import { leavingAsks } from '@/__tests__/leavingAsks';

/** Signs somebody in who holds these grants. */
const signIn = (permissions: { resource: string; action: string }[], canManagePartnerWide = true) =>
  useAuthStore.setState({ user: { id: 'u1', permissions, canManagePartnerWide } as never });
const READ = { resource: 'agreements', action: 'read' };
const WRITE = { resource: 'agreements', action: 'write' };

const resp = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const draftVersion = {
  id: 'ver-draft',
  templateId: 'tpl-1',
  ownerScope: 'organization',
  orgId: 'org-1',
  partnerId: null,
  versionNumber: 1,
  status: 'draft',
  sourceType: 'authored',
  bodyHtml: '<p>Hello {{client.name}} — pay {{invoice.custom_ref}}</p>',
  mime: null,
  byteSize: null,
  sha256: null,
  declaredVariables: [],
  publishedAt: null,
  createdBy: 'u1',
  createdAt: '2026-01-01T00:00:00Z',
};

function activeTemplate(overrides: Record<string, unknown> = {}) {
  return {
    id: 'tpl-1',
    ownerScope: 'organization',
    orgId: 'org-1',
    partnerId: null,
    name: 'Acme SOW',
    description: null,
    status: 'active',
    createdBy: 'u1',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    versions: [draftVersion],
    ...overrides,
  };
}

describe('AgreementTemplateEditor', () => {
  beforeEach(() => {
    window.location.hash = '';
    vi.clearAllMocks();
    signIn([READ, WRITE]);
    fetchWithAuth.mockResolvedValue(resp({ id: 'org-1', name: 'Acme Corp' }));
    api.updateContractTemplate.mockResolvedValue(resp({ data: {} }));
    api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate() }));
    api.publishTemplateVersion.mockResolvedValue(resp({ data: { ...draftVersion, status: 'published' } }));
    api.createTemplateVersion.mockResolvedValue(resp({ data: { ...draftVersion, id: 'ver-2', versionNumber: 2 } }));
    api.getTemplateUsage.mockResolvedValue(resp({ data: { quoteCount: 0, signedCount: 0 } }));
    api.archiveContractTemplate.mockResolvedValue(resp({ data: { ok: true } }));
  });

  describe('for somebody who may only read', () => {
    const WRITE_CONTROLS = [
      'agreement-template-edit-details', 'template-add-version-btn', 'agreement-template-archive', 'agreement-template-restore',
      'template-upload-btn', 'template-upload-input', 'template-version-publish', 'template-save-draft-btn', 'template-variable-chip',
      'template-body-editor', 'template-body-source',
    ];
    const readOnly = async () => {
      render(<AgreementTemplateEditor templateId="tpl-1" />);
      const text = await screen.findByTestId('template-body-text');
      for (const id of WRITE_CONTROLS) expect(screen.queryByTestId(id), id).toBeNull();
      return text;
    };

    it('shows the text and its version to read, and offers no change', async () => {
      signIn([READ]);
      const text = await readOnly();
      expect(text).toHaveTextContent('Hello {{client.name}}');
      expect(text.querySelector('p')).not.toBeNull();
      expect(screen.getByTestId('template-reading-source')).toHaveTextContent('This is the text of version 1. Status: Draft');
      expect(screen.getByTestId('template-version-open-ver-draft')).toBeInTheDocument();
    });

    it('offers no restore of an archived template', async () => {
      signIn([READ]);
      api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate({ status: 'archived' }) }));
      await readOnly();
      expect(screen.getByText('Archived')).toBeInTheDocument();
      expect(screen.queryByTestId('template-archived-notice')).toBeNull();
    });

    it('offers no change of a template of all organizations to somebody who does not manage those', async () => {
      signIn([READ, WRITE], false);
      api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate({ ownerScope: 'partner', orgId: null, partnerId: 'p1' }) }));
      await readOnly();
    });

    it('goes to the preview and back to the text', async () => {
      signIn([READ]);
      await readOnly();
      fireEvent.click(screen.getByTestId('template-preview-toggle'));
      expect(screen.getByTestId('template-preview')).toHaveTextContent('Hello Acme Corporation');
      expect(screen.getByTestId('template-preview-toggle')).toHaveTextContent('Show text');
      fireEvent.click(screen.getByTestId('template-preview-toggle'));
      expect(screen.getByTestId('template-body-text')).toBeInTheDocument();
    });

    it('says so when no version holds a written text', async () => {
      signIn([READ]);
      api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate({ versions: [] }) }));
      render(<AgreementTemplateEditor templateId="tpl-1" />);
      expect(await screen.findByTestId('template-reading-source')).toHaveTextContent('This template has no written text.');
      expect(screen.queryByTestId('template-body-text')).toBeNull();
    });

    it('a link to the preview of a template without a written text says that there is none', async () => {
      signIn([READ]);
      window.location.hash = '#preview=1';
      api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate({ versions: [] }) }));
      render(<AgreementTemplateEditor templateId="tpl-1" />);
      expect(await screen.findByTestId('template-reading-source')).toHaveTextContent('This template has no written text.');
      expect(screen.queryByTestId('template-preview-examples')).toBeNull();
    });

    it('does not speak of an editor in an opened version', async () => {
      signIn([READ]);
      await readOnly();
      fireEvent.click(screen.getByTestId('template-version-open-ver-draft'));
      expect(await screen.findByTestId('template-version-close')).toBeInTheDocument();
      expect(screen.queryByTestId('template-version-notice')).toBeNull();
    });
  });

  it('publishes a draft version via the API', async () => {
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    await screen.findByTestId('agreement-template-editor');

    const publishBtn = await screen.findByTestId('template-version-publish');
    fireEvent.click(publishBtn);
    fireEvent.click(await screen.findByTestId('template-publish-confirm'));

    await waitFor(() => expect(api.publishTemplateVersion).toHaveBeenCalledWith('tpl-1', 'ver-draft'));
  });

  it('pairs the preview prose class with dark:prose-invert so text stays readable in dark mode (#7177)', async () => {
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    await screen.findByTestId('agreement-template-editor');

    fireEvent.click(screen.getByTestId('template-preview-toggle'));

    const preview = await screen.findByTestId('template-preview');
    expect(preview).toHaveClass('prose');
    expect(preview).toHaveClass('dark:prose-invert');
  });

  it('blocks Publish while the body has un-saved edits and never destroys the typed text', async () => {
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    await screen.findByTestId('agreement-template-editor');

    const editor = screen.getByTestId('template-body-editor') as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '<p>My unsaved contract text</p>' } });

    const publishBtn = screen.getByTestId('template-version-publish');
    expect(publishBtn).toBeDisabled();
    // Attempting the click must not publish the OLD stored draft…
    fireEvent.click(publishBtn);
    expect(api.publishTemplateVersion).not.toHaveBeenCalled();
    // …and the typed buffer is still intact (not clobbered by a reload re-seed).
    expect((screen.getByTestId('template-body-editor') as HTMLTextAreaElement).value).toBe('<p>My unsaved contract text</p>');
  });

  it('keeps the editor and the typed text when the template cannot be read again, with Retry', async () => {
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    fireEvent.change(await screen.findByTestId('template-body-editor'), { target: { value: '<p>Typed text</p>' } });
    api.uploadTemplateVersion.mockResolvedValue(resp({ data: { ...draftVersion, id: 'ver-3' } }));
    api.getContractTemplate.mockResolvedValue(resp({}, 500));
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'a.pdf', { type: 'application/pdf' })] } });
    const stale = await screen.findByTestId('agreement-template-stale');
    expect(screen.getByTestId('template-body-editor')).toHaveValue('<p>Typed text</p>');
    api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate() }));
    fireEvent.click(within(stale).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('agreement-template-stale')).toBeNull());
    expect(await screen.findByTestId('template-body-editor')).toHaveValue('<p>Typed text</p>');
  });

  it('does not publish an old draft while a saved text could not be read again', async () => {
    api.createTemplateVersion.mockResolvedValue(resp({ data: { ...draftVersion, id: 'ver-3' } }));
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    expect(await screen.findByTestId('template-version-publish')).toBeEnabled();
    fireEvent.change(screen.getByTestId('template-body-editor'), { target: { value: '<p>Text of v3</p>' } });
    api.getContractTemplate.mockResolvedValue(resp({}, 500));
    fireEvent.click(screen.getByTestId('template-save-draft-btn'));
    const stale = await screen.findByTestId('agreement-template-stale');
    expect(screen.getByTestId('template-body-editor')).toHaveValue('<p>Text of v3</p>');
    const publish = screen.getByTestId('template-version-publish');
    expect(publish).toBeDisabled();
    expect(publish).toHaveAccessibleDescription(/could not be read again/);
    fireEvent.click(publish);
    expect(api.publishTemplateVersion).not.toHaveBeenCalled();

    api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate() }));
    fireEvent.click(within(stale).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('agreement-template-stale')).toBeNull());
    expect(await screen.findByTestId('template-version-publish')).toBeEnabled();
  });

  describe('a read that is answered late', () => {
    const v2 = { ...draftVersion, id: 'ver-2', versionNumber: 2, bodyHtml: '<p>Text of v2</p>' };
    /** Stale page, and a Retry whose answer is still on its way. */
    const retrying = async () => {
      render(<AgreementTemplateEditor templateId="tpl-1" />);
      await screen.findByTestId('template-body-editor');
      api.uploadTemplateVersion.mockResolvedValue(resp({ data: { ...draftVersion, id: 'ver-0' } }));
      api.getContractTemplate.mockResolvedValue(resp({}, 500));
      fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'a.pdf', { type: 'application/pdf' })] } });
      const stale = await screen.findByTestId('agreement-template-stale');
      await waitFor(() => expect(screen.getByTestId('template-save-draft-btn')).toBeEnabled());
      let late: (r: Response) => void = () => {};
      api.getContractTemplate.mockImplementationOnce(() => new Promise<Response>((r) => { late = r; }));
      fireEvent.click(within(stale).getByRole('button', { name: 'Retry' }));
      return async (template: unknown) => { await act(async () => { late(resp({ data: template })); }); };
    };
    const editor = () => screen.getByTestId('template-body-editor');
    const type = (value: string) => fireEvent.change(editor(), { target: { value } });

    it('does not put the old text over a text that was saved meanwhile, nor offer the old version', async () => {
      const answerLate = await retrying();
      type('<p>Text of v2</p>');
      api.createTemplateVersion.mockResolvedValue(resp({ data: v2 }));
      api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate({ versions: [v2, draftVersion] }) }));
      fireEvent.click(screen.getByTestId('template-save-draft-btn'));
      await waitFor(() => expect(screen.getAllByTestId('template-version-row')).toHaveLength(2));
      await answerLate(activeTemplate());
      expect(editor()).toHaveValue('<p>Text of v2</p>');
      expect(screen.getAllByTestId('template-version-row')).toHaveLength(2);
    });

    it('does not put the old text over it while the save is still running', async () => {
      const answerLate = await retrying();
      type('<p>Text of v2</p>');
      let saved: (r: Response) => void = () => {};
      api.createTemplateVersion.mockImplementation(() => new Promise<Response>((r) => { saved = r; }));
      api.getContractTemplate.mockResolvedValue(resp({}, 500));
      fireEvent.click(screen.getByTestId('template-save-draft-btn'));
      await answerLate(activeTemplate());
      // Its versions are from before the save: they must not count as read again.
      expect(screen.getByTestId('agreement-template-stale')).toBeInTheDocument();
      await act(async () => { saved(resp({ data: v2 })); });
      expect(editor()).toHaveValue('<p>Text of v2</p>');
      // Version 1 is not what the editor shows, so it must not be offered.
      await waitFor(() => expect(screen.getByTestId('template-save-draft-btn')).toBeEnabled());
      expect(screen.getByTestId('agreement-template-stale')).toBeInTheDocument();
      expect(screen.getByTestId('template-version-publish')).toBeDisabled();
    });

    it('does not replace a text that was typed in meanwhile, also when it reads as before', async () => {
      const answerLate = await retrying();
      type('<p>Other</p>');
      type(draftVersion.bodyHtml);
      await answerLate(activeTemplate({ versions: [v2, draftVersion] }));
      expect(editor()).toHaveValue(draftVersion.bodyHtml);
    });

    it('reads again when a change was refused that had overtaken the read', async () => {
      const answerLate = await retrying();
      type('<p>Typed</p>');
      api.createTemplateVersion.mockResolvedValue(resp({ error: 'Refused' }, 422));
      api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate({ versions: [v2, draftVersion] }) }));
      fireEvent.click(screen.getByTestId('template-save-draft-btn'));
      await waitFor(() => expect(screen.getAllByTestId('template-version-row')).toHaveLength(2));
      expect(screen.queryByTestId('agreement-template-stale')).toBeNull();
      await answerLate(activeTemplate());
      expect(screen.getAllByTestId('template-version-row')).toHaveLength(2);
      expect(editor()).toHaveValue('<p>Typed</p>');
    });
  });

  it('shows the text of the template on the page, never what was typed for the one before', async () => {
    const other = activeTemplate({ id: 'tpl-2', name: 'Other', versions: [{ ...draftVersion, id: 'o1', templateId: 'tpl-2', bodyHtml: '<p>Other template</p>' }] });
    api.getContractTemplate.mockImplementation(async (id: string) => resp({ data: id === 'tpl-2' ? other : activeTemplate() }));
    const { rerender } = render(<AgreementTemplateEditor templateId="tpl-1" />);
    fireEvent.change(await screen.findByTestId('template-body-editor'), { target: { value: '<p>Typed for the first</p>' } });
    rerender(<AgreementTemplateEditor templateId="tpl-2" />);
    await screen.findByRole('heading', { level: 1, name: /Other/ });
    expect(screen.getByTestId('template-body-editor')).toHaveValue('<p>Other template</p>');
  });

  it('says in the archive dialog that unsaved text will be lost, and does not ask again', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    vi.mocked(navigateTo).mockImplementation((async () => {
      document.dispatchEvent(new Event('astro:before-preparation', { cancelable: true }));
    }) as unknown as typeof navigateTo);
    api.archiveContractTemplate.mockResolvedValue(resp({ data: {} }));
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    fireEvent.change(await screen.findByTestId('template-body-editor'), { target: { value: '<p>Typed text</p>' } });
    fireEvent.click(screen.getByTestId('agreement-template-archive'));
    expect(await screen.findByTestId('agreement-template-archive-unsaved')).toHaveTextContent('will be lost');
    await waitFor(() => expect(screen.getByTestId('agreement-template-archive-confirm')).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(screen.getByTestId('agreement-template-archive-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/agreements/templates'));
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
    vi.mocked(navigateTo).mockReset();
  });

  it('offers no archive while a save is still running, so a confirmed one is never dropped', async () => {
    let saved: (r: Response) => void = () => {};
    api.createTemplateVersion.mockImplementation(() => new Promise<Response>((r) => { saved = r; }));
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    fireEvent.change(await screen.findByTestId('template-body-editor'), { target: { value: '<p>Typed text</p>' } });
    fireEvent.click(screen.getByTestId('template-save-draft-btn'));
    expect(screen.getByTestId('agreement-template-archive')).toBeDisabled();
    saved(resp({ data: { ...draftVersion, id: 'ver-2' } }));
    await waitFor(() => expect(screen.getByTestId('agreement-template-archive')).toBeEnabled());
  });

  it('does not ask about an empty new version', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    await screen.findByTestId('template-body-editor');
    fireEvent.click(screen.getByTestId('template-add-version-btn'));
    fireEvent.click(await screen.findByTestId('template-new-version-confirm'));
    document.dispatchEvent(new Event('astro:before-preparation', { cancelable: true }));
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  describe('leaving with unsaved text', () => {
    const clickLink = () => {
      const link = document.createElement('a');
      link.href = '/billing/invoices';
      link.addEventListener('click', (e) => { if (!e.defaultPrevented) followed(); e.preventDefault(); });
      document.body.appendChild(link);
      fireEvent.click(link);
      link.remove();
    };
    const followed = vi.fn();
    beforeEach(() => { followed.mockClear(); });
    const type = async (value: string) => {
      render(<AgreementTemplateEditor templateId="tpl-1" />);
      await screen.findByTestId('agreement-template-editor');
      if (value) fireEvent.change(screen.getByTestId('template-body-editor'), { target: { value } });
    };

    it('asks first, and stays when the answer is no', async () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      await type('<p>My unsaved contract text</p>');
      clickLink();
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining('unsaved'));
      expect(followed).not.toHaveBeenCalled();
      expect(screen.getByTestId('template-body-editor')).toHaveValue('<p>My unsaved contract text</p>');
      const unload = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(unload);
      expect(unload.defaultPrevented).toBe(true);
      confirm.mockRestore();
    });

    it('does not ask when nothing was typed', async () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      await type('');
      clickLink();
      expect(confirm).not.toHaveBeenCalled();
      expect(followed).toHaveBeenCalled();
      confirm.mockRestore();
    });

    it('does not ask about text that was saved, also when the template could not be read again', async () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      await type('<p>Saved text</p>');
      api.getContractTemplate.mockResolvedValue(resp({}, 500));
      fireEvent.click(screen.getByTestId('template-save-draft-btn'));
      await waitFor(() => expect(api.getContractTemplate).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.queryByTestId('contract-template-editor-loading')).toBeNull());
      clickLink();
      expect(confirm).not.toHaveBeenCalled();
      confirm.mockRestore();
    });
  });

  it('clears dirty and re-enables Publish after saving a body the sanitizer normalizes', async () => {
    // The server sanitizer can canonicalize a saved body (here a link's rel attr)
    // so the stored form differs from the editor buffer. A raw string compare would
    // keep `dirty` true forever after such a save, permanently disabling Publish and
    // minting duplicate versions on retry — the force-reseed clears it. (RichTextEditor
    // now emits the sanitizer's exact rel; this synthetic diff still guards the
    // general normalization case.)
    const normalizedLinkBody = '<p><a href="https://ex.com" rel="noopener noreferrer">L</a></p>';
    const tiptapLinkBody = '<p><a href="https://ex.com" rel="noopener noreferrer nofollow">L</a></p>';
    const linkVersion = { ...draftVersion, bodyHtml: normalizedLinkBody };
    api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate({ versions: [linkVersion] }) }));
    api.createTemplateVersion.mockResolvedValue(resp({ data: { ...linkVersion, id: 'ver-2', versionNumber: 2 } }));

    render(<AgreementTemplateEditor templateId="tpl-1" />);
    await screen.findByTestId('agreement-template-editor');

    // Seeded from the server-normalized body → not dirty → Publish enabled.
    expect(screen.getByTestId('template-version-publish')).not.toBeDisabled();

    // TipTap re-emits the same link WITH nofollow → dirty → Publish disabled.
    const editor = screen.getByTestId('template-body-editor') as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: tiptapLinkBody } });
    expect(screen.getByTestId('template-version-publish')).toBeDisabled();

    // Save draft → force-reseed from the stored body clears dirty.
    fireEvent.click(screen.getByTestId('template-save-draft-btn'));
    await waitFor(() => expect(api.createTemplateVersion).toHaveBeenCalledWith('tpl-1', { bodyHtml: tiptapLinkBody }));
    await waitFor(() => expect(screen.getByTestId('template-version-publish')).not.toBeDisabled());
  });

  it('confirms before New Version discards unsaved edits, and preserves the body on cancel', async () => {
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    await screen.findByTestId('agreement-template-editor');

    const editor = screen.getByTestId('template-body-editor') as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '<p>Precious unsaved draft</p>' } });

    // Dirty → New Version must not clear immediately; it opens a confirm dialog.
    fireEvent.click(screen.getByTestId('template-add-version-btn'));
    const confirmBtn = await screen.findByTestId('template-new-version-confirm');
    expect(confirmBtn).toBeInTheDocument();
    // Body is untouched while the dialog is open.
    expect((screen.getByTestId('template-body-editor') as HTMLTextAreaElement).value).toBe(
      '<p>Precious unsaved draft</p>',
    );

    // Cancel → the typed text survives.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(screen.queryByTestId('template-new-version-confirm')).not.toBeInTheDocument(),
    );
    expect((screen.getByTestId('template-body-editor') as HTMLTextAreaElement).value).toBe(
      '<p>Precious unsaved draft</p>',
    );
  });

  it('clears the body when New Version is confirmed', async () => {
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    await screen.findByTestId('agreement-template-editor');

    const editor = screen.getByTestId('template-body-editor') as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '<p>Discard me</p>' } });

    fireEvent.click(screen.getByTestId('template-add-version-btn'));
    fireEvent.click(await screen.findByTestId('template-new-version-confirm'));

    await waitFor(() =>
      expect((screen.getByTestId('template-body-editor') as HTMLTextAreaElement).value).toBe(''),
    );
  });

  it('lists manual variables detected live in the body', async () => {
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    await screen.findByTestId('agreement-template-editor');
    // invoice.custom_ref is not an AUTO variable → shown as a manual variable.
    expect(await screen.findByText('invoice.custom_ref')).toBeInTheDocument();
  });

  it('hides attach affordances when the template is archived', async () => {
    api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate({ status: 'archived' }) }));
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    await screen.findByTestId('agreement-template-editor');

    expect(screen.queryByTestId('template-add-version-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('template-upload-btn')).not.toBeInTheDocument();
    // A draft can no longer be published on an archived template either.
    expect(screen.queryByTestId('template-version-publish')).not.toBeInTheDocument();
    expect(screen.getByTestId('template-archived-notice')).toBeInTheDocument();
  });

  it('restores an archived template from its header, names it, and shows what can be done again', async () => {
    api.getContractTemplate.mockResolvedValueOnce(resp({ data: activeTemplate({ status: 'archived' }) }));
    api.restoreContractTemplate.mockResolvedValue(resp({ data: { ok: true } }));
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    fireEvent.click(await screen.findByTestId('agreement-template-restore'));
    expect(await screen.findByTestId('template-add-version-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('agreement-template-restore')).toBeNull();
    expect(screen.queryByTestId('template-archived-notice')).toBeNull();
    expect(api.restoreContractTemplate.mock.calls).toEqual([['tpl-1']]);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('Acme SOW') }));
  });

  it('reads the template again when somebody else has restored it already', async () => {
    api.getContractTemplate.mockResolvedValueOnce(resp({ data: activeTemplate({ status: 'archived' }) }));
    api.restoreContractTemplate.mockResolvedValue(resp({ error: 'Template is not archived', code: 'TEMPLATE_NOT_ARCHIVED' }, 409));
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    fireEvent.click(await screen.findByTestId('agreement-template-restore'));
    expect(await screen.findByTestId('template-add-version-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('agreement-template-restore')).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'This template is not archived.' }));
  });

  it('shows the usage line from the usage endpoint', async () => {
    api.getTemplateUsage.mockResolvedValue(resp({ data: { quoteCount: 3, signedCount: 7 } }));
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    const usage = await screen.findByTestId('agreement-template-usage');
    expect(usage).toHaveTextContent('3');
    expect(usage).toHaveTextContent('7');
  });

  it('renders the editor without a usage line when the usage call fails, never a broken count', async () => {
    api.getTemplateUsage.mockResolvedValue(resp({ error: 'boom' }, 500));
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    await screen.findByTestId('agreement-template-editor');
    expect(screen.queryByTestId('agreement-template-usage')).not.toBeInTheDocument();
  });

  it('links Back to the templates list', async () => {
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    expect(await screen.findByTestId('agreement-template-editor-back'))
      .toHaveAttribute('href', '/agreements/templates');
  });

  it('shows the usage counts in the archive confirmation', async () => {
    api.getTemplateUsage.mockResolvedValue(resp({ data: { quoteCount: 3, signedCount: 7 } }));
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    fireEvent.click(await screen.findByTestId('agreement-template-archive'));
    const dialog = await screen.findByTestId('agreement-template-archive-confirm-dialog');
    await waitFor(() => expect(dialog).toHaveTextContent('3 quotes'));
    expect(dialog).toHaveTextContent('7');
    expect(dialog).toHaveTextContent(/already sent keep it/i);
  });
  // Regression: `?? 0` in the confirm message used to turn "usage unknown" into
  // a confident "0 quotes · 0 signed agreements" about a template that may be
  // in heavy use — archiveTemplate has no server-side usage check, so this
  // dialog is the only signal the technician gets.
  it('never claims zero usage in the archive confirmation when the usage fetch failed', async () => {
    api.getTemplateUsage.mockResolvedValue(resp({ error: 'boom' }, 500));
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    fireEvent.click(await screen.findByTestId('agreement-template-archive'));
    const dialog = await screen.findByTestId('agreement-template-archive-confirm-dialog');
    expect(dialog).not.toHaveTextContent(/0 quotes/i);
    await waitFor(() => expect(dialog).toHaveTextContent(/couldn.t check what this template is used by/i));
    // The warning half of the sentence must survive the fallback.
    expect(dialog).toHaveTextContent(/already sent keep it/i);
  });

  // #7151: the header (back link, title, status, usage, and version/archive/
  // upload buttons) must wrap on mobile instead of squeezing the title into
  // a one-word column and clipping "New version" off-screen.
  it('lets the header row stack and its buttons wrap on a narrow screen', async () => {
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    const addVersionBtn = await screen.findByTestId('template-add-version-btn');

    const headerRow = addVersionBtn.closest('[class*="flex-col"]');
    expect(headerRow).not.toBeNull();
    expect(headerRow?.className).toMatch(/md:flex-row/);

    const actionsContainer = addVersionBtn.closest('[class*="flex-wrap"]');
    expect(actionsContainer).not.toBeNull();
  });

  describe('Publish asks first (F5)', () => {
    const published = { ...draftVersion, id: 'ver-1', status: 'published', publishedAt: '2026-01-02T00:00:00Z' };
    const open = async (versions: unknown[]) => {
      api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate({ versions }) }));
      render(<AgreementTemplateEditor templateId="tpl-1" />);
      fireEvent.click(await screen.findByTestId('template-version-publish'));
      return screen.findByTestId('template-publish-question');
    };

    it('names the template and the version, and says what changes for new quotes', async () => {
      const question = await open([{ ...draftVersion, id: 'ver-2', versionNumber: 2 }, published]);
      expect(question).toHaveTextContent('Acme SOW');
      expect(question).toHaveTextContent(/new quotes .* version 2/i);
      expect(question).toHaveTextContent(/instead of version 1/i);
      expect(question).toHaveTextContent(/keep the version/i);
      expect(api.publishTemplateVersion).not.toHaveBeenCalled();
    });

    it('says that new quotes do not change when a newer version is already published', async () => {
      const question = await open([{ ...published, id: 'ver-3', versionNumber: 3 }, { ...draftVersion, id: 'ver-2', versionNumber: 2 }]);
      expect(question).toHaveTextContent(/new quotes go on using version 3/i);
    });

    it('sends one request for two quick presses, and says when the result is not known', async () => {
      api.publishTemplateVersion.mockRejectedValue(new TypeError('Failed to fetch'));
      await open([draftVersion]);
      const confirm = screen.getByTestId('template-publish-confirm');
      act(() => { confirm.click(); confirm.click(); });
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/not known/i) })));
      await waitFor(() => expect(api.getContractTemplate).toHaveBeenCalledTimes(2));
      expect(api.publishTemplateVersion).toHaveBeenCalledTimes(1);
    });
  });

  describe('New version (F6)', () => {
    it('says that it starts empty, also when nothing is unsaved', async () => {
      render(<AgreementTemplateEditor templateId="tpl-1" />);
      const editor = await screen.findByTestId('template-body-editor');
      fireEvent.click(screen.getByTestId('template-add-version-btn'));
      const question = await screen.findByTestId('template-new-version-question');
      expect(question).toHaveTextContent(/starts with an empty text/i);
      expect(question).not.toHaveTextContent(/unsaved/i);
      expect(editor).toHaveValue(draftVersion.bodyHtml);
    });

    it('says when unsaved text would be lost', async () => {
      render(<AgreementTemplateEditor templateId="tpl-1" />);
      fireEvent.change(await screen.findByTestId('template-body-editor'), { target: { value: '<p>Typed</p>' } });
      fireEvent.click(screen.getByTestId('template-add-version-btn'));
      expect(await screen.findByTestId('template-new-version-question')).toHaveTextContent(/unsaved text .* lost/i);
    });

    it('keeps the unsaved text at "Cancel" and empties the editor at "yes"', async () => {
      render(<AgreementTemplateEditor templateId="tpl-1" />);
      const editor = await screen.findByTestId('template-body-editor');
      fireEvent.change(editor, { target: { value: '<p>Typed</p>' } });
      fireEvent.click(screen.getByTestId('template-add-version-btn'));
      await screen.findByTestId('template-new-version-question');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(editor).toHaveValue('<p>Typed</p>');
      fireEvent.click(screen.getByTestId('template-add-version-btn'));
      fireEvent.click(await screen.findByTestId('template-new-version-confirm'));
      expect(editor).toHaveValue('');
      expect(screen.getByTestId('template-body-source')).toHaveTextContent(/empty text/i);
      expect(screen.queryByTestId('template-new-version-question')).toBeNull();
    });

    it('says it also when the text changed while the question was open', async () => {
      render(<AgreementTemplateEditor templateId="tpl-1" />);
      const editor = await screen.findByTestId('template-body-editor');
      fireEvent.click(screen.getByTestId('template-add-version-btn'));
      const question = await screen.findByTestId('template-new-version-question');
      expect(question).not.toHaveTextContent(/unsaved/i);
      fireEvent.change(editor, { target: { value: '<p>Typed</p>' } });
      expect(question).toHaveTextContent(/unsaved text .* lost/i);
    });

    it('says above the editor which version the text comes from', async () => {
      render(<AgreementTemplateEditor templateId="tpl-1" />);
      expect(await screen.findByTestId('template-body-source')).toHaveTextContent(/text of version 1/i);
      fireEvent.click(screen.getByTestId('template-add-version-btn'));
      fireEvent.click(await screen.findByTestId('template-new-version-confirm'));
      expect(screen.getByTestId('template-body-source')).toHaveTextContent(/empty text/i);
      // What is typed now did not start from the text of version 1.
      fireEvent.change(screen.getByTestId('template-body-editor'), { target: { value: '<p>From scratch</p>' } });
      expect(screen.getByTestId('template-body-source')).not.toHaveTextContent(/version 1/i);
      expect(screen.getByTestId('template-body-source')).toHaveTextContent(/new text/i);
    });

    it('names the saved version again once the new text is saved', async () => {
      api.createTemplateVersion.mockResolvedValue(resp({ data: { ...draftVersion, id: 'ver-2', versionNumber: 2 } }));
      render(<AgreementTemplateEditor templateId="tpl-1" />);
      fireEvent.click(await screen.findByTestId('template-add-version-btn'));
      fireEvent.click(await screen.findByTestId('template-new-version-confirm'));
      const editor = screen.getByTestId('template-body-editor');
      fireEvent.change(editor, { target: { value: '<p>From scratch</p>' } });
      api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate({
        versions: [{ ...draftVersion, id: 'ver-2', versionNumber: 2, bodyHtml: '<p>From scratch</p>' }, draftVersion],
      }) }));
      fireEvent.click(screen.getByTestId('template-save-draft-btn'));
      await waitFor(() => expect(screen.getByTestId('template-body-source')).toHaveTextContent(/text of version 2/i));
      fireEvent.change(editor, { target: { value: '<p>From scratch, edited</p>' } });
      expect(screen.getByTestId('template-body-source')).toHaveTextContent(/text of version 2/i);
    });
  });

  it('says that the values in the preview are examples (F2)', async () => {
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    fireEvent.click(await screen.findByTestId('template-preview-toggle'));
    expect(screen.getByTestId('template-preview-examples')).toHaveTextContent(/examples/i);
    expect(screen.getByTestId('template-preview')).toHaveTextContent('Acme Corporation');
  });

  it('keeps the editor on the page while it reads again, and text typed meanwhile (F7)', async () => {
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    const editor = await screen.findByTestId('template-body-editor');
    let answer: (r: Response) => void = () => {};
    api.getContractTemplate.mockImplementation(() => new Promise<Response>((r) => { answer = r; }));
    fireEvent.change(editor, { target: { value: '<p>Saved</p>' } });
    fireEvent.click(screen.getByTestId('template-save-draft-btn'));
    await waitFor(() => expect(api.getContractTemplate).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('template-body-editor')).toBe(editor);
    fireEvent.change(editor, { target: { value: '<p>Saved and more</p>' } });
    await act(async () => { answer(resp({ data: activeTemplate({ versions: [{ ...draftVersion, id: 'ver-2', versionNumber: 2, bodyHtml: '<p>Saved</p>' }] }) })); });
    expect(screen.getByTestId('template-body-editor')).toBe(editor);
    expect(editor).toHaveValue('<p>Saved and more</p>');
    expect(screen.getByTestId('template-version-publish')).toBeDisabled();
  });

  it('says whether the template belongs to one organization or to all (F8)', async () => {
    const view = render(<AgreementTemplateEditor templateId="tpl-1" />);
    const owner = await screen.findByTestId('agreement-template-owner');
    expect(owner).toHaveTextContent('One organization');
    expect(await within(owner).findByRole('link', { name: 'Acme Corp' })).toHaveAttribute('href', '/organizations/org-1');
    view.unmount();
    api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate({ ownerScope: 'partner', orgId: null, partnerId: 'p-1' }) }));
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    // One chip with one name, not two names side by side.
    expect(await screen.findByTestId('agreement-template-owner')).toHaveTextContent(/^All organizations$/);
  });

  describe('name and description (F4)', () => {
    const edit = async () => {
      render(<AgreementTemplateEditor templateId="tpl-1" />);
      fireEvent.click(await screen.findByTestId('agreement-template-edit-details'));
      await screen.findByTestId('agreement-template-details-dialog');
    };

    it('asks nothing about a name that was just saved', async () => {
      await edit();
      fireEvent.change(screen.getByTestId('agreement-template-details-name'), { target: { value: 'Acme MSA' } });
      expect(leavingAsks()).toBe(true);
      fireEvent.click(screen.getByTestId('agreement-template-details-save'));
      await waitFor(() => expect(screen.queryByTestId('agreement-template-details-dialog')).toBeNull());
      expect(leavingAsks()).toBe(false);
    });

    it('changes both and keeps the text that is being typed', async () => {
      render(<AgreementTemplateEditor templateId="tpl-1" />);
      fireEvent.change(await screen.findByTestId('template-body-editor'), { target: { value: '<p>Typed</p>' } });
      fireEvent.click(screen.getByTestId('agreement-template-edit-details'));
      expect(await screen.findByTestId('agreement-template-details-name')).toHaveValue('Acme SOW');
      fireEvent.change(screen.getByTestId('agreement-template-details-name'), { target: { value: ' Acme MSA ' } });
      fireEvent.change(screen.getByTestId('agreement-template-details-description'), { target: { value: 'Main terms' } });
      api.getContractTemplate.mockResolvedValue(resp({ data: activeTemplate({ name: 'Acme MSA', description: 'Main terms' }) }));
      fireEvent.click(screen.getByTestId('agreement-template-details-save'));
      expect(await screen.findByTestId('agreement-template-description')).toHaveTextContent('Main terms');
      expect(api.updateContractTemplate).toHaveBeenCalledWith('tpl-1', { name: 'Acme MSA', description: 'Main terms' });
      expect(screen.queryByTestId('agreement-template-details-dialog')).toBeNull();
      expect(screen.getByTestId('template-body-editor')).toHaveValue('<p>Typed</p>');
    });

    it.each([
      ['Cancel', () => fireEvent.click(within(screen.getByTestId('agreement-template-details-dialog')).getByRole('button', { name: 'Cancel' }))],
      ['Escape', () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })],
      ['a click beside the window', () => fireEvent.click(document.querySelector('.dialog-backdrop')!)],
    ])('asks before %s drops a changed name, and closes at once without a change', async (_way, close) => {
      await edit();
      close();
      await waitFor(() => expect(screen.queryByTestId('agreement-template-details-dialog')).toBeNull());
      expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
      fireEvent.click(screen.getByTestId('agreement-template-edit-details'));
      fireEvent.change(await screen.findByTestId('agreement-template-details-name'), { target: { value: 'Other' } });
      close();
      const yes = await screen.findByTestId('settings-discard-confirm');
      expect(screen.getByTestId('agreement-template-details-name')).toHaveValue('Other');
      fireEvent.click(yes);
      await waitFor(() => expect(screen.queryByTestId('agreement-template-details-dialog')).toBeNull());
      expect(api.updateContractTemplate).not.toHaveBeenCalled();
    });

    it('says that the name is missing', async () => {
      await edit();
      fireEvent.change(screen.getByTestId('agreement-template-details-name'), { target: { value: '  ' } });
      expect(screen.getByTestId('agreement-template-details-save')).toBeDisabled();
      expect(screen.getByTestId('agreement-template-details-save')).toHaveAccessibleDescription('Still needed: Name');
    });

    it('keeps the dialog and what was typed when the server refuses', async () => {
      api.updateContractTemplate.mockResolvedValue(resp({ error: 'Not allowed' }, 403));
      await edit();
      fireEvent.change(screen.getByTestId('agreement-template-details-name'), { target: { value: 'Other' } });
      fireEvent.click(screen.getByTestId('agreement-template-details-save'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
      expect(screen.getByTestId('agreement-template-details-name')).toHaveValue('Other');
    });
  });
});
