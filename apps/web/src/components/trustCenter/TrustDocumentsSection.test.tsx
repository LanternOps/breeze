// @vitest-environment jsdom
import { afterAll, describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { installAstroClientRouterStandIn } from '../../__tests__/astroClientRouterStandIn';
import '@/lib/i18n';
const api = vi.hoisted(() => ({ updateTrustDocuments: vi.fn(), getTrustPage: vi.fn() }));
const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('@/components/shared/Toast', () => toast);
vi.mock('@/lib/api/trustPage', () => api);
const lib = vi.hoisted(() => ({ listOrgDocuments: vi.fn() }));
vi.mock('@/lib/api/orgDocuments', () => lib);
const viewer = vi.hoisted(() => ({ permissions: [{ resource: '*', action: '*' }] as Array<{ resource: string; action: string }> | undefined }));
vi.mock('@/lib/permissions', async (orig) => {
  const real = await orig<typeof import('@/lib/permissions')>();
  return {
    ...real,
    usePermissions: () => ({
      permissions: viewer.permissions,
      can: (r: never, a: never) => real.hasPermission(viewer.permissions as never, r, a),
    }),
  };
});
import TrustDocumentsSection from './TrustDocumentsSection';

const doc = (id: string, title: string, category: string, superseded: string | null = null) => ({ id, title, category, contentType: 'application/pdf', byteSize: 2048, supersededByDocumentId: superseded, createdAt: '2026-10-01T00:00:00Z' });
const sd = (documentId: string, title: string, sortOrder: number, supersededByDocumentId: string | null = null, deleted = false, visibility: 'public' | 'gated' = 'public') => ({
  documentId, visibility, disclosureConfirmedAt: '2026-10-01T00:00:00Z', sortOrder, title, category: 'policy',
  contentType: 'application/pdf', byteSize: 1, supersededByDocumentId, deleted,
});
const orgFetch = vi.fn() as never;
const ok = () => new Response(JSON.stringify({ data: { documents: [], publicationRevision: 4 } }), { status: 200 });
const mount = (props: Record<string, unknown> = {}) => {
  const onReload = vi.fn(async () => {});
  render(<TrustDocumentsSection orgId="o1" orgFetch={orgFetch} canWrite documents={[]} onReload={onReload} {...props} />);
  return onReload;
};

describe('TrustDocumentsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    viewer.permissions = [{ resource: '*', action: '*' }];
    api.updateTrustDocuments.mockResolvedValue(ok());
    lib.listOrgDocuments.mockResolvedValue([doc('d-ev', 'Evidence pack', 'evidence'), doc('d-pol', 'Security policy', 'policy'), doc('d-run', 'Runbook', 'runbook')]);
  });
  it('lists policy/report/evidence before other categories', async () => {
    mount();
    await screen.findByTestId('trust-doc-lib-d-pol');
    const ids = screen.getAllByTestId(/^trust-doc-lib-/).map((e) => e.getAttribute('data-testid'));
    expect(ids).toEqual(['trust-doc-lib-d-pol', 'trust-doc-lib-d-ev', 'trust-doc-lib-d-run']);
    expect(lib.listOrgDocuments).toHaveBeenCalledWith(orgFetch, 'o1', { includeSuperseded: false });
  });
  it('adding a document requires the disclosure confirmation, and Save sends order + disclosureConfirmed', async () => {
    const onReload = mount();
    fireEvent.click(await screen.findByTestId('trust-doc-add-d-pol'));
    const confirm = screen.getByTestId('trust-doc-disclosure-confirm');
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByTestId('trust-doc-linked-d-pol')).toBeNull();
    fireEvent.click(screen.getByTestId('trust-doc-disclosure-checkbox'));
    expect(confirm).toHaveAttribute('aria-disabled', 'false');
    fireEvent.click(confirm);
    fireEvent.click(await screen.findByTestId('trust-doc-add-d-ev'));
    fireEvent.click(screen.getByTestId('trust-doc-disclosure-checkbox'));
    fireEvent.click(screen.getByTestId('trust-doc-disclosure-confirm'));
    await screen.findByTestId('trust-doc-linked-d-ev');
    fireEvent.click(screen.getByTestId('trust-doc-up-d-ev'));
    fireEvent.click(screen.getByTestId('trust-docs-save'));
    await waitFor(() => expect(api.updateTrustDocuments).toHaveBeenCalledWith(orgFetch, 'o1', [
      { documentId: 'd-ev', visibility: 'public', disclosureConfirmed: true },
      { documentId: 'd-pol', visibility: 'public', disclosureConfirmed: true },
    ]));
    await waitFor(() => expect(onReload).toHaveBeenCalled());
  });
  it('warns on a linked document that has been superseded or is missing', async () => {
    mount({ documents: [
      sd('d-old', 'Old policy', 0, 'd-new'),
      sd('d-gone', 'Gone doc', 1, null, true),
    ] });
    lib.listOrgDocuments.mockResolvedValue([doc('d-new', 'New policy', 'policy')]);
    // library loads after mount; superseded rows are excluded by the API, so both read as unavailable
    expect(await screen.findAllByText(/Superseded — relink the newer version/)).toHaveLength(2);
  });
  it('maps DOCUMENT_UNAVAILABLE to a message naming the document', async () => {
    api.updateTrustDocuments.mockResolvedValue(new Response(JSON.stringify({ error: 'x', code: 'DOCUMENT_UNAVAILABLE', details: { documentIds: ['d-pol'] } }), { status: 422 }));
    mount({ documents: [sd('d-pol', 'Security policy', 0), sd('d-run', 'Runbook', 1)] });
    await screen.findByTestId('trust-doc-linked-d-pol');
    fireEvent.click(screen.getByTestId('trust-doc-down-d-pol'));
    fireEvent.click(screen.getByTestId('trust-docs-save'));
    await waitFor(() => expect(api.updateTrustDocuments).toHaveBeenCalled());
    expect(await screen.findByTestId('trust-docs-error')).toHaveTextContent('Security policy');
  });
  it('renders server links in sortOrder with the warning on the superseded one, and Save sends ALL of them', async () => {
    lib.listOrgDocuments.mockResolvedValue([doc('d-b', 'Second', 'policy')]);
    mount({ documents: [sd('d-b', 'Second', 1), sd('d-a', 'First', 0, 'd-new')] });
    await screen.findByTestId('trust-docs-library-empty');
    const rows = (await screen.findAllByTestId(/^trust-doc-linked-/)).map((e) => e.getAttribute('data-testid'));
    expect(rows).toEqual(['trust-doc-linked-d-a', 'trust-doc-linked-d-b']);
    expect(screen.getByTestId('trust-doc-superseded-d-a')).toBeInTheDocument();
    expect(screen.queryByTestId('trust-doc-superseded-d-b')).toBeNull();
    fireEvent.click(screen.getByTestId('trust-doc-down-d-a'));
    fireEvent.click(screen.getByTestId('trust-docs-save'));
    await waitFor(() => expect(api.updateTrustDocuments).toHaveBeenCalledWith(orgFetch, 'o1', [
      { documentId: 'd-b', visibility: 'public', disclosureConfirmed: true },
      { documentId: 'd-a', visibility: 'public', disclosureConfirmed: true },
    ]));
  });
  it('re-seeds the list when the server documents change', async () => {
    const { rerender } = render(<TrustDocumentsSection orgId="o1" orgFetch={orgFetch} canWrite documents={[]} onReload={vi.fn(async () => {})} />);
    await screen.findByTestId('trust-docs-linked-empty');
    rerender(<TrustDocumentsSection orgId="o1" orgFetch={orgFetch} canWrite documents={[sd('d-pol', 'Security policy', 0)]} onReload={vi.fn(async () => {})} />);
    expect(await screen.findByTestId('trust-doc-linked-d-pol')).toBeInTheDocument();
  });
  it('a saved gated link keeps its visibility: the select reads gated and Save sends gated (never flips it to public)', async () => {
    mount({ documents: [sd('d-pol', 'Security policy', 0, null, false, 'gated'), sd('d-run', 'Runbook', 1)] });
    const select = await screen.findByTestId('trust-doc-visibility-d-pol');
    expect(select).toHaveValue('gated');
    fireEvent.click(screen.getByTestId('trust-doc-down-d-pol'));
    fireEvent.click(screen.getByTestId('trust-docs-save'));
    await waitFor(() => expect(api.updateTrustDocuments).toHaveBeenCalledWith(orgFetch, 'o1', [
      { documentId: 'd-run', visibility: 'public', disclosureConfirmed: true },
      { documentId: 'd-pol', visibility: 'gated', disclosureConfirmed: true },
    ]));
  });
  it('switching to gated without confirming disables Save; confirming with the gated copy re-enables it', async () => {
    mount({ documents: [sd('d-pol', 'Security policy', 0)], expectedRevision: 7 });
    fireEvent.change(await screen.findByTestId('trust-doc-visibility-d-pol'), { target: { value: 'gated' } });
    expect(screen.getByTestId('trust-docs-save')).toBeDisabled();
    expect(screen.getByTestId('trust-docs-reconfirm-needed')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('trust-doc-reconfirm-d-pol'));
    expect(screen.getByText(/approved for release to approved requesters/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('trust-doc-disclosure-checkbox'));
    fireEvent.click(screen.getByTestId('trust-doc-disclosure-confirm'));
    expect(screen.getByTestId('trust-docs-save')).not.toBeDisabled();
    fireEvent.click(screen.getByTestId('trust-docs-save'));
    await waitFor(() => expect(api.updateTrustDocuments).toHaveBeenCalledWith(orgFetch, 'o1', [
      { documentId: 'd-pol', visibility: 'gated', disclosureConfirmed: true },
    ], 7));
  });
  it('switching back to the saved visibility needs no new confirmation', async () => {
    mount({ documents: [sd('d-pol', 'Security policy', 0)] });
    const select = await screen.findByTestId('trust-doc-visibility-d-pol');
    fireEvent.change(select, { target: { value: 'gated' } });
    expect(screen.getByTestId('trust-docs-save')).toBeDisabled();
    fireEvent.change(select, { target: { value: 'public' } });
    expect(screen.queryByTestId('trust-doc-reconfirm-d-pol')).toBeNull();
    expect(screen.queryByTestId('trust-docs-reconfirm-needed')).toBeNull();
  });
  it('adding a document as "Available on request" uses the gated disclosure copy', async () => {
    mount();
    fireEvent.click(await screen.findByTestId('trust-doc-add-d-pol'));
    fireEvent.change(screen.getByTestId('trust-doc-add-visibility'), { target: { value: 'gated' } });
    expect(screen.getByText(/approved for release to approved requesters/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('trust-doc-disclosure-checkbox'));
    fireEvent.click(screen.getByTestId('trust-doc-disclosure-confirm'));
    expect(await screen.findByTestId('trust-doc-visibility-d-pol')).toHaveValue('gated');
  });
  describe('a list changed elsewhere is not written over', () => {
    const stale = () => new Response(JSON.stringify({ error: 'x', code: 'REVISION_MISMATCH' }), { status: 409 });
    const pol = sd('d-pol', 'Security policy', 0);
    const fresh = (documents: unknown[], publicationRevision = 3) => ({ page: { publicationRevision }, documents });
    const addEvidence = async () => {
      fireEvent.click(await screen.findByTestId('trust-doc-add-d-ev'));
      fireEvent.click(screen.getByTestId('trust-doc-disclosure-checkbox'));
      fireEvent.click(screen.getByTestId('trust-doc-disclosure-confirm'));
      await screen.findByTestId('trust-doc-linked-d-ev');
    };
    const save = () => fireEvent.click(screen.getByTestId('trust-docs-save'));

    it('a 409 for a change to something else sends the own list again with the fresh revision (#9087)', async () => {
      api.updateTrustDocuments.mockResolvedValueOnce(stale()).mockResolvedValue(ok());
      api.getTrustPage.mockResolvedValue(fresh([pol]));
      const onReload = mount({ documents: [pol], expectedRevision: 2 });
      await addEvidence();
      save();
      await waitFor(() => expect(api.updateTrustDocuments).toHaveBeenLastCalledWith(orgFetch, 'o1', [
        { documentId: 'd-pol', visibility: 'public', disclosureConfirmed: true },
        { documentId: 'd-ev', visibility: 'public', disclosureConfirmed: true },
      ], 3));
      await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    });

    it('a reload that brings a changed list keeps the unsaved link and asks, instead of dropping it', async () => {
      const el = (documents: unknown[], rev: number) => <TrustDocumentsSection orgId="o1" orgFetch={orgFetch} canWrite documents={documents as never} onReload={async () => {}} expectedRevision={rev} />;
      const { rerender } = render(el([pol], 2));
      await addEvidence();
      rerender(el([pol, sd('d-run', 'Runbook', 1)], 3));
      expect(screen.getByTestId('trust-doc-linked-d-ev')).toBeInTheDocument();
      expect(screen.getByTestId('trust-docs-conflict-saved')).toHaveTextContent('Runbook');
      expect(screen.getByTestId('trust-docs-conflict-own')).toHaveTextContent('Evidence pack');
      expect(screen.getByTestId('trust-docs-save')).toBeDisabled();
    });

    it('"keep mine" asks for a new disclosure confirmation where the saved visibility is another one now', async () => {
      api.updateTrustDocuments.mockResolvedValueOnce(stale()).mockResolvedValue(ok());
      api.getTrustPage.mockResolvedValue(fresh([sd('d-pol', 'Security policy', 0, null, false, 'gated')]));
      mount({ documents: [pol], expectedRevision: 2 });
      await addEvidence();
      save();
      await waitFor(() => expect(screen.getByTestId('trust-docs-conflict-keep')).toBeEnabled());
      fireEvent.click(screen.getByTestId('trust-docs-conflict-keep'));
      // Public again is a new decision; the link added here was confirmed here.
      expect(screen.getByTestId('trust-doc-reconfirm-d-pol')).toBeInTheDocument();
      expect(screen.queryByTestId('trust-doc-reconfirm-d-ev')).toBeNull();
      expect(screen.getByTestId('trust-docs-save')).toBeDisabled();
      expect(api.updateTrustDocuments).toHaveBeenCalledTimes(1);
    });

    it('an untouched list has nothing to save', async () => {
      mount({ documents: [pol], expectedRevision: 2 });
      expect(await screen.findByTestId('trust-docs-save')).toBeDisabled();
    });

    it('after gated was saved, public is a new decision, also when the list was edited while the save ran', async () => {
      let release: (r: Response) => void = () => {};
      api.updateTrustDocuments.mockReturnValueOnce(new Promise<Response>((r) => { release = r; }));
      mount({ documents: [pol, sd('d-run', 'Runbook', 1)], expectedRevision: 2 });
      fireEvent.change(await screen.findByTestId('trust-doc-visibility-d-pol'), { target: { value: 'gated' } });
      fireEvent.click(screen.getByTestId('trust-doc-reconfirm-d-pol'));
      fireEvent.click(screen.getByTestId('trust-doc-disclosure-checkbox'));
      fireEvent.click(screen.getByTestId('trust-doc-disclosure-confirm'));
      save();
      fireEvent.click(screen.getByTestId('trust-doc-down-d-pol'));
      release(new Response(JSON.stringify({ data: { documents: [], publicationRevision: 3 } }), { status: 200 }));
      await waitFor(() => expect(screen.getByTestId('trust-docs-save')).toBeEnabled());
      fireEvent.change(screen.getByTestId('trust-doc-visibility-d-pol'), { target: { value: 'public' } });
      expect(screen.getByTestId('trust-doc-reconfirm-d-pol')).toBeInTheDocument();
    });

    /** Saved as gated; public confirmed here and sent, with `meanwhile` done while that save runs. */
    const publicSavedWhile = async (meanwhile: () => void) => {
      let release: (r: Response) => void = () => {};
      api.updateTrustDocuments.mockReturnValueOnce(new Promise<Response>((r) => { release = r; }));
      const gated = sd('d-pol', 'Security policy', 0, null, false, 'gated');
      const run = sd('d-run', 'Runbook', 1);
      mount({ documents: [gated, run], expectedRevision: 2 });
      fireEvent.change(await screen.findByTestId('trust-doc-visibility-d-pol'), { target: { value: 'public' } });
      fireEvent.click(screen.getByTestId('trust-doc-reconfirm-d-pol'));
      fireEvent.click(screen.getByTestId('trust-doc-disclosure-checkbox'));
      fireEvent.click(screen.getByTestId('trust-doc-disclosure-confirm'));
      save();
      meanwhile();
      release(new Response(JSON.stringify({ data: { documents: [], publicationRevision: 3 } }), { status: 200 }));
      await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
      return { gated, run };
    };

    it('"keep mine" does not reuse a confirmation that an earlier save already spent', async () => {
      const { gated, run } = await publicSavedWhile(() => fireEvent.click(screen.getByTestId('trust-doc-down-d-pol')));
      await waitFor(() => expect(screen.getByTestId('trust-docs-save')).toBeEnabled());
      api.updateTrustDocuments.mockResolvedValueOnce(stale());
      api.getTrustPage.mockResolvedValue(fresh([gated, run], 4));
      save();
      await waitFor(() => expect(screen.getByTestId('trust-docs-conflict-keep')).toBeEnabled());
      fireEvent.click(screen.getByTestId('trust-docs-conflict-keep'));
      expect(screen.getByTestId('trust-doc-visibility-d-pol')).toHaveValue('public');
      expect(screen.getByTestId('trust-doc-reconfirm-d-pol')).toBeInTheDocument();
      expect(screen.getByTestId('trust-docs-save')).toBeDisabled();
      save();
      expect(api.updateTrustDocuments).toHaveBeenCalledTimes(2);
    });

    it('back to gated while public is being saved is a new decision once public is saved', async () => {
      await publicSavedWhile(() => fireEvent.change(screen.getByTestId('trust-doc-visibility-d-pol'), { target: { value: 'gated' } }));
      expect(await screen.findByTestId('trust-doc-reconfirm-d-pol')).toBeInTheDocument();
      expect(screen.getByTestId('trust-docs-save')).toBeDisabled();
    });

    it('says so when the page cannot be read again, and keeps the list', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      api.updateTrustDocuments.mockResolvedValue(stale());
      api.getTrustPage.mockRejectedValue(new Error('offline'));
      mount({ documents: [pol], expectedRevision: 2 });
      await addEvidence();
      save();
      await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('could not be read again') })));
      expect(screen.getByTestId('trust-doc-linked-d-ev')).toBeInTheDocument();
      err.mockRestore();
    });
  });
  it('a DOCUMENT_UNAVAILABLE 422 does not reload (only a stale revision does)', async () => {
    api.updateTrustDocuments.mockResolvedValue(new Response(JSON.stringify({ error: 'x', code: 'DOCUMENT_UNAVAILABLE', details: { documentIds: ['d-pol'] } }), { status: 422 }));
    const onReload = mount({ documents: [sd('d-pol', 'Security policy', 0), sd('d-run', 'Runbook', 1)], expectedRevision: 2 });
    fireEvent.click(await screen.findByTestId('trust-doc-down-d-pol'));
    fireEvent.click(screen.getByTestId('trust-docs-save'));
    expect(await screen.findByTestId('trust-docs-error')).toBeInTheDocument();
    expect(onReload).not.toHaveBeenCalled();
  });
  it('removes a linked document and disables controls without write', async () => {
    mount({ canWrite: false, documents: [{ documentId: 'd-pol', title: 'Security policy', disclosureConfirmed: true }] });
    expect(await screen.findByTestId('trust-docs-save')).toBeDisabled();
    expect(screen.getByTestId('trust-doc-remove-d-pol')).toBeDisabled();
    expect(await screen.findByTestId('trust-doc-add-d-ev')).toBeDisabled();
  });
});

