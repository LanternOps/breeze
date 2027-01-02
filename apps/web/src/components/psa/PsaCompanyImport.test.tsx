import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ORG_IMPORT_CAPABLE_PSA_PROVIDERS, PSA_PROVIDERS } from '@breeze/shared';
import PsaCompanyImport from './PsaCompanyImport';
import PsaConnectionList from './PsaConnectionList';
import { psaRow, psaRowAction } from './psaListTestKit';
import { useAuthStore } from '../../stores/auth';

const fetchWithAuthMock = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuthMock(...a),
}));

// runAction surfaces success/error toasts via showToast from ../shared/Toast.
const showToastMock = vi.fn();
vi.mock('../shared/Toast', () => ({
  showToast: (...a: unknown[]) => showToastMock(...a),
}));

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
}

const CONNECTION = { id: 'conn-1', name: 'Acme ConnectWise', provider: 'connectwise' as const };

const PREVIEW_ROWS = [
  { index: 0, organization: 'Acme', site: 'HQ', externalId: 'cw-1', annotation: 'create', slug: 'acme', organizationId: null },
  { index: 1, organization: 'Widget', externalId: 'cw-2', annotation: 'link-match', slug: null, organizationId: 'org-w' },
  { index: 2, organization: 'Old Co', externalId: 'cw-3', annotation: 'name-match', slug: null, organizationId: 'org-o', matchedOrganizationName: 'Old Co' },
];

async function fetchCompanies(body: unknown = { rows: PREVIEW_ROWS, truncated: false }) {
  fetchWithAuthMock.mockReturnValueOnce(jsonResponse(body));
  fireEvent.click(screen.getByTestId('psa-company-import-preview'));
  await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
});

