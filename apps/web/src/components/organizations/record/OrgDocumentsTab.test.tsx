import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/shared/Toast', () => ({ showToast }));
// The record's own fetcher must be the ONLY door out of this tab.
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', () => ({ fetchWithAuth }));

const scopeChanged = vi.hoisted(() => ({ current: null as (() => void) | null }));
vi.mock('@/hooks/useScopeChange', () => ({ useScopeChange: (fn: () => void) => { scopeChanged.current = fn; } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      (vars && Object.keys(vars).length ? `${key}:${JSON.stringify(vars)}` : key),
  }),
}));

import OrgDocumentsTab from './OrgDocumentsTab';
import type { OrgFetch } from './orgRecordFetch';

const ORG = 'org-1';
const doc = (over: Record<string, unknown> = {}) => ({
  id: 'd1', orgId: ORG, title: 'Firewall baseline', description: null, category: 'baseline',
  contentType: 'application/pdf', byteSize: 2048, sha256: 'a'.repeat(64), originalFilename: 'fw.pdf',
  uploadedByUserId: 'u1', portalVisible: false, supersedesDocumentId: null, supersededByDocumentId: null,
  createdAt: '2026-10-01T00:00:00.000Z', ...over,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let orgFetch: ReturnType<typeof vi.fn>;
const renderTab = () => render(<OrgDocumentsTab orgId={ORG} orgName="Acme Dental" orgFetch={orgFetch as unknown as OrgFetch} />);
const pdf = () => new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'runbook.pdf', { type: 'application/pdf' });

describe('OrgDocumentsTab (#5573 W03)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    orgFetch = vi.fn(async (path: string) => {
      if (path.startsWith(`/orgs/${ORG}/documents?`) || path === `/orgs/${ORG}/documents`) return json({ data: [doc()] });
      return json({ data: doc() });
    });
  });

  it('lists documents through orgFetch, never through ambient fetchWithAuth', async () => {
    renderTab();
    expect(await screen.findByTestId('org-documents-table')).toBeInTheDocument();
    expect(orgFetch).toHaveBeenCalled();
    expect(orgFetch.mock.calls[0]![0]).toContain(`/orgs/${ORG}/documents`);
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(screen.getByText('Firewall baseline')).toBeInTheDocument();
    // Exactly one load: the effect must not depend on a render-unstable value
    // (a non-memoised `t` made it refetch on every render).
    expect(orgFetch.mock.calls).toHaveLength(1);
  });

  describe('empty-state portal hint (#9350)', () => {
    const emptyLibrary = (portalDocs: boolean | 'fail') => {
      orgFetch.mockImplementation(async (path: string) => {
        if (path.includes('/portal-settings')) {
          return portalDocs === 'fail' ? json({ error: 'x' }, 500) : json({ data: { enableDocuments: portalDocs } });
        }
        return json({ data: [] });
      });
    };

    it('says documents must be marked Visible in portal when portal Documents is on', async () => {
      emptyLibrary(true);
      renderTab();
      expect(await screen.findByTestId('org-documents-empty-portal-hint')).toHaveTextContent('orgRecord.documents.emptyPortalHint');
    });

    it.each([false, 'fail'] as const)('omits the hint when portal Documents is off or the lookup fails (%s)', async (mode) => {
      emptyLibrary(mode);
      renderTab();
      await screen.findByTestId('org-documents-empty');
      await waitFor(() => expect(orgFetch.mock.calls.some((c) => String(c[0]).includes('/portal-settings'))).toBe(true));
      expect(screen.queryByTestId('org-documents-empty-portal-hint')).not.toBeInTheDocument();
    });
  });

  it('shows the failure message instead of an empty library when the load fails', async () => {
    orgFetch.mockResolvedValue(json({ error: 'boom', code: 'NOT_FOUND' }, 404));
    renderTab();
    expect(await screen.findByTestId('org-documents-error')).toBeInTheDocument();
    expect(screen.queryByTestId('org-documents-table')).not.toBeInTheDocument();
  });

  it('filters by category through the query string', async () => {
    renderTab();
    await screen.findByTestId('org-documents-table');
    await userEvent.selectOptions(screen.getByTestId('org-documents-category-filter'), 'runbook');
    await waitFor(() => expect(orgFetch.mock.calls.at(-1)![0]).toContain('category=runbook'));
  });

  it('includeSuperseded is sent explicitly as false, never omitted-as-true', async () => {
    renderTab();
    await screen.findByTestId('org-documents-table');
    expect(orgFetch.mock.calls[0]![0]).toContain('includeSuperseded=false');
    await userEvent.click(screen.getByTestId('org-documents-show-superseded'));
    await waitFor(() => expect(orgFetch.mock.calls.at(-1)![0]).toContain('includeSuperseded=true'));
  });

  it('uploading posts multipart (no Content-Type header) and toasts on success', async () => {
    renderTab();
    await screen.findByTestId('org-documents-table');
    await userEvent.click(screen.getByTestId('org-documents-upload-open'));
    await userEvent.type(screen.getByTestId('org-document-title'), 'Runbook');
    await userEvent.upload(screen.getByTestId('org-document-file'), pdf());
    orgFetch.mockResolvedValueOnce(json({ data: doc({ id: 'd2', title: 'Runbook' }) }, 201));
    await userEvent.click(screen.getByTestId('org-document-submit'));
    await waitFor(() => {
      const call = orgFetch.mock.calls.find((c) => c[1]?.method === 'POST');
      expect(call).toBeDefined();
      expect(call![1].body).toBeInstanceOf(FormData);
      expect((call![1].headers ?? {})['Content-Type']).toBeUndefined();
    });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('surfaces a 415 upload failure as the translated unsupported-type message, not a generic error', async () => {
    renderTab();
    await screen.findByTestId('org-documents-table');
    await userEvent.click(screen.getByTestId('org-documents-upload-open'));
    await userEvent.type(screen.getByTestId('org-document-title'), 'Runbook');
    await userEvent.upload(screen.getByTestId('org-document-file'), pdf());
    orgFetch.mockResolvedValueOnce(json({ error: 'nope', code: 'UNSUPPORTED_DOCUMENT_TYPE' }, 415));
    await userEvent.click(screen.getByTestId('org-document-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: expect.stringContaining('unsupportedType'),
    })));
  });

  it('replace posts to /replace and shows the 409 NOT_HEAD message from the response body', async () => {
    renderTab();
    await screen.findByTestId('org-documents-table');
    await userEvent.click(screen.getByTestId('org-document-replace-d1'));
    await userEvent.upload(screen.getByTestId('org-document-file'), pdf());
    orgFetch.mockResolvedValueOnce(json({ error: 'stale', code: 'NOT_HEAD' }, 409));
    await userEvent.click(screen.getByTestId('org-document-submit'));
    await waitFor(() => {
      const call = orgFetch.mock.calls.find((c) => String(c[0]).endsWith('/replace'));
      expect(call).toBeDefined();
    });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: expect.stringContaining('notHead'),
    })));
  });

  describe('questions before a change', () => {
    const sent = (method: string) => orgFetch.mock.calls.filter((c) => c[1]?.method === method);
    const listReads = () => orgFetch.mock.calls.filter((c) => !c[1]?.method && String(c[0]).startsWith(`/orgs/${ORG}/documents?`)).length;

    it.each([
      ['showing', false, 'orgRecord.documents.portal.showMessage'],
      ['hiding', true, 'orgRecord.documents.portal.hideMessage'],
    ])('%s a document in the portal asks first and names the document and the organization', async (_what, visible, message) => {
      orgFetch.mockImplementation(async (path: string) => (path.includes('/documents?') ? json({ data: [doc({ portalVisible: visible })] }) : json({ data: doc() })));
      renderTab();
      await userEvent.click(await screen.findByTestId('org-document-portal-d1'));
      const question = await screen.findByTestId('org-document-portal-question');
      expect(question).toHaveTextContent(message);
      expect(question).toHaveTextContent('"title":"Firewall baseline"');
      expect(question).toHaveTextContent('"orgName":"Acme Dental"');
      expect(sent('PATCH')).toHaveLength(0);
      const box = screen.getByTestId<HTMLInputElement>('org-document-portal-d1');
      expect(box.checked).toBe(visible);
      await userEvent.dblClick(screen.getByTestId('org-document-portal-confirm'));
      await waitFor(() => expect(sent('PATCH')).toHaveLength(1));
      expect(sent('PATCH')[0]![0]).toBe(`/orgs/${ORG}/documents/d1`);
      expect(JSON.parse(String(sent('PATCH')[0]![1].body))).toEqual({ portalVisible: !visible });
      await waitFor(() => expect(screen.queryByTestId('org-document-portal-question')).toBeNull());
    });

    it('sends what the question said, also when the list was read again meanwhile', async () => {
      let visible = false;
      orgFetch.mockImplementation(async (path: string) => (path.includes('/documents?') ? json({ data: [doc({ portalVisible: visible })] }) : json({ data: doc() })));
      renderTab();
      await userEvent.click(await screen.findByTestId('org-document-portal-d1'));
      await screen.findByTestId('org-document-portal-question');
      visible = true;
      fireEvent.click(screen.getByTestId('org-documents-show-superseded'));
      await waitFor(() => expect(screen.getByTestId<HTMLInputElement>('org-document-portal-d1').checked).toBe(true));
      await userEvent.click(screen.getByTestId('org-document-portal-confirm'));
      await waitFor(() => expect(sent('PATCH')).toHaveLength(1));
      expect(JSON.parse(String(sent('PATCH')[0]![1].body))).toEqual({ portalVisible: true });
    });

    it('a refused change leaves the checkbox and shows the message of the server', async () => {
      renderTab();
      await userEvent.click(await screen.findByTestId('org-document-portal-d1'));
      orgFetch.mockResolvedValueOnce(json({ error: 'Not allowed here' }, 403));
      await userEvent.click(await screen.findByTestId('org-document-portal-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Not allowed here' })));
      expect(screen.getByTestId<HTMLInputElement>('org-document-portal-d1').checked).toBe(false);
    });

    it.each([
      ['org-document-portal-d1', 'org-document-portal-confirm', 'PATCH'],
      ['org-document-delete-d1', 'org-document-delete-confirm', 'DELETE'],
    ])('%s: without an answer it says that the result is not known, reads again and does not repeat', async (open, confirm, method) => {
      renderTab();
      await userEvent.click(await screen.findByTestId(open));
      await screen.findByTestId(confirm);
      const before = listReads();
      orgFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await userEvent.click(screen.getByTestId(confirm));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('notKnown') })));
      expect(showToast).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(listReads()).toBeGreaterThan(before));
      expect(sent(method)).toHaveLength(1);
    });

    it('delete asks in the shared question, does nothing when it is dismissed and sends one DELETE when confirmed', async () => {
      const browserQuestion = vi.spyOn(window, 'confirm');
      renderTab();
      await userEvent.click(await screen.findByTestId('org-document-delete-d1'));
      expect(await screen.findByTestId('org-document-delete-question')).toHaveTextContent('Firewall baseline');
      expect(browserQuestion).not.toHaveBeenCalled();
      fireEvent.keyDown(screen.getByTestId('org-document-delete-confirm'), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('org-document-delete-question')).toBeNull());
      expect(sent('DELETE')).toHaveLength(0);
      await userEvent.click(screen.getByTestId('org-document-delete-d1'));
      orgFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
      await userEvent.dblClick(await screen.findByTestId('org-document-delete-confirm'));
      await waitFor(() => expect(sent('DELETE').map((c) => c[0])).toEqual([`/orgs/${ORG}/documents/d1`]));
      browserQuestion.mockRestore();
    });

    it('a change of the organization at the top closes an open question and an open form', async () => {
      renderTab();
      await userEvent.click(await screen.findByTestId('org-documents-upload-open'));
      await userEvent.click(screen.getByTestId('org-document-delete-d1'));
      await screen.findByTestId('org-document-delete-question');
      act(() => scopeChanged.current?.());
      await waitFor(() => expect(screen.queryByTestId('org-document-delete-question')).toBeNull());
      expect(screen.queryByTestId('org-document-form')).toBeNull();
      expect(sent('DELETE')).toHaveLength(0);
    });
  });

  it('downloads through orgFetch as a blob — the content path is never a plain link', async () => {
    const createObjectURL = vi.fn(() => 'blob:doc');
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderTab();
    const table = await screen.findByTestId('org-documents-table');
    expect(within(table).queryByRole('link')).toBeNull();
    orgFetch.mockResolvedValueOnce({ ok: true, status: 200, blob: async () => new Blob(['%PDF-']) } as unknown as Response);
    await userEvent.click(screen.getByTestId('org-document-download-d1'));
    await waitFor(() => expect(orgFetch.mock.calls.some((c) => String(c[0]).endsWith('/content'))).toBe(true));
    await waitFor(() => expect(open).toHaveBeenCalledWith('blob:doc', '_blank', 'noopener'));
    open.mockRestore();
  });

  it('badges a superseded row and keeps its download available', async () => {
    orgFetch.mockResolvedValueOnce(json({ data: [doc({ supersededByDocumentId: 'd2' })] }));
    renderTab();
    await screen.findByTestId('org-documents-table');
    expect(screen.getByTestId('org-document-superseded-d1')).toBeInTheDocument();
    expect(screen.getByTestId('org-document-download-d1')).toBeInTheDocument();
    // An earlier version cannot be replaced or deleted — the current one is.
    expect(screen.queryByTestId('org-document-replace-d1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('org-document-delete-d1')).not.toBeInTheDocument();
  });
});
