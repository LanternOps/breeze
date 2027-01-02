import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatsIn } from '@/testUtils/formatsIn';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/shared/Toast', () => ({ showToast }));
// The record's own fetcher must be the ONLY door out of this tab.
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth }));
const grants = vi.hoisted(() => ({ write: true }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !(r === 'documents' && a === 'write') || grants.write }) }));

// The tab and its question each listen.
const scopeListeners = vi.hoisted(() => new Set<() => void>());
vi.mock('@/hooks/useScopeChange', async () => {
  const { useEffect } = await import('react');
  return { useScopeChange: (fn: () => void) => useEffect(() => { scopeListeners.add(fn); return () => { scopeListeners.delete(fn); }; }) };
});

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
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
/** The list draws each row twice, as a table row and as a phone card; these read the table. */
const cell = <T extends HTMLElement = HTMLElement>(id: string) => within(screen.getByTestId('org-documents-table')).getByTestId<T>(id);
const findCell = async (id: string) => within(await screen.findByTestId('org-documents-table')).findByTestId(id);
const menu = async (id = 'd1') => { await userEvent.click(await findCell(`org-documents-menu-${id}`)); };
const rowAction = async (action: 'replace' | 'delete', id = 'd1') => {
  await menu(id);
  await userEvent.click(await screen.findByTestId(`org-documents-action-${action}-${id}`));
};
const openQuestion = (kind: string) => (kind === 'delete' ? rowAction('delete') : findCell('org-document-portal-d1').then((box) => userEvent.click(box)));
const pdf = () => new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'runbook.pdf', { type: 'application/pdf' });