describe('PsaCompanyImport provider capability gate', () => {
  it('excludes jira from the capable provider list', () => {
    expect(ORG_IMPORT_CAPABLE_PSA_PROVIDERS).not.toContain('jira');
    // Every implemented provider is an explicit capable/not-capable decision:
    // adding one to @breeze/shared without classifying it fails here.
    expect([...ORG_IMPORT_CAPABLE_PSA_PROVIDERS, 'jira'].sort()).toEqual([...PSA_PROVIDERS].sort());
  });

  it('renders nothing for an import-incapable provider', () => {
    const { container } = render(
      <PsaCompanyImport
        connection={{ id: 'c-jira', name: 'Jira Prod', provider: 'jira' }}
        onClose={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it('is a real dialog: named by its heading, closed by Escape', () => {
    const onClose = vi.fn();
    render(<PsaCompanyImport connection={CONNECTION} onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleName(/import/i);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders the modal for a capable provider', () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    expect(screen.getByTestId('psa-company-import-modal')).toBeInTheDocument();
  });

  it('offers the list action only for capable connections', async () => {
    render(
      <PsaConnectionList
        connections={[
          { id: 'c-jira', provider: 'jira', name: 'Jira Prod', status: 'active' },
          { id: 'c-cw', provider: 'connectwise', name: 'Acme CW', status: 'active' },
        ]}
        onEdit={vi.fn()}
        onImportCompanies={vi.fn()}
      />,
    );
    // Two rows rendered, but only the ConnectWise one gets the action.
    expect(psaRowAction(await psaRow('Jira Prod'), 'Edit')).not.toBeNull();
    expect(psaRowAction(await psaRow('Jira Prod'), 'Import companies')).toBeNull();
    expect(psaRowAction(await psaRow('Acme CW'), 'Import companies')).not.toBeNull();
  });

  it('renders no list action at all when the host passes no handler', async () => {
    render(
      <PsaConnectionList
        connections={[{ id: 'c-cw', provider: 'connectwise', name: 'Acme CW', status: 'active' }]}
      />,
    );
    const row = await psaRow('Acme CW');
    expect(psaRowAction(row, 'Import companies')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Actions for/ })).toBeNull();
  });
});

describe('PsaCompanyImport truncation warning', () => {
  it('shows the prominent warning when the company list was capped', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies({
      rows: PREVIEW_ROWS, truncated: true, truncationReason: 'cap',
      fetched: 1000, alreadyLinked: 0, malformed: 0, cap: 1000,
    });

    const warning = await screen.findByTestId('psa-company-import-truncated');
    expect(warning).toHaveAttribute('role', 'alert');
    // The copy must name the cap and say the import will be partial.
    expect(warning).toHaveTextContent('1000');
    expect(warning).toHaveTextContent(/limit/i);
    expect(warning).toHaveTextContent(/incomplete/i);
  });

  it('blames the SLOW PSA — not the cap — when a time budget cut the listing short', async () => {
    // The alarming bug this replaces: a 40-company tenant was told "only the
    // first 1000 were fetched", which is both false and frightening.
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies({
      rows: PREVIEW_ROWS, truncated: true, truncationReason: 'time-budget',
      fetched: 40, alreadyLinked: 0, malformed: 0, cap: 1000,
    });

    const warning = await screen.findByTestId('psa-company-import-truncated');
    expect(warning).toHaveTextContent(/too slowly/i);
    expect(warning).toHaveTextContent('40');
    expect(warning).toHaveTextContent(/incomplete/i);
    expect(warning).not.toHaveTextContent('1000');
  });

  it('blames the page count when the page guard stopped the walk', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies({
      rows: PREVIEW_ROWS, truncated: true, truncationReason: 'page-guard',
      fetched: 250, alreadyLinked: 0, malformed: 0, cap: 1000,
    });

    const warning = await screen.findByTestId('psa-company-import-truncated');
    expect(warning).toHaveTextContent(/pages/i);
    expect(warning).toHaveTextContent('250');
    expect(warning).not.toHaveTextContent('1000');
  });

  it('falls back to a reason-free wording when the API sends no reason', async () => {
    // An older API answers `{ rows, truncated }` only. The warning must still
    // be truthful rather than blank or invented.
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies({ rows: PREVIEW_ROWS, truncated: true });

    const warning = await screen.findByTestId('psa-company-import-truncated');
    expect(warning).toHaveTextContent('1000');
    expect(warning).toHaveTextContent(/incomplete/i);
    // fetched falls back to the row count rather than reading undefined.
    expect(warning).toHaveTextContent('3');
  });

  it('does not show the warning when the whole list was fetched', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies({ rows: PREVIEW_ROWS, truncated: false });

    await screen.findByTestId('psa-company-import-table');
    expect(screen.queryByTestId('psa-company-import-truncated')).toBeNull();
  });
});

describe('PsaCompanyImport listing counters', () => {
  it('reports already-imported companies reassuringly, without a truncation warning', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies({
      rows: PREVIEW_ROWS, truncated: false, truncationReason: null,
      fetched: 12, alreadyLinked: 9, malformed: 0, cap: 1000,
    });

    const note = await screen.findByTestId('psa-company-import-already-linked');
    expect(note).toHaveTextContent('9');
    expect(note).toHaveTextContent(/already been imported/i);
    // Reassurance, not an alarm.
    expect(note).not.toHaveAttribute('role', 'alert');
    expect(screen.queryByTestId('psa-company-import-truncated')).toBeNull();
    expect(screen.queryByTestId('psa-company-import-malformed')).toBeNull();
  });

  it('warns mildly about unreadable PSA records', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies({
      rows: PREVIEW_ROWS, truncated: false, truncationReason: null,
      fetched: 5, alreadyLinked: 0, malformed: 2, cap: 1000,
    });

    const note = await screen.findByTestId('psa-company-import-malformed');
    expect(note).toHaveTextContent('2');
    expect(note).toHaveTextContent(/could not be read/i);
    expect(screen.queryByTestId('psa-company-import-already-linked')).toBeNull();
  });

  it('uses the singular wording for a count of one', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies({
      rows: PREVIEW_ROWS, truncated: false, truncationReason: null,
      fetched: 4, alreadyLinked: 1, malformed: 1, cap: 1000,
    });

    expect(await screen.findByTestId('psa-company-import-already-linked'))
      .toHaveTextContent('1 company was skipped');
    expect(screen.getByTestId('psa-company-import-malformed'))
      .toHaveTextContent('1 record could not be read');
  });

  it('stays silent when nothing was skipped', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies({
      rows: PREVIEW_ROWS, truncated: false, truncationReason: null,
      fetched: 3, alreadyLinked: 0, malformed: 0, cap: 1000,
    });

    await screen.findByTestId('psa-company-import-table');
    expect(screen.queryByTestId('psa-company-import-already-linked')).toBeNull();
    expect(screen.queryByTestId('psa-company-import-malformed')).toBeNull();
  });
});