async function expectHashLinkClick(testId: string, expected: string) {
  const router = installAstroClientRouterStandIn();
  window.location.hash = '';
  try {
    const changed = new Promise<void>((resolve) => {
      window.addEventListener('hashchange', (e) => {
        if ((e as HashChangeEvent).newURL.endsWith(expected)) resolve();
      });
    });
    await userEvent.click(screen.getByTestId(testId));
    expect(window.location.hash).toBe(expected);
    await expect(changed).resolves.toBeUndefined();
  } finally {
    router.uninstall();
    window.location.hash = '';
  }
}

describe('TrustDocumentsSection upload link', () => {
  it('click sets #documents and fires hashchange under the Astro router', async () => {
    lib.listOrgDocuments.mockResolvedValue([]);
    mount();
    await screen.findByTestId('trust-docs-upload-link');
    await expectHashLinkClick('trust-docs-upload-link', '#documents');
  });
});

describe('TrustDocumentsSection on a small screen', () => {
  it('has no grid that grows with a long title', async () => {
    lib.listOrgDocuments.mockResolvedValue([doc('d-pol', 'Security policy', 'policy')]);
    mount();
    await screen.findByTestId('trust-doc-lib-d-pol');
    // Without a column of its own below the breakpoint a grid is as wide as its longest line (#14905).
    const open = [...document.querySelectorAll('[class*="grid-cols-"]')].filter(
      (grid) => !/(^| )grid-cols-/.test(grid.className),
    );
    expect(open.map((grid) => grid.className)).toEqual([]);
  });
  it('lets Confirm go to a second line beside the move buttons', async () => {
    mount({ documents: [sd('d-pol', 'Security policy', 0)] });
    await userEvent.selectOptions(await screen.findByTestId('trust-doc-visibility-d-pol'), 'gated');
    expect(screen.getByTestId('trust-doc-reconfirm-d-pol').parentElement).toHaveClass('flex-wrap');
  });
});

