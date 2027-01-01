// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { installAstroClientRouterStandIn } from '../../__tests__/astroClientRouterStandIn';
import '@/lib/i18n';
const api = vi.hoisted(() => ({ updateTrustDocuments: vi.fn() }));
vi.mock('@/lib/api/trustPage', () => api);
const lib = vi.hoisted(() => ({ listOrgDocuments: vi.fn() }));
vi.mock('@/lib/api/orgDocuments', () => lib);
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
    mount({ documents: [{ documentId: 'd-pol', title: 'Security policy', disclosureConfirmed: true }] });
    await screen.findByTestId('trust-doc-linked-d-pol');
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
    fireEvent.click(screen.getByTestId('trust-docs-save'));
    await waitFor(() => expect(api.updateTrustDocuments).toHaveBeenCalledWith(orgFetch, 'o1', [
      { documentId: 'd-a', visibility: 'public', disclosureConfirmed: true },
      { documentId: 'd-b', visibility: 'public', disclosureConfirmed: true },
    ]));
  });
  it('re-seeds the list when the server documents change', async () => {
    const { rerender } = render(<TrustDocumentsSection orgId="o1" orgFetch={orgFetch} canWrite documents={[]} onReload={vi.fn(async () => {})} />);
    await screen.findByTestId('trust-docs-linked-empty');
    rerender(<TrustDocumentsSection orgId="o1" orgFetch={orgFetch} canWrite documents={[sd('d-pol', 'Security policy', 0)]} onReload={vi.fn(async () => {})} />);
    expect(await screen.findByTestId('trust-doc-linked-d-pol')).toBeInTheDocument();
  });
  it('a saved gated link keeps its visibility: the select reads gated and Save sends gated (never flips it to public)', async () => {
    mount({ documents: [sd('d-pol', 'Security policy', 0, null, false, 'gated')] });
    const select = await screen.findByTestId('trust-doc-visibility-d-pol');
    expect(select).toHaveValue('gated');
    fireEvent.click(screen.getByTestId('trust-docs-save'));
    await waitFor(() => expect(api.updateTrustDocuments).toHaveBeenCalledWith(orgFetch, 'o1', [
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
    expect(screen.getByTestId('trust-docs-save')).not.toBeDisabled();
    expect(screen.queryByTestId('trust-doc-reconfirm-d-pol')).toBeNull();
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
  it('a stale revision maps to the reload message', async () => {
    api.updateTrustDocuments.mockResolvedValue(new Response(JSON.stringify({ error: 'x', code: 'REVISION_MISMATCH' }), { status: 409 }));
    mount({ documents: [sd('d-pol', 'Security policy', 0)], expectedRevision: 2 });
    fireEvent.click(await screen.findByTestId('trust-docs-save'));
    await waitFor(() => expect(api.updateTrustDocuments).toHaveBeenCalled());
    expect(await screen.findByTestId('trust-docs-error')).toHaveTextContent(/changed since you loaded it/);
  });
  it('a 409 shows the inline error and reloads the page state, so the retry carries the fresh revision (#9087)', async () => {
    api.updateTrustDocuments.mockResolvedValue(new Response(JSON.stringify({ error: 'x', code: 'REVISION_MISMATCH' }), { status: 409 }));
    const onReload = mount({ documents: [sd('d-pol', 'Security policy', 0)], expectedRevision: 2 });
    fireEvent.click(await screen.findByTestId('trust-docs-save'));
    expect(await screen.findByTestId('trust-docs-error')).toHaveTextContent(/changed since you loaded it/);
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
  });
  it('a reload after 409 keeps unsaved links when the saved list did not change (#9087)', async () => {
    api.updateTrustDocuments
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'x', code: 'REVISION_MISMATCH' }), { status: 409 }))
      .mockResolvedValue(ok());
    // The reload hands back a NEW array with the same saved content and a bumped revision (what the tab does).
    const props = { orgId: 'o1', orgFetch, canWrite: true };
    let rerenderSection: ReturnType<typeof render>['rerender'] | undefined;
    const onReload = vi.fn(async () => {
      rerenderSection?.(<TrustDocumentsSection {...props} documents={[sd('d-pol', 'Security policy', 0)]} onReload={onReload} expectedRevision={3} />);
    });
    ({ rerender: rerenderSection } = render(<TrustDocumentsSection {...props} documents={[sd('d-pol', 'Security policy', 0)]} onReload={onReload} expectedRevision={2} />));
    fireEvent.click(await screen.findByTestId('trust-doc-add-d-ev'));
    fireEvent.click(screen.getByTestId('trust-doc-disclosure-checkbox'));
    fireEvent.click(screen.getByTestId('trust-doc-disclosure-confirm'));
    await screen.findByTestId('trust-doc-linked-d-ev');
    fireEvent.click(screen.getByTestId('trust-docs-save'));
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    // The unsaved addition survived the re-render, and the retry carries the fresh revision.
    expect(screen.getByTestId('trust-doc-linked-d-ev')).toBeInTheDocument();
    expect(screen.getByTestId('trust-doc-linked-d-pol')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('trust-docs-save')).toBeEnabled());
    fireEvent.click(screen.getByTestId('trust-docs-save'));
    await waitFor(() => expect(api.updateTrustDocuments).toHaveBeenLastCalledWith(orgFetch, 'o1', [
      { documentId: 'd-pol', visibility: 'public', disclosureConfirmed: true },
      { documentId: 'd-ev', visibility: 'public', disclosureConfirmed: true },
    ], 3));
  });
  it('a DOCUMENT_UNAVAILABLE 422 does not reload (only a stale revision does)', async () => {
    api.updateTrustDocuments.mockResolvedValue(new Response(JSON.stringify({ error: 'x', code: 'DOCUMENT_UNAVAILABLE', details: { documentIds: ['d-pol'] } }), { status: 422 }));
    const onReload = mount({ documents: [sd('d-pol', 'Security policy', 0)], expectedRevision: 2 });
    fireEvent.click(await screen.findByTestId('trust-docs-save'));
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