describe('PsaCompanyImport already-linked match guard', () => {
  const ROWS_WITH_COLLISION = [
    ...PREVIEW_ROWS,
    {
      index: 3, organization: 'Contoso Ltd', externalId: 'cw-77', annotation: 'name-match',
      slug: null, organizationId: 'org-contoso', matchedOrganizationName: 'Contoso',
      matchedOrganizationLinkedToSystem: true,
    },
  ];

  it('refuses to offer the confirmation and says why', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies({ rows: ROWS_WITH_COLLISION, truncated: false });
    await screen.findByTestId('psa-company-import-table');

    expect(screen.getByTestId('psa-company-import-select-3')).toBeDisabled();
    expect(screen.getByTestId('psa-company-import-select-3')).not.toBeChecked();
    expect(screen.getByTestId('psa-company-import-already-linked-3'))
      .toHaveTextContent(/Contoso.*already linked/i);
  });

  it('never commits an acknowledgement for it', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies({ rows: ROWS_WITH_COLLISION, truncated: false });
    await screen.findByTestId('psa-company-import-table');

    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({
      imported: [], updated: [], skipped: [], errors: [],
    }));
    fireEvent.click(screen.getByTestId('psa-company-import-submit'));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));
    const body = JSON.parse((fetchWithAuthMock.mock.calls[1]![1] as RequestInit).body as string);
    // Only the two default-selected rows travel; the collision is not among them.
    expect(body.rows.map((r: { organization: string }) => r.organization)).toEqual(['Acme', 'Widget']);
  });
});