describe('TrustDocumentsSection and the permissions of the document library', () => {
  const may = (...grants: string[]) => {
    viewer.permissions = grants.map((g) => ({ resource: g.split(':')[0]!, action: g.split(':')[1]! }));
  };
  const LINKED = [sd('d-pol', 'Security policy', 0)];
  beforeEach(() => {
    vi.clearAllMocks();
    lib.listOrgDocuments.mockResolvedValue([doc('d-ev', 'Evidence pack', 'evidence')]);
  });
  afterAll(() => { viewer.permissions = [{ resource: '*', action: '*' }]; });

  it('without documents:read asks for no library and shows none; what is published stays to read', async () => {
    may('organizations:read');
    mount({ canWrite: false, documents: LINKED });
    await act(async () => {});
    expect(lib.listOrgDocuments).not.toHaveBeenCalled();
    expect(screen.queryByTestId('trust-docs-library')).toBeNull();
    expect(screen.queryByTestId('trust-docs-upload-link')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('trust-doc-linked-d-pol')).toHaveTextContent('Security policy');
    expect(screen.queryByTestId('trust-doc-superseded-d-pol')).toBeNull();
  });

  it('with documents:read shows the library, and the way to upload only with documents:write', async () => {
    may('organizations:read', 'documents:read');
    const { unmount } = render(<TrustDocumentsSection orgId="o1" orgFetch={orgFetch} canWrite={false} documents={LINKED} onReload={vi.fn()} />);
    expect(await screen.findByTestId('trust-doc-lib-d-ev')).toBeInTheDocument();
    expect(screen.getByTestId('trust-docs-library')).toBeInTheDocument();
    expect(screen.queryByTestId('trust-docs-upload-link')).toBeNull();
    unmount();
    may('organizations:read', 'documents:read', 'documents:write');
    mount({ documents: LINKED });
    expect(await screen.findByTestId('trust-docs-upload-link')).toBeInTheDocument();
  });

  it('asks for the library once the permissions are known, and not before', async () => {
    viewer.permissions = undefined;
    const ui = () => <TrustDocumentsSection orgId="o1" orgFetch={orgFetch} canWrite documents={LINKED} onReload={vi.fn()} />;
    const { rerender } = render(ui());
    expect(lib.listOrgDocuments).not.toHaveBeenCalled();
    expect(screen.queryByTestId('trust-docs-library')).toBeNull();
    may('documents:read');
    rerender(ui());
    expect(await screen.findByTestId('trust-doc-lib-d-ev')).toBeInTheDocument();
    expect(lib.listOrgDocuments).toHaveBeenCalledTimes(1);
  });
});