describe('OrgDocumentsTab (#5573 W03)', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/organizations/o1#documents');
    vi.clearAllMocks();
    window.localStorage.clear();
    grants.write = true;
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
    expect(within(screen.getByTestId('org-documents-table')).getByText('Firewall baseline')).toBeInTheDocument();
    // Exactly one load: the effect must not depend on a render-unstable value
    // (a non-memoised `t` made it refetch on every render).
    expect(orgFetch.mock.calls).toHaveLength(1);
  });

  it('names the file field and reads its hint with it', async () => {
    renderTab();
    await userEvent.click(await screen.findByTestId('org-documents-upload-open'));
    const file = screen.getByTestId('org-document-file');
    expect(file).toHaveAccessibleName('orgRecord.documents.form.file');
    expect(file).toHaveAccessibleDescription('orgRecord.documents.form.fileHint');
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
    expect(await screen.findByTestId('org-documents-state-error')).toBeInTheDocument();
    expect(screen.queryByTestId('org-documents-table')).not.toBeInTheDocument();
  });

  it('filters by category through the query string', async () => {
    renderTab();
    await screen.findByTestId('org-documents-table');
    await userEvent.selectOptions(screen.getByTestId('org-documents-category-filter'), 'runbook');
    await waitFor(() => expect(orgFetch.mock.calls.at(-1)![0]).toContain('category=runbook'));
  });

  it('opens again on the category the address names, and ignores one that does not exist', async () => {
    window.history.replaceState(null, '', '/organizations/o1#documents&documents.category=runbook');
    const first = renderTab();
    await screen.findByTestId('org-documents-table');
    expect(screen.getByTestId('org-documents-category-filter')).toHaveValue('runbook');
    expect(orgFetch.mock.calls.at(-1)![0]).toContain('category=runbook');
    first.unmount();
    window.history.replaceState(null, '', '/organizations/o1#documents&documents.category=nope');
    renderTab();
    await screen.findByTestId('org-documents-table');
    expect(screen.getByTestId('org-documents-category-filter')).toHaveValue('');
    expect(orgFetch.mock.calls.at(-1)![0]).not.toContain('category=');
    window.history.replaceState(null, '', '/');
  });

  it('includeSuperseded is sent explicitly as false, never omitted-as-true', async () => {
    renderTab();
    await screen.findByTestId('org-documents-table');
    expect(orgFetch.mock.calls[0]![0]).toContain('includeSuperseded=false');
    await userEvent.click(screen.getByTestId('org-documents-show-superseded'));
    await waitFor(() => expect(orgFetch.mock.calls.at(-1)![0]).toContain('includeSuperseded=true'));
    expect(window.location.hash).toContain('documents.superseded=1');
    window.history.replaceState(null, '', '/');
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
    await rowAction('replace');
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
      await userEvent.click(await findCell('org-document-portal-d1'));
      const question = await screen.findByTestId('org-document-portal-question');
      expect(question).toHaveTextContent(message);
      expect(question).toHaveTextContent('"title":"Firewall baseline"');
      expect(question).toHaveTextContent('"orgName":"Acme Dental"');
      expect(sent('PATCH')).toHaveLength(0);
      const box = cell<HTMLInputElement>('org-document-portal-d1');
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
      await userEvent.click(await findCell('org-document-portal-d1'));
      await screen.findByTestId('org-document-portal-question');
      visible = true;
      fireEvent.click(screen.getByTestId('org-documents-show-superseded'));
      await waitFor(() => expect(cell<HTMLInputElement>('org-document-portal-d1').checked).toBe(true));
      await userEvent.click(screen.getByTestId('org-document-portal-confirm'));
      await waitFor(() => expect(sent('PATCH')).toHaveLength(1));
      expect(JSON.parse(String(sent('PATCH')[0]![1].body))).toEqual({ portalVisible: true });
    });

    it('a refused change leaves the checkbox and shows the message of the server', async () => {
      renderTab();
      await userEvent.click(await findCell('org-document-portal-d1'));
      orgFetch.mockResolvedValueOnce(json({ error: 'Not allowed here' }, 403));
      await userEvent.click(await screen.findByTestId('org-document-portal-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Not allowed here' })));
      expect(cell<HTMLInputElement>('org-document-portal-d1').checked).toBe(false);
    });

    it.each([
      ['portal', 'org-document-portal-confirm', 'PATCH'],
      ['delete', 'org-document-delete-confirm', 'DELETE'],
    ])('%s: without an answer it says that the result is not known, reads again and does not repeat', async (open, confirm, method) => {
      renderTab();
      await openQuestion(open);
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
      await rowAction('delete');
      expect(await screen.findByTestId('org-document-delete-question')).toHaveTextContent('Firewall baseline');
      expect(browserQuestion).not.toHaveBeenCalled();
      fireEvent.keyDown(screen.getByTestId('org-document-delete-confirm'), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('org-document-delete-question')).toBeNull());
      expect(sent('DELETE')).toHaveLength(0);
      await rowAction('delete');
      orgFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
      await userEvent.dblClick(await screen.findByTestId('org-document-delete-confirm'));
      await waitFor(() => expect(sent('DELETE').map((c) => c[0])).toEqual([`/orgs/${ORG}/documents/d1`]));
      browserQuestion.mockRestore();
    });

    it('a change of the organization at the top closes an open question and an open form', async () => {
      renderTab();
      await userEvent.click(await screen.findByTestId('org-documents-upload-open'));
      await rowAction('delete');
      await screen.findByTestId('org-document-delete-question');
      act(() => [...scopeListeners].forEach((fn) => fn()));
      await waitFor(() => expect(screen.queryByTestId('org-document-delete-question')).toBeNull());
      expect(screen.queryByTestId('org-document-form')).toBeNull();
      expect(sent('DELETE')).toHaveLength(0);
    });
  });

  describe('the portal box of a replacement', () => {
    let row: ReturnType<typeof doc>;
    const replaceCalls = () => orgFetch.mock.calls.filter((c) => String(c[0]).endsWith('/replace'));
    const sentBox = () => (replaceCalls().at(-1)![1].body as FormData).get('portalVisible');
    beforeEach(() => {
      row = doc({ portalVisible: true });
      orgFetch.mockImplementation(async (path: string, init?: RequestInit) => {
        if (init?.method === 'PATCH') row = doc({ ...JSON.parse(String(init.body)) });
        return path.includes('/documents?') ? json({ data: [row] }) : json({ data: row });
      });
    });
    const openReplace = async () => {
      renderTab();
      await rowAction('replace');
    };
    const sendReplace = async () => {
      await userEvent.upload(screen.getByTestId('org-document-file'), pdf());
      await userEvent.click(screen.getByTestId('org-document-submit'));
    };
    const hideRow = async () => {
      await userEvent.click(cell('org-document-portal-d1'));
      await userEvent.click(await screen.findByTestId('org-document-portal-confirm'));
      await waitFor(() => expect(cell<HTMLInputElement>('org-document-portal-d1').checked).toBe(false));
    };

    it('does not show a document again that was hidden while the form was open', async () => {
      await openReplace();
      await hideRow();
      expect(screen.getByTestId<HTMLInputElement>('org-document-portal-visible').checked).toBe(false);
      await sendReplace();
      await waitFor(() => expect(replaceCalls()).toHaveLength(1));
      expect(sentBox()).toBeNull();
    });

    it('sends the box when the person changed it in the form', async () => {
      await openReplace();
      await userEvent.click(screen.getByTestId('org-document-portal-visible'));
      await sendReplace();
      await waitFor(() => expect(replaceCalls()).toHaveLength(1));
      expect(sentBox()).toBe('false');
    });

    it('does not send a box that was set back to what the document has', async () => {
      await openReplace();
      await userEvent.click(screen.getByTestId('org-document-portal-visible'));
      await userEvent.click(screen.getByTestId('org-document-portal-visible'));
      await sendReplace();
      await waitFor(() => expect(replaceCalls()).toHaveLength(1));
      expect(sentBox()).toBeNull();
    });

    it('says so before it sends when the box was changed and the document changed meanwhile', async () => {
      row = doc({ portalVisible: false });
      await openReplace();
      await userEvent.click(screen.getByTestId('org-document-portal-visible'));
      // Somebody else shows and the page has not read it: the form asks the server.
      row = doc({ portalVisible: true });
      await sendReplace();
      expect(await screen.findByTestId('org-document-portal-changed')).toHaveTextContent('orgRecord.documents.form.portalNowVisible');
      expect(replaceCalls()).toHaveLength(0);
      await userEvent.click(screen.getByTestId('org-document-submit'));
      await waitFor(() => expect(replaceCalls()).toHaveLength(1));
      expect(sentBox()).toBe('true');
    });

    it('sends nothing when the organization at the top changes while it reads', async () => {
      await openReplace();
      await userEvent.click(screen.getByTestId('org-document-portal-visible'));
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      const serve = orgFetch.getMockImplementation() as (path: string, init?: RequestInit) => Promise<Response>;
      orgFetch.mockImplementation(async (path: string, init?: RequestInit) => { await held; return serve(path, init); });
      await sendReplace();
      act(() => [...scopeListeners].forEach((fn) => fn()));
      await act(async () => { release(); await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(replaceCalls()).toHaveLength(0);
    });

    it('sends nothing when it cannot read whether the document changed', async () => {
      await openReplace();
      await userEvent.click(screen.getByTestId('org-document-portal-visible'));
      orgFetch.mockImplementation(async () => json({ error: 'Database is busy' }, 500));
      await sendReplace();
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
      expect(replaceCalls()).toHaveLength(0);
      expect(screen.getByTestId('org-document-form')).toBeInTheDocument();
    });
  });

  describe('a document with earlier versions', () => {
    // d1 replaced v2, which replaced v1. The portal shows a visible version whose successor is not visible.
    let store: Record<string, ReturnType<typeof doc>>;
    let onPatch: (id: string) => Response | Promise<Response> | undefined;
    let versionsFail: boolean;
    const patches = () => orgFetch.mock.calls.filter((c) => c[1]?.method === 'PATCH').map((c) => String(c[0]).split('/').at(-1));
    const setUp = (v2: boolean, v1: boolean) => {
      store = {
        d1: doc({ portalVisible: true, supersedesDocumentId: 'v2', originalFilename: 'fw-3.pdf' }),
        v2: doc({ id: 'v2', portalVisible: v2, supersedesDocumentId: 'v1', supersededByDocumentId: 'd1', originalFilename: 'fw-2.pdf', createdAt: '2026-09-02T12:00:00.000Z' }),
        v1: doc({ id: 'v1', portalVisible: v1, supersededByDocumentId: 'v2', originalFilename: 'fw-1.pdf', createdAt: '2026-08-02T12:00:00.000Z' }),
        other: doc({ id: 'other', portalVisible: true, originalFilename: 'other.pdf' }),
      };
    };
    /** What `documentsReadModel.ts` lists. */
    const portal = () => Object.values(store).filter((d) => d.portalVisible && !Object.values(store).some((s) => s.supersedesDocumentId === d.id && s.portalVisible)).map((d) => d.id);
    let seen: string[][];

    beforeEach(() => {
      setUp(true, true);
      versionsFail = false;
      onPatch = () => undefined;
      seen = [];
      orgFetch.mockImplementation(async (path: string, init?: RequestInit) => {
        const id = path.split('/').at(-1)!;
        if (init?.method === 'PATCH') {
          const own = await onPatch(id);
          if (own) return own;
          store[id] = { ...store[id]!, ...JSON.parse(String(init.body)) };
          seen.push(portal());
          return json({ data: store[id] });
        }
        if (init?.method === 'DELETE') return new Response(null, { status: 204 });
        if (path.includes('includeSuperseded=true')) return versionsFail ? json({ error: 'no' }, 500) : json({ data: Object.values(store) });
        return json({ data: [store.d1, store.other] });
      });
    });

    const askHide = async () => {
      renderTab();
      await userEvent.click(await findCell('org-document-portal-d1'));
      const question = await screen.findByTestId('org-document-portal-question');
      await waitFor(() => expect(screen.getByTestId('org-document-portal-confirm')).not.toHaveAttribute('aria-disabled', 'true'));
      return question;
    };

    it('names the visible earlier versions and hides them first, oldest first, so none of them shows in between', async () => {
      const question = await askHide();
      const list = within(question).getByTestId('org-document-earlier-visible');
      expect(list).toHaveTextContent('fw-2.pdf');
      expect(list).toHaveTextContent('fw-1.pdf');
      expect(list).toHaveTextContent('2026');
      expect(list).not.toHaveTextContent('other.pdf');
      expect(screen.getByTestId('org-document-hide-earlier')).toBeChecked();
      await userEvent.dblClick(screen.getByTestId('org-document-portal-confirm'));
      await waitFor(() => expect(patches()).toEqual(['v1', 'v2', 'd1']));
      // The customer sees the newest one until the end, then none of the three.
      expect(seen).toEqual([['d1', 'other'], ['d1', 'other'], ['other']]);
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    });

    it('without the tick it says which version the customer will see, and hides the document alone', async () => {
      const question = await askHide();
      await userEvent.click(screen.getByTestId('org-document-hide-earlier'));
      expect(question).toHaveTextContent('orgRecord.documents.portal.hideNewestMessage');
      expect(question).toHaveTextContent(/hideNewestMessage[^}]*fw-2\.pdf/);
      expect(question).not.toHaveTextContent(/hideNewestMessage[^}]*fw-1\.pdf/);
      await userEvent.click(screen.getByTestId('org-document-portal-confirm'));
      await waitFor(() => expect(patches()).toEqual(['d1']));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('hiddenOne') })));
    });

    it('offers nothing when no earlier version is marked visible', async () => {
      setUp(false, false);
      const question = await askHide();
      expect(question).toHaveTextContent('orgRecord.documents.portal.hideMessage');
      expect(screen.queryByTestId('org-document-hide-earlier')).toBeNull();
    });

    it('stops at a failure and says which ones are still marked visible', async () => {
      onPatch = (id) => (id === 'v2' ? json({ error: 'Not allowed here' }, 403) : undefined);
      await askHide();
      await userEvent.click(screen.getByTestId('org-document-portal-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
      expect(patches()).toEqual(['v1', 'v2']);
      const { type, message } = showToast.mock.calls[0]![0];
      expect(type).toBe('error');
      expect(message).toContain('orgRecord.documents.portal.hideStopped');
      expect(message).toContain('Not allowed here');
      expect(message).toContain('fw-2.pdf');
      expect(message).toContain('fw-3.pdf');
      expect(message).not.toContain('fw-1.pdf');
    });

    it('stops when an answer does not come, and names the one it is about apart', async () => {
      onPatch = (id) => (id === 'v1' ? Promise.reject(new TypeError('Failed to fetch')) : undefined);
      await askHide();
      await userEvent.click(screen.getByTestId('org-document-portal-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
      expect(patches()).toEqual(['v1']);
      const { type, message } = showToast.mock.calls[0]![0];
      expect(type).toBe('warning');
      expect(message).toMatch(/portal\.hideNotKnown.*"file":"fw-1\.pdf[^"]*"/);
      expect(message).toMatch(/"files":"[^"]*fw-2\.pdf[^"]*fw-3\.pdf/);
    });

    it('says so when the versions cannot be read', async () => {
      versionsFail = true;
      const question = await askHide();
      expect(within(question).getByTestId('org-document-versions-failed')).toHaveTextContent('orgRecord.documents.earlier.failedHide');
      expect(screen.queryByTestId('org-document-hide-earlier')).toBeNull();
      await userEvent.click(screen.getByTestId('org-document-portal-confirm'));
      await waitFor(() => expect(patches()).toEqual(['d1']));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('hiddenOne') })));
    });

    it('the delete question names the visible earlier versions, which go with it in one request', async () => {
      renderTab();
      await rowAction('delete');
      const question = await screen.findByTestId('org-document-delete-question');
      expect(await within(question).findByTestId('org-document-earlier-visible')).toHaveTextContent('fw-2.pdf');
      expect(question).toHaveTextContent('orgRecord.documents.earlier.visibleDelete');
      expect(screen.queryByTestId('org-document-hide-earlier')).toBeNull();
      await userEvent.click(screen.getByTestId('org-document-delete-confirm'));
      await waitFor(() => expect(orgFetch.mock.calls.filter((c) => c[1]?.method === 'DELETE')).toHaveLength(1));
      expect(patches()).toEqual([]);
    });
  });

  it.each(['portal', 'delete'])('%s: the question gives the file name and the category', async (open) => {
    renderTab();
    await openQuestion(open);
    const line = await screen.findByTestId('org-document-question-file');
    expect(line).toHaveTextContent('fw.pdf');
    expect(line).toHaveTextContent('orgRecord.documents.category.baseline');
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
    await userEvent.click(cell('org-documents-inline-download-d1'));
    await waitFor(() => expect(orgFetch.mock.calls.some((c) => String(c[0]).endsWith('/content'))).toBe(true));
    await waitFor(() => expect(open).toHaveBeenCalledWith('blob:doc', '_blank', 'noopener'));
    open.mockRestore();
  });

  it('badges a superseded row and keeps its download available', async () => {
    orgFetch.mockResolvedValueOnce(json({ data: [doc({ supersededByDocumentId: 'd2' })] }));
    renderTab();
    await screen.findByTestId('org-documents-table');
    expect(cell('org-document-superseded-d1')).toBeInTheDocument();
    expect(cell('org-documents-inline-download-d1')).toBeInTheDocument();
    // An earlier version cannot be replaced or deleted — the current one is.
    expect(within(screen.getByTestId('org-documents-table')).queryByTestId('org-documents-menu-d1')).toBeNull();
    expect(screen.queryByTestId('org-documents-action-replace-d1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('org-documents-action-delete-d1')).not.toBeInTheDocument();
  });

  describe('the list', () => {
    const three = [
      doc({ id: 'd1', title: 'Beta plan', category: 'runbook', byteSize: 900, createdAt: '2026-10-02T00:00:00.000Z', portalVisible: true }),
      doc({ id: 'd2', title: 'alpha report', category: 'baseline', byteSize: 5_000_000, createdAt: '2026-10-01T00:00:00.000Z' }),
      doc({ id: 'd3', title: 'Gamma policy', category: 'policy', byteSize: 40_000, createdAt: '2026-10-03T00:00:00.000Z' }),
    ];
    const order = () => within(screen.getByTestId('org-documents-table')).getAllByTestId(/^org-documents-table-row-/).map((r) => r.getAttribute('data-testid')!.split('-').at(-1));
    const sortBy = (column: string) => userEvent.click(within(screen.getByTestId('org-documents-table')).getByRole('button', { name: new RegExp(`column\\.${column}`) }));
    beforeEach(() => { orgFetch.mockImplementation(async () => json({ data: three })); });

    it('a title without a space breaks inside its card instead of widening the page', async () => {
      orgFetch.mockImplementation(async () => json({ data: [doc({ id: 'd1', title: 'Firewall_Baseline_2026-11_final_signed_v3.pdf' })] }));
      renderTab();
      // jsdom has no layout: the two rules that let a flex item break anywhere are the contract.
      for (const title of await screen.findAllByText('Firewall_Baseline_2026-11_final_signed_v3.pdf')) {
        expect(title).toHaveClass('min-w-0', '[overflow-wrap:anywhere]');
      }
    });

    it('keeps the order of the library until a column is chosen, then sorts by title, size and date', async () => {
      renderTab();
      await screen.findByTestId('org-documents-table');
      expect(order()).toEqual(['d1', 'd2', 'd3']);
      await sortBy('title');
      expect(order()).toEqual(['d2', 'd1', 'd3']);
      await sortBy('size');
      expect(order()).toEqual(['d1', 'd3', 'd2']);
      await sortBy('size');
      expect(order()).toEqual(['d2', 'd3', 'd1']);
      await sortBy('uploaded');
      expect(order()).toEqual(['d2', 'd1', 'd3']);
      // Sorting is the browser's: the library is read once.
      expect(orgFetch).toHaveBeenCalledTimes(1);
    });

    it('keeps the sorting and the category together in the address, and opens again on both', async () => {
      const first = renderTab();
      await screen.findByTestId('org-documents-table');
      await sortBy('title');
      await userEvent.selectOptions(screen.getByTestId('org-documents-category-filter'), 'runbook');
      await waitFor(() => expect(orgFetch.mock.calls.at(-1)![0]).toContain('category=runbook'));
      expect(window.location.hash).toMatch(/^#documents&/);
      expect(window.location.hash).toContain('documents.category=runbook');
      expect(window.location.hash).toContain('documents.sort=title');
      first.unmount();
      window.localStorage.clear();
      renderTab();
      await screen.findByTestId('org-documents-table');
      expect(screen.getByTestId('org-documents-category-filter')).toHaveValue('runbook');
      expect(order()).toEqual(['d2', 'd1', 'd3']);
    });

    it('lets the person choose the columns, but not leave out the title', async () => {
      renderTab();
      await screen.findByTestId('org-documents-table');
      const headers = () => within(screen.getByTestId('org-documents-table')).getAllByRole('columnheader').map((h) => h.textContent);
      expect(headers().join()).toContain('column.size');
      await userEvent.click(screen.getByTestId('org-documents-columns-trigger'));
      await userEvent.click(within(await screen.findByTestId('org-documents-columns-option-size')).getByRole('checkbox'));
      expect(headers().join()).not.toContain('column.size');
      expect(within(screen.getByTestId('org-documents-columns-option-title')).getByRole('checkbox')).toBeDisabled();
    });

    it('a reader without the right to change documents can download, and nothing else', async () => {
      grants.write = false;
      renderTab();
      expect(await findCell('org-documents-inline-download-d1')).toBeInTheDocument();
      expect(within(screen.getByTestId('org-documents-table')).queryByRole('checkbox')).toBeNull();
      expect(cell('org-document-portal-text-d1')).toHaveTextContent('labels.yes');
      expect(within(screen.getByTestId('org-documents-table')).queryByTestId('org-documents-menu-d1')).toBeNull();
      expect(screen.queryByTestId('org-documents-action-delete-d1')).toBeNull();
      expect(screen.queryByTestId('org-documents-action-replace-d1')).toBeNull();
    });

    it('a category without a document says so and offers to show every one again', async () => {
      window.history.replaceState(null, '', '/organizations/o1#documents&documents.category=runbook');
      orgFetch.mockImplementation(async (path: string) => json({ data: path.includes('category=') ? [] : three }));
      renderTab();
      await userEvent.click(await screen.findByTestId('org-documents-clear-category'));
      await screen.findByTestId('org-documents-table');
      expect(order()).toHaveLength(3);
      expect(window.location.hash).not.toContain('documents.category');
    });

    describe('while the documents of another choice are read', () => {
      /** Answers are held until released, by the category asked for ('' is every one). */
      const hold = (answers: Record<string, () => Response>) => {
        const waiting: Record<string, () => void> = {};
        orgFetch.mockImplementation((path: string) => {
          const category = new URLSearchParams(path.split('?')[1]).get('category') ?? '';
          return new Promise((resolve) => { waiting[category] = () => resolve(answers[category]!()); });
        });
        return async (category: string) => { await waitFor(() => expect(waiting[category]).toBeDefined()); await act(async () => waiting[category]!()); };
      };
      const none = () => json({ data: [] });
      const all = () => json({ data: three });
      const saysNothingYet = async () => {
        // At once, and still when the skeleton comes, which waits a moment.
        for (const id of ['org-documents-empty', 'org-documents-no-match', 'org-documents-state-error', 'org-documents-table']) expect(screen.queryByTestId(id), id).toBeNull();
        expect(await screen.findByTestId('org-documents-state-loading')).toBeInTheDocument();
        for (const id of ['org-documents-empty', 'org-documents-no-match', 'org-documents-state-error', 'org-documents-table']) expect(screen.queryByTestId(id), id).toBeNull();
      };

      it('Clear filters does not call the library empty, nor ask for the portal settings', async () => {
        window.history.replaceState(null, '', '/organizations/o1#documents&documents.category=runbook');
        const answer = hold({ runbook: none, '': all });
        renderTab();
        await answer('runbook');
        await userEvent.click(await screen.findByTestId('org-documents-clear-category'));
        await saysNothingYet();
        await answer('');
        expect(order()).toHaveLength(3);
        expect(orgFetch.mock.calls.filter((c) => String(c[0]).includes('portal-settings'))).toHaveLength(0);
      });

      it('a category with documents is not said to have none', async () => {
        window.history.replaceState(null, '', '/organizations/o1#documents&documents.category=runbook');
        const answer = hold({ runbook: none, policy: () => json({ data: [three[2]] }) });
        renderTab();
        await answer('runbook');
        await screen.findByTestId('org-documents-no-match');
        await userEvent.selectOptions(screen.getByTestId('org-documents-category-filter'), 'policy');
        await saysNothingYet();
        await answer('policy');
        expect(order()).toEqual(['d3']);
      });

      it('the rows and the failure of the former choice do not stand for the new one', async () => {
        const answer = hold({ '': all, runbook: () => json({ error: 'busy' }, 500), policy: none });
        renderTab();
        await answer('');
        await userEvent.selectOptions(screen.getByTestId('org-documents-category-filter'), 'runbook');
        await saysNothingYet();
        await answer('runbook');
        await screen.findByTestId('org-documents-state-error');
        await userEvent.selectOptions(screen.getByTestId('org-documents-category-filter'), 'policy');
        await saysNothingYet();
        await answer('policy');
        expect(screen.getByTestId('org-documents-no-match')).toBeInTheDocument();
      });

      it('so does "Show earlier versions"', async () => {
        const answer = hold({ '': all });
        renderTab();
        await answer('');
        await userEvent.click(screen.getByTestId('org-documents-show-superseded'));
        await saysNothingYet();
        await answer('');
        expect(order()).toHaveLength(3);
      });

      it('a change that ends after another category was chosen reads that category again, not the former one', async () => {
        let endChange = () => {};
        orgFetch.mockImplementation((path: string, init?: RequestInit) => {
          if (init?.method === 'PATCH') return new Promise((resolve) => { endChange = () => resolve(json({ data: doc() })); });
          return Promise.resolve(json({ data: path.includes('category=policy') ? [three[2]] : three }));
        });
        renderTab();
        await userEvent.click(await findCell('org-document-portal-d2'));
        await userEvent.click(await screen.findByTestId('org-document-portal-confirm'));
        fireEvent.change(screen.getByTestId('org-documents-category-filter'), { target: { value: 'policy' } });
        await waitFor(() => expect(order()).toEqual(['d3']));
        const before = orgFetch.mock.calls.length;
        await act(async () => endChange());
        await waitFor(() => expect(orgFetch.mock.calls.length).toBeGreaterThan(before));
        expect(orgFetch.mock.calls.at(-1)![0]).toContain('category=policy');
        await waitFor(() => expect(order()).toEqual(['d3']));
      });
    });

    it('sorts by the name of the category, and by the portal mark', async () => {
      renderTab();
      await screen.findByTestId('org-documents-table');
      await sortBy('category');
      expect(order()).toEqual(['d2', 'd3', 'd1']);
      await sortBy('portal');
      expect(order()).toEqual(['d2', 'd3', 'd1']);
      await sortBy('portal');
      expect(order()[0]).toBe('d1');
    });

    it('while a change is being saved the portal box and Delete are off', async () => {
      let endChange = () => {};
      orgFetch.mockImplementation((_path: string, init?: RequestInit) => (init?.method === 'PATCH'
        ? new Promise((resolve) => { endChange = () => resolve(json({ data: doc() })); })
        : Promise.resolve(json({ data: three }))));
      renderTab();
      await userEvent.click(await findCell('org-document-portal-d2'));
      await userEvent.click(await screen.findByTestId('org-document-portal-confirm'));
      expect(cell('org-document-portal-d1')).toBeDisabled();
      fireEvent.click(cell('org-documents-menu-d1'));
      const remove = await screen.findByTestId('org-documents-action-delete-d1');
      expect(remove.getAttribute('aria-disabled') === 'true' || remove.hasAttribute('disabled')).toBe(true);
      expect(remove).toHaveTextContent('common:states.saving');
      fireEvent.click(remove);
      expect(screen.queryByTestId('org-document-delete')).toBeNull();
      await act(async () => endChange());
      await waitFor(() => expect(cell('org-document-portal-d1')).toBeEnabled());
    });

    it('another category starts at the first page', async () => {
      window.history.replaceState(null, '', '/organizations/o1#documents&documents.page=2&documents.size=25');
      const many = Array.from({ length: 30 }, (_, i) => doc({ id: `m${i}`, title: `Doc ${i}` }));
      orgFetch.mockImplementation(async () => json({ data: many }));
      renderTab();
      await screen.findByTestId('org-documents-table');
      expect(order()).toHaveLength(5);
      await userEvent.selectOptions(screen.getByTestId('org-documents-category-filter'), 'runbook');
      await waitFor(() => expect(order()).toHaveLength(25));
      expect(window.location.hash).not.toContain('documents.page=2');
    });

    it('a failed read offers to try again, and the answer then stands', async () => {
      orgFetch.mockImplementation(async () => json({ error: 'busy' }, 500));
      renderTab();
      const retry = await screen.findByTestId('org-documents-state-retry');
      orgFetch.mockImplementation(async () => json({ data: three }));
      await userEvent.click(retry);
      expect(await screen.findByTestId('org-documents-table')).toBeInTheDocument();
    });
  });
});

it('writes the size of a document in the language of the person', async () => {
  formatsIn('de-DE');
  orgFetch.mockResolvedValue(json({ data: [doc({ byteSize: 1_572_864 })] }));
  renderTab();
  expect(await screen.findAllByText('1,50 MB')).not.toHaveLength(0);
});