describe('PsaCompanyImport preview → commit', () => {
  it('POSTs an EMPTY preview body to the connection-scoped route', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies();

    const call = fetchWithAuthMock.mock.calls[0]!;
    expect(call[0]).toBe('/psa/connections/conn-1/import/preview');
    const init = call[1] as RequestInit;
    expect(init.method).toBe('POST');
    // The connection id in the path is the whole input — the client picks
    // neither the companies nor the cap.
    expect(JSON.parse(init.body as string)).toEqual({});
  });

  it('renders the shared preview table with the default selection', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies();

    await screen.findByTestId('psa-company-import-table');
    expect(screen.getByTestId('psa-company-import-badge-0')).toHaveTextContent('New');
    expect(screen.getByTestId('psa-company-import-select-0')).toBeChecked();
    expect(screen.getByTestId('psa-company-import-select-1')).toBeChecked();
    // name-match must be acknowledged deliberately.
    expect(screen.getByTestId('psa-company-import-select-2')).not.toBeChecked();
  });

  it('commits the acknowledged rows WITHOUT externalSystem (the server forces it)', async () => {
    const onImported = vi.fn();
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} onImported={onImported} />);
    await fetchCompanies();
    await screen.findByTestId('psa-company-import-table');

    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({
      imported: [{ index: 0, organization: 'Acme', organizationId: 'org-a' }],
      updated: [],
      skipped: [{ index: 1, organization: 'Widget', reason: 'already_linked' }],
      errors: [],
    }));
    fireEvent.click(screen.getByTestId('psa-company-import-submit'));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));
    const call = fetchWithAuthMock.mock.calls[1]!;
    expect(call[0]).toBe('/psa/connections/conn-1/import');
    const body = JSON.parse((call[1] as RequestInit).body as string);
    expect(body.mode).toBe('skip');
    expect(body.rows).toEqual([
      { organization: 'Acme', site: 'HQ', externalId: 'cw-1', expectedAnnotation: 'create' },
      { organization: 'Widget', externalId: 'cw-2', expectedAnnotation: 'link-match', expectedOrganizationId: 'org-w' },
    ]);
    for (const row of body.rows) {
      expect(row).not.toHaveProperty('externalSystem');
    }

    await waitFor(() => expect(onImported).toHaveBeenCalled());
  });

  it('sends reactivate:true only when a soft-deleted match is ticked', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies({
      rows: [
        { index: 0, organization: 'Dead Co', externalId: 'cw-9', annotation: 'matched-soft-deleted', slug: null, organizationId: 'org-dead' },
      ],
      truncated: false,
    });
    await screen.findByTestId('psa-company-import-table');

    expect(screen.getByTestId('psa-company-import-select-0')).not.toBeChecked();
    fireEvent.click(screen.getByTestId('psa-company-import-select-0'));

    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({
      imported: [], updated: [{ index: 0, organization: 'Dead Co', organizationId: 'org-dead' }], skipped: [], errors: [],
    }));
    fireEvent.click(screen.getByTestId('psa-company-import-submit'));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));
    const body = JSON.parse((fetchWithAuthMock.mock.calls[1]![1] as RequestInit).body as string);
    expect(body.rows).toEqual([
      {
        organization: 'Dead Co',
        externalId: 'cw-9',
        expectedAnnotation: 'matched-soft-deleted',
        expectedOrganizationId: 'org-dead',
        reactivate: true,
      },
    ]);
  });

  it('switches the commit to update mode', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies();
    await screen.findByTestId('psa-company-import-table');

    fireEvent.change(screen.getByTestId('psa-company-import-mode'), { target: { value: 'update' } });
    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ imported: [], updated: [], skipped: [], errors: [] }));
    fireEvent.click(screen.getByTestId('psa-company-import-submit'));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));
    const body = JSON.parse((fetchWithAuthMock.mock.calls[1]![1] as RequestInit).body as string);
    expect(body.mode).toBe('update');
  });

  it('renders an empty-state instead of a table when the PSA has no companies', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies({ rows: [], truncated: false });

    expect(await screen.findByTestId('psa-company-import-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('psa-company-import-table')).toBeNull();
  });
});

describe('PsaCompanyImport outcome', () => {
  const company = (index: number, extra: object = {}) => ({ index, organization: `Company ${index}`, organizationId: `org-${index}`, ...extra });
  const skipped = (...indexes: number[]) => indexes.map((index) => company(index, { reason: 'already_linked' }));
  const failed = (...indexes: number[]) => indexes.map((index) => company(index, { error: 'boom' }));

  it.each([
    ['nothing imported, all left out', { skipped: skipped(0, 1, 2) }, 'warning', 'Nothing was imported: 3 skipped.'],
    ['nothing imported, some left out and some failed', { skipped: skipped(0), errors: failed(1) }, 'warning', 'Nothing was imported: 1 skipped, 1 failed.'],
    ['an empty answer', {}, 'warning', 'Nothing was imported.'],
    ['some imported and some left out', { imported: [company(0)], skipped: skipped(1, 2) }, 'warning', '1 imported, 2 skipped.'],
    ['some imported and some failed', { imported: [company(0)], errors: failed(1) }, 'warning', '1 imported, 1 failed.'],
    ['some updated and some left out', { updated: [company(0)], skipped: skipped(1) }, 'warning', '0 imported, 1 updated, 1 skipped.'],
    ['everything imported', { imported: [company(0), company(1)] }, 'success', '2 imported.'],
    ['everything updated', { updated: [company(0), company(1)] }, 'success', '0 imported, 2 updated.'],
  ])('%s', async (_case, answer, type, message) => {
    const onImported = vi.fn();
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} onImported={onImported} />);
    await fetchCompanies();
    await screen.findByTestId('psa-company-import-table');
    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ imported: [], updated: [], skipped: [], errors: [], ...answer }));
    fireEvent.click(screen.getByTestId('psa-company-import-submit'));

    // The line in the window stays after the toast is gone, and says the same.
    expect((await screen.findByTestId('psa-company-import-summary')).textContent).toBe(message);
    expect(showToastMock.mock.calls).toEqual([[{ type, message }]]);
    const wrote = 'imported' in answer || 'updated' in answer;
    expect(onImported).toHaveBeenCalledTimes(wrote ? 1 : 0);
  });
});

describe('PsaCompanyImport failure surfacing', () => {
  it('toasts an error when the preview request fails', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    // A PSA that errors mid-listing surfaces as a 502 from the route.
    fetchWithAuthMock.mockReturnValueOnce(
      jsonResponse({ error: 'PSA returned an error while listing companies' }, 502),
    );
    fireEvent.click(screen.getByTestId('psa-company-import-preview'));

    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })),
    );
    expect(screen.queryByTestId('psa-company-import-table')).toBeNull();
  });

  it('warns that nothing was imported and lists failures when every row fails', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies();
    await screen.findByTestId('psa-company-import-table');

    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({
      imported: [], updated: [], skipped: [],
      errors: [
        { index: 0, organization: 'Acme', error: 'boom' },
        { index: 1, organization: 'Widget', error: 'kaput' },
      ],
    }));
    fireEvent.click(screen.getByTestId('psa-company-import-submit'));

    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith({ type: 'warning', message: 'Nothing was imported: 2 failed.' }),
    );
    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('psa-company-import-failure-0')).toHaveTextContent('boom');
    expect(screen.getByTestId('psa-company-import-failure-1')).toHaveTextContent('kaput');
  });

  it('toasts a warning on partial success', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies();
    await screen.findByTestId('psa-company-import-table');

    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({
      imported: [{ index: 0, organization: 'Acme', organizationId: 'org-a' }],
      updated: [], skipped: [],
      errors: [{ index: 1, organization: 'Widget', error: 'boom' }],
    }));
    fireEvent.click(screen.getByTestId('psa-company-import-submit'));

    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })),
    );
  });

  it('surfaces a failed commit request through runAction', async () => {
    render(<PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} />);
    await fetchCompanies();
    await screen.findByTestId('psa-company-import-table');

    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ error: 'rate limited' }, 429));
    fireEvent.click(screen.getByTestId('psa-company-import-submit'));

    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })),
    );
    // The preview stays on screen so the acknowledged selection is not lost.
    expect(screen.getByTestId('psa-company-import-table')).toBeInTheDocument();
  });

  it('leaves a 401 to the auth redirect instead of toasting', async () => {
    const onUnauthorized = vi.fn();
    render(
      <PsaCompanyImport connection={CONNECTION} onClose={vi.fn()} onUnauthorized={onUnauthorized} />,
    );
    fetchWithAuthMock.mockReturnValueOnce(jsonResponse({ error: 'unauthorized' }, 401));
    fireEvent.click(screen.getByTestId('psa-company-import-preview'));

    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
    expect(showToastMock).not.toHaveBeenCalled();
  });
});

describe('PsaCompanyImport modal chrome', () => {
  it('calls onClose from the close button', () => {
    const onClose = vi.fn();
    render(<PsaCompanyImport connection={CONNECTION} onClose={onClose} />);
    fireEvent.click(screen.getByTestId('psa-company-import-close'));
    expect(onClose).toHaveBeenCalled();
  });
});
