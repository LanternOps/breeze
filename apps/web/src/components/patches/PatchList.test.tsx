import { useMemo, type ComponentProps } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

import PatchList, { type Patch } from './PatchList';
import { catalogPage } from './patchCatalogTestKit';
import { usePatchListView, type PatchCatalog } from './usePatchCatalog';
import { encodeListFilter } from '../shared/list/useListHashState';

// The list keeps its filter, sort and page in the address.
beforeEach(() => window.history.replaceState({}, '', '/patches#patches'));
const linkWith = (field: string, value: string) => window.history.replaceState({}, '', `/patches#patches&patches.filters=${encodeListFilter({ operator: 'AND', conditions: [{ field, operator: 'equals', value }] })}`);

/** The list over the catalog `patches`, with the server's part of it done at once. */
function List({ patches, ...props }: { patches: Patch[] } & Omit<ComponentProps<typeof PatchList>, 'catalog' | 'view'>) {
  const view = usePatchListView();
  const { search, held, page, pageSize, sortKey: sortBy, sortDir } = view;
  const filter = held ? null : view.filter;
  const query = { search, filter, sortBy, sortDir };
  const answer = useMemo(
    () => catalogPage(patches, (patch) => patch, { ...query, page, limit: pageSize }),
    [patches, search, filter, page, pageSize, sortBy, sortDir],
  );
  const catalog: PatchCatalog = {
    scope: 'all',
    patches: answer.data,
    total: answer.pagination.total,
    catalogTotal: answer.pagination.catalogTotal,
    counts: answer.counts,
    loading: false,
    busy: false,
    reloading: false,
    outdated: false,
    error: null,
    decision: null,
    reload: () => {},
    decide: () => {},
    readMatching: async () => catalogPage(patches, (patch) => patch, { ...query, page: 1, limit: patches.length }).data,
    readTicked: async () => new Map(patches.map((patch) => [patch.id, patch])),
  };
  return <PatchList catalog={catalog} view={view} {...props} />;
}

function makePatch(overrides: Partial<Patch> = {}): Patch {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    title: 'Example Patch',
    severity: 'important',
    source: 'third_party',
    os: 'windows',
    releaseDate: '2026-02-07',
    approvalStatus: 'pending',
    ...overrides,
  };
}

// Build N patches with distinct, sortable titles (Patch 001 … Patch NNN).
function makePatches(count: number): Patch[] {
  return Array.from({ length: count }, (_, i) => {
    const n = String(i + 1).padStart(3, '0');
    return makePatch({
      id: `00000000-0000-0000-0000-${n.padStart(12, '0')}`,
      title: `Patch ${n}`,
    });
  });
}

// Body data rows (excludes the header row). Each row's second <td> holds the
// patch title in a font-medium div.
function bodyRows(): HTMLElement[] {
  return screen.getAllByRole('row').slice(1);
}

function rowTitle(row: HTMLElement): string {
  const cells = within(row).getAllByRole('cell');
  // cells[0] = checkbox, cells[1] = title block.
  const titleEl = cells[1]?.querySelector('.font-medium');
  return titleEl?.textContent?.trim() ?? '';
}

// Titles rendered in the current page, in DOM order.
function renderedTitles(): string[] {
  return bodyRows().map(rowTitle);
}

describe('PatchList decisions', () => {
  const desktop = () => within(screen.getByTestId('responsive-table-desktop'));

  it('names the date a deferral ends, and says when it has none', () => {
    render(<List patches={[
      makePatch({ id: 'dated', approvalStatus: 'deferred', deferUntil: '2099-03-04T12:00:00.000Z' }),
      makePatch({ id: 'undated', title: 'Other', approvalStatus: 'deferred', deferUntil: null }),
    ]} />);
    expect(desktop().getByTestId('patch-row-dated-approval')).toHaveTextContent(/^Deferred until .*2099/);
    expect(desktop().getByTestId('patch-row-undated-approval')).toHaveTextContent('Deferred until somebody decides');
  });

  it('a patch the ring approves by itself is not pending: nobody has to review it', () => {
    const onReview = vi.fn();
    const patch = makePatch({ id: 'by-ring', approvedByRing: true });
    render(<List patches={[patch, makePatch({ id: 'waits', title: 'Waits' })]} onDeploy={vi.fn()} onReview={onReview} />);
    expect(desktop().getByTestId('patch-row-by-ring-approval')).toHaveTextContent('Approved by the ring');
    // The bulk install takes only what a person approved.
    expect(desktop().queryByTestId('patch-row-by-ring-deploy')).toBeNull();
    // Nothing to review, but the ring can still be overruled.
    expect(desktop().getByTestId('patch-row-by-ring-review')).toHaveTextContent('Change');
    expect(desktop().getByTestId('patch-row-waits-review')).toHaveTextContent('Review');
    fireEvent.click(desktop().getByTestId('patch-row-by-ring-review'));
    expect(onReview).toHaveBeenCalledWith(patch);

    linkWith('status', 'pending');
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(renderedTitles()).toEqual(['Waits']);
  });

  it('shows the failure and the ring\'s approval together', () => {
    render(<List patches={[makePatch({ id: 'f', approvedByRing: true, installFailure: { deviceCount: 1, error: 'x', failedAt: '2026-01-01T00:00:00Z' } })]} />);
    expect(desktop().getByTestId('patch-row-f-approval')).toHaveTextContent('Approved by the ring');
  });
});

describe('PatchList CVE chips', () => {
  it('renders one chip per cveId (up to 3)', () => {
    const patch = makePatch({
      id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      cveIds: ['CVE-2024-1234', 'CVE-2024-5678'],
    });

    render(<List patches={[patch]} />);

    // Both the desktop table and the mobile cards render (the sm: breakpoint is
    // CSS-only in jsdom), so scope row assertions to the desktop surface.
    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    expect(desktop.getByTestId(`patch-row-${patch.id}-cve-CVE-2024-1234`)).toBeTruthy();
    expect(desktop.getByTestId(`patch-row-${patch.id}-cve-CVE-2024-5678`)).toBeTruthy();
  });

  it('caps visible CVEs at 3 and shows a "+N more" suffix', () => {
    const patch = makePatch({
      id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      cveIds: ['CVE-2024-1', 'CVE-2024-2', 'CVE-2024-3', 'CVE-2024-4', 'CVE-2024-5'],
    });

    render(<List patches={[patch]} />);

    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    expect(desktop.getByTestId(`patch-row-${patch.id}-cve-CVE-2024-1`)).toBeTruthy();
    expect(desktop.getByTestId(`patch-row-${patch.id}-cve-CVE-2024-2`)).toBeTruthy();
    expect(desktop.getByTestId(`patch-row-${patch.id}-cve-CVE-2024-3`)).toBeTruthy();
    expect(desktop.queryByTestId(`patch-row-${patch.id}-cve-CVE-2024-4`)).toBeNull();
    expect(desktop.getByText('+2 more')).toBeTruthy();
  });

  it('renders no CVE chips when cveIds is empty or missing', () => {
    const empty = makePatch({ id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', cveIds: [] });
    const missing = makePatch({ id: 'dddddddd-dddd-dddd-dddd-dddddddddddd' });

    const { container, rerender } = render(<List patches={[empty]} />);
    expect(container.querySelector('[data-testid^="patch-row-"][data-testid*="-cve-"]')).toBeNull();

    rerender(<List patches={[missing]} />);
    expect(container.querySelector('[data-testid^="patch-row-"][data-testid*="-cve-"]')).toBeNull();
  });
});

describe('PatchList name column keeps a readable width (#14316)', () => {
  it('keeps severity, release and devices as columns at laptop width and hides only source and OS', () => {
    render(<List patches={[makePatch({ outstandingDeviceCount: 3 })]} loadPatchDevices={async () => ({ devices: [], total: 0 })} />);
    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    const headers = desktop.getAllByRole('columnheader');
    const byLabel = (re: RegExp) => headers.find((h) => re.test(h.textContent ?? ''))!;

    expect(byLabel(/patch/i).className).toMatch(/min-w-\[/);
    // With these two a German table is still wider than its box at 1536px.
    for (const re of [/source/i, /^os/i]) {
      expect(byLabel(re).className).toMatch(/\bhidden\b.*min-\[1800px\]:table-cell/);
    }
    // visible as columns at 1440: either never hidden, or hidden only below a breakpoint at or under 1440px
    for (const re of [/severity/i, /release/i, /devices/i]) {
      expect(byLabel(re).className).toMatch(/min-\[1400px\]:table-cell/);
      expect(byLabel(re).className).not.toMatch(/2xl:table-cell|xl:table-cell/);
    }
  });

  it('keeps the hidden fields reachable under the name', () => {
    const id = '11111111-1111-1111-1111-111111111111';
    render(<List patches={[makePatch({ id, outstandingDeviceCount: 3 })]} loadPatchDevices={async () => ({ devices: [], total: 0 })} />);
    const meta = screen.getAllByTestId(`patch-row-${id}-meta`)[0];
    expect(meta).toHaveTextContent(/third-party/i);
    expect(meta).toHaveTextContent(/windows/i);
    expect(meta).toHaveTextContent(/3 devices/i);
    expect(screen.getAllByTestId(`patch-row-${id}-severity-chip`)[0].className).toMatch(/min-\[1400px\]:hidden/);
  });
});

describe('PatchList filter bar', () => {
  it('offers each field by its name, and names the search by what it looks in', () => {
    render(<List patches={[]} />);
    expect(screen.getByRole('textbox', { name: 'Search by name, vendor, package ID, KB or CVE' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('patches-filter-bar-add'));
    for (const [field, label] of [['severity', 'Severity'], ['status', 'Approval status'], ['os', 'Operating system'], ['source', 'Source']]) {
      expect(screen.getByTestId(`patches-filter-bar-field-${field}`)).toHaveTextContent(label!);
    }
  });
});

describe('PatchList severity (#3758)', () => {
  it('renders an Unrated badge with a will-not-auto-approve note for a null-severity patch', () => {
    const patch = makePatch({
      id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
      title: 'KB5000001',
      severity: 'unrated',
    });

    render(<List patches={[patch]} />);

    expect(screen.getAllByText('Unrated').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/will not auto-approve/i).length).toBeGreaterThan(0);
  });

  it('does not render the will-not-auto-approve note for a rated patch', () => {
    const patch = makePatch({
      id: '99999999-9999-9999-9999-999999999999',
      title: 'KB6000001',
      severity: 'critical',
    });

    render(<List patches={[patch]} />);

    expect(screen.queryByText(/will not auto-approve/i)).toBeNull();
  });

  // #9387: a severity the agent derived (Windows Update sent no MSRC rating)
  // is labelled so nobody mistakes it for a vendor rating.
  it('marks a derived severity as derived, with an explanation', () => {
    const patch = makePatch({
      id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
      title: 'KB5127001',
      severity: 'important',
      severitySource: 'derived',
    });

    render(<List patches={[patch]} />);

    const markers = screen.getAllByTestId(`patch-row-${patch.id}-severity-derived`);
    expect(markers.length).toBeGreaterThan(0);
    expect(markers[0]).toHaveTextContent(/derived/i);
    expect(markers[0]).toHaveAttribute('title', expect.stringMatching(/no rating/i));
  });

  it('does not mark a vendor-rated or provenance-less severity as derived', () => {
    const vendor = makePatch({ id: 'aaaaaaaa-1111-1111-1111-111111111111', severity: 'critical', severitySource: 'vendor' });
    const plain = makePatch({ id: 'bbbbbbbb-1111-1111-1111-111111111111', severity: 'critical' });

    render(<List patches={[vendor, plain]} />);

    expect(screen.queryByTestId(`patch-row-${vendor.id}-severity-derived`)).toBeNull();
    expect(screen.queryByTestId(`patch-row-${plain.id}-severity-derived`)).toBeNull();
  });

  it('never marks an unrated patch as derived', () => {
    const patch = makePatch({ id: 'cccccccc-1111-1111-1111-111111111111', severity: 'unrated', severitySource: 'derived' });

    render(<List patches={[patch]} />);

    expect(screen.queryByTestId(`patch-row-${patch.id}-severity-derived`)).toBeNull();
  });

  it('offers "Unrated" as a severity filter option', () => {
    linkWith('severity', 'unrated');
    render(<List patches={[makePatch({ title: 'Rated' }), makePatch({ id: 'u', title: 'Not rated', severity: 'unrated' })]} />);

    expect(screen.getByTestId('patches-filter-bar-chip-severity')).toHaveTextContent('Severity is Unrated');
    expect(renderedTitles()).toEqual(['Not rated']);
  });
});

describe('PatchList page-size selector', () => {
  it('defaults to 25 rows per page', () => {
    render(<List patches={makePatches(40)} />);
    expect((screen.getByTestId('patch-list-pager-size') as HTMLSelectElement).value).toBe('25');
    expect(renderedTitles()).toHaveLength(25);
  });

  it('changes the number of visible rows when a larger page size is chosen', () => {
    render(<List patches={makePatches(120)} />);

    expect(renderedTitles()).toHaveLength(25);

    fireEvent.change(screen.getByTestId('patch-list-pager-size'), { target: { value: '100' } });

    expect(renderedTitles()).toHaveLength(100);
  });

  it('resets to page 1 when the page size changes', () => {
    render(<List patches={makePatches(60)} />);

    // Move to page 2 (25 per page → 3 pages).
    fireEvent.click(screen.getByTestId('patch-list-pager-next'));
    expect(screen.getByTestId('patch-list-pager-range')).toHaveTextContent('26–50 of 60');

    // Raising page size to 100 collapses to a single page starting at 1.
    fireEvent.change(screen.getByTestId('patch-list-pager-size'), { target: { value: '100' } });

    expect(renderedTitles()[0]).toBe('Patch 001');
    expect(renderedTitles()).toHaveLength(60);
  });

  it('offers 25, 50, 100, and 200 options', () => {
    render(<List patches={makePatches(5)} />);
    const options = Array.from(
      (screen.getByTestId('patch-list-pager-size') as HTMLSelectElement).options
    ).map(o => o.value);
    expect(options).toEqual(['25', '50', '100', '200']);
  });
});

describe('PatchList header sorting', () => {
  it('sorts by Patch title ascending then descending on repeated header clicks', () => {
    render(
      <List
        patches={[
          makePatch({ id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', title: 'Zeta Update' }),
          makePatch({ id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', title: 'Alpha Update' }),
          makePatch({ id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', title: 'Mango Update' }),
        ]}
      />
    );

    // Unsorted: original order.
    expect(renderedTitles()).toEqual(['Zeta Update', 'Alpha Update', 'Mango Update']);

    fireEvent.click(screen.getByTestId('patch-sort-title'));
    expect(renderedTitles()).toEqual(['Alpha Update', 'Mango Update', 'Zeta Update']);

    fireEvent.click(screen.getByTestId('patch-sort-title'));
    expect(renderedTitles()).toEqual(['Zeta Update', 'Mango Update', 'Alpha Update']);
  });

  it('sorts by severity using priority order (critical first) ascending', () => {
    render(
      <List
        patches={[
          makePatch({ id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', title: 'Low One', severity: 'low' }),
          makePatch({ id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', title: 'Crit One', severity: 'critical' }),
          makePatch({ id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', title: 'Mod One', severity: 'moderate' }),
        ]}
      />
    );

    fireEvent.click(screen.getByTestId('patch-sort-severity'));
    expect(renderedTitles()).toEqual(['Crit One', 'Mod One', 'Low One']);
  });

  it('sorts unrated severity last, after low (#3758)', () => {
    render(
      <List
        patches={[
          makePatch({ id: 'ffffffff-ffff-ffff-ffff-ffffffffffff', title: 'Unrated One', severity: 'unrated' }),
          makePatch({ id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', title: 'Crit One', severity: 'critical' }),
          makePatch({ id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', title: 'Low One', severity: 'low' }),
        ]}
      />
    );

    fireEvent.click(screen.getByTestId('patch-sort-severity'));
    expect(renderedTitles()).toEqual(['Crit One', 'Low One', 'Unrated One']);
  });

  it('marks the active sort header via aria-sort', () => {
    render(<List patches={makePatches(3)} />);

    const titleHeader = screen.getByTestId('patch-sort-title').closest('th') as HTMLElement;
    expect(titleHeader.getAttribute('aria-sort')).toBe('none');

    fireEvent.click(screen.getByTestId('patch-sort-title'));
    expect(titleHeader.getAttribute('aria-sort')).toBe('ascending');

    fireEvent.click(screen.getByTestId('patch-sort-title'));
    expect(titleHeader.getAttribute('aria-sort')).toBe('descending');
  });

  it('resets to page 1 when a new sort is applied', () => {
    render(<List patches={makePatches(60)} />);

    fireEvent.click(screen.getByTestId('patch-list-pager-next'));
    expect(screen.getByTestId('patch-list-pager-range')).toHaveTextContent('26–50 of 60');

    fireEvent.click(screen.getByTestId('patch-sort-title'));
    expect(screen.getByTestId('patch-list-pager-range')).toHaveTextContent('1–25 of 60');
  });
});

// #3157: the header checkbox only ever covers the visible page. With a
// catalog spanning many pages that meant one select-all click per page before
// a bulk approve could cover everything, so the toolbar offers a single
// "select all N matching" action over the full filtered set.
describe('PatchList select-all across pages (#3157)', () => {
  const selectAllHeader = () =>
    within(screen.getByTestId('responsive-table-desktop')).getByRole('button', {
      name: 'Select all patches',
    });

  it('offers "select all matching" once the filtered set spans more than one page', async () => {
    // 60 patches at the default page size of 25 => 3 pages.
    render(<List patches={makePatches(60)} onBulkApprove={async () => {}} />);

    // No selection yet — the toolbar (and the action) are hidden.
    expect(screen.queryByTestId('patch-select-all-matching')).toBeNull();

    fireEvent.click(selectAllHeader());
    expect(screen.getByText('25 selected')).toBeTruthy();

    fireEvent.click(screen.getByTestId('patch-select-all-matching'));
    expect(await screen.findByText('60 selected')).toBeTruthy();
    // Every matching patch is now selected, so the action retires itself.
    expect(screen.queryByTestId('patch-select-all-matching')).toBeNull();
  });

  it('passes every selected id to the bulk approve handler, not just the visible page', async () => {
    const approved: string[][] = [];
    render(
      <List patches={makePatches(60)} onBulkApprove={async (ids) => { approved.push(ids); }} />
    );

    fireEvent.click(selectAllHeader());
    fireEvent.click(screen.getByTestId('patch-select-all-matching'));
    await screen.findByText('60 selected');
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    expect(approved).toHaveLength(0);
    fireEvent.click(await screen.findByTestId('confirm-bulk-approve'));

    await waitFor(() => expect(approved).toHaveLength(1));
    expect(approved[0]).toHaveLength(60);
  });

  const askToApprove = async (...patches: Patch[]) => {
    render(<List patches={patches} onBulkApprove={async () => {}} />);
    fireEvent.click(selectAllHeader());
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    await screen.findByTestId('confirm-bulk-approve');
  };
  const deferredPatch = (id: string, deferUntil: string | null) => makePatch({ id, title: id, approvalStatus: 'deferred', deferUntil });

  it('says before the approval how many patches are deferred, until when at most, and that the deferral ends', async () => {
    await askToApprove(
      makePatch({ id: 'pending' }),
      deferredPatch('later', '2099-03-04T12:00:00.000Z'),
      deferredPatch('sooner', '2098-01-02T12:00:00.000Z'),
    );
    const note = screen.getByTestId('bulk-approve-deferred');
    expect(note).toHaveTextContent(/^2 of these patches are deferred, until .*2099.* at the latest\. Approving them ends the deferral\.$/);
    expect(note).not.toHaveTextContent('2098');
  });

  it('says that a deferral has no end date, also when another one has', async () => {
    await askToApprove(makePatch({ id: 'pending' }), deferredPatch('dated', '2099-03-04T12:00:00.000Z'), deferredPatch('undated', null));
    expect(screen.getByTestId('bulk-approve-deferred')).toHaveTextContent(
      '2 of these patches are deferred, at least one of them with no end date. Approving them ends the deferral.');
  });

  it('says nothing about deferrals when no ticked patch is deferred', async () => {
    await askToApprove(makePatch({ id: 'pending' }));
    expect(screen.queryByTestId('bulk-approve-deferred')).toBeNull();
  });

  it('does not offer the action when everything already fits on one page', () => {
    render(<List patches={makePatches(10)} onBulkApprove={async () => {}} />);

    fireEvent.click(selectAllHeader());
    expect(screen.getByText('10 selected')).toBeTruthy();
    expect(screen.queryByTestId('patch-select-all-matching')).toBeNull();
  });

  it('scopes "select all matching" to the active filter, not the whole catalog', async () => {
    const patches = [
      ...makePatches(40),
      ...Array.from({ length: 30 }, (_, i) =>
        makePatch({
          id: `11111111-0000-0000-0000-${String(i + 1).padStart(12, '0')}`,
          title: `Critical ${i + 1}`,
          severity: 'critical',
        })
      ),
    ];
    linkWith('severity', 'critical');
    render(<List patches={patches} onBulkApprove={async () => {}} />);
    fireEvent.click(selectAllHeader());
    fireEvent.click(screen.getByTestId('patch-select-all-matching'));

    // 30 criticals, not all 70 patches.
    expect(await screen.findByText('30 selected')).toBeTruthy();
  });
});

// #5585: an approved patch had no way to be unapproved/declined from the UI —
// only Deploy showed, and bulk decline silently excluded approved rows.
describe('PatchList unapprove (#5585)', () => {
  it('renders an Unapprove action on an approved row when onUnapprove is given', () => {
    const patch = makePatch({ id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', approvalStatus: 'approved' });
    const onUnapprove = vi.fn();

    render(<List patches={[patch]} onDeploy={vi.fn()} onUnapprove={onUnapprove} />);

    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    const button = desktop.getByTestId(`patch-row-${patch.id}-unapprove`);
    fireEvent.click(button);
    expect(onUnapprove).toHaveBeenCalledWith(patch);
    // Deploy is still offered alongside it.
    expect(desktop.getByTestId(`patch-row-${patch.id}-deploy`)).toBeTruthy();
  });

  it('does not render Unapprove when onUnapprove is not given', () => {
    const patch = makePatch({ id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', approvalStatus: 'approved' });

    render(<List patches={[patch]} />);

    expect(screen.queryByTestId(`patch-row-${patch.id}-unapprove`)).toBeNull();
  });

  it('does not render Unapprove on a non-approved row', () => {
    const patch = makePatch({ id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', approvalStatus: 'pending' });

    render(<List patches={[patch]} onUnapprove={vi.fn()} />);

    expect(screen.queryByTestId(`patch-row-${patch.id}-unapprove`)).toBeNull();
  });
});

describe('PatchList bulk questions', () => {
  it.each([['approve', 'onBulkApprove'], ['decline', 'onBulkDecline']] as const)('closes the %s question for good when nothing under it is left (%s)', async (kind, handler) => {
    const patch = (approvalStatus: 'pending' | 'declined') => makePatch({ id: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', approvalStatus });
    const props = { [handler]: async () => {} };
    const { rerender } = render(<List patches={[patch('pending')]} {...props} />);
    fireEvent.click(within(screen.getByTestId('responsive-table-desktop')).getByRole('button', { name: `Select ${patch('pending').title}` }));
    fireEvent.click(screen.getByTestId(`patch-bulk-${kind}`));
    await screen.findByRole('dialog');
    rerender(<List patches={[patch('declined')]} {...props} />);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    rerender(<List patches={[patch('pending')]} {...props} />);
    expect(screen.getByTestId(`patch-bulk-${kind}`)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

// #5585: bulk decline used to filter out approved rows (`selectedPendingIds`
// excluded them), so there was no way to decline more than one approved
// patch at a time. Approve must stay approvable-only.
describe('PatchList bulk decline includes approved rows (#5585)', () => {
  it('offers bulk decline for a selected approved patch, but not bulk approve', () => {
    const approved = makePatch({ id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', approvalStatus: 'approved' });

    render(
      <List
        patches={[approved]}
        onBulkApprove={async () => {}}
        onBulkDecline={async () => {}}
      />
    );

    fireEvent.click(within(screen.getByTestId('responsive-table-desktop')).getByRole('button', {
      name: `Select ${approved.title}`,
    }));

    expect(screen.getByTestId('patch-bulk-decline')).toBeTruthy();
    expect(screen.getByText('Decline 1')).toBeTruthy();
    expect(screen.queryByTestId('patch-bulk-approve')).toBeNull();
  });

  it('passes approved patch ids to the bulk decline handler', async () => {
    const approved = makePatch({ id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', approvalStatus: 'approved' });
    const declined: string[][] = [];

    render(
      <List
        patches={[approved]}
        onBulkDecline={async (ids) => { declined.push(ids); }}
      />
    );

    fireEvent.click(within(screen.getByTestId('responsive-table-desktop')).getByRole('button', {
      name: `Select ${approved.title}`,
    }));
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    expect(declined).toHaveLength(0);
    fireEvent.click(await screen.findByTestId('confirm-bulk-decline'));

    await waitFor(() => expect(declined).toHaveLength(1));
    expect(declined[0]).toEqual([approved.id]);
  });

  it('never offers bulk decline for an already-declined row', () => {
    const declinedPatch = makePatch({ id: 'ffffffff-ffff-ffff-ffff-ffffffffffff', approvalStatus: 'declined' });

    render(
      <List patches={[declinedPatch]} onBulkDecline={async () => {}} />
    );

    fireEvent.click(within(screen.getByTestId('responsive-table-desktop')).getByRole('button', {
      name: `Select ${declinedPatch.title}`,
    }));

    expect(screen.queryByTestId('patch-bulk-decline')).toBeNull();
  });
});

describe('PatchList install failure overlay (#4223)', () => {
  const BATTERY = 'preflight check "battery" failed: running on battery power (battery: 76%)';

  it('shows the failed install and its reason instead of "Not approved"', () => {
    const patch = makePatch({
      id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      approvalStatus: 'pending',
      installFailure: { deviceCount: 1, error: BATTERY, failedAt: '2026-08-29T18:00:00.000Z' },
    });

    render(<List patches={[patch]} />);

    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    const badge = desktop.getByTestId(`patch-row-${patch.id}-install-failed`);
    expect(badge.textContent).toContain('Install failed');
    expect(desktop.getByText(BATTERY)).toBeTruthy();
    // The approval badge would claim "Not approved" — provably wrong once an install ran.
    expect(desktop.queryByText('Not approved')).toBeNull();
  });

  it('counts failing devices when more than one failed', () => {
    const patch = makePatch({
      id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
      approvalStatus: 'approved',
      installFailure: { deviceCount: 3, error: 'disk space', failedAt: '2026-08-29T18:00:00.000Z' },
    });

    render(<List patches={[patch]} />);

    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    expect(desktop.getByTestId(`patch-row-${patch.id}-install-failed`).textContent).toContain('3 devices');
    // A real approval state is still shown alongside the failure.
    expect(desktop.getByText('Approved')).toBeTruthy();
  });

  it('renders the plain approval badge when there is no failure', () => {
    const patch = makePatch({ id: 'dddddddd-dddd-dddd-dddd-dddddddddddd' });
    render(<List patches={[patch]} />);
    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    expect(desktop.queryByTestId(`patch-row-${patch.id}-install-failed`)).toBeNull();
    expect(desktop.getByText('Not approved')).toBeTruthy();
  });
});

// #7800: a patch with no release date (every APT patch) said nothing true in
// the Release column — it used to show the catalog import date instead.
describe('PatchList operating system', () => {
  it('says in the language of the console that it is not known', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      render(<List patches={[makePatch({ os: 'Unknown' })]} />);
      expect(screen.queryByText(/Unknown/)).toBeNull();
      expect(within(screen.getByTestId('responsive-table-cards')).getByText('Unbekannt')).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

describe('PatchList release column (#7800)', () => {
  it('renders "Unknown" for a patch with no release date, on both surfaces', () => {
    const patch = makePatch({ id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', releaseDate: '' });
    render(<List patches={[patch]} />);

    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    expect(desktop.getByTestId(`patch-row-${patch.id}-release`).textContent).toBe('Unknown');
    const mobile = within(screen.getByTestId('responsive-table-cards'));
    expect(mobile.getByTestId(`patch-row-${patch.id}-release`).textContent).toBe('Unknown');
  });

  it('renders the formatted date when the patch has one', () => {
    const patch = makePatch({ id: 'ffffffff-ffff-ffff-ffff-ffffffffffff', releaseDate: '2026-02-07T12:00:00.000Z' });
    render(<List patches={[patch]} />);

    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    expect(desktop.getByTestId(`patch-row-${patch.id}-release`).textContent)
      .toBe(new Date('2026-02-07T12:00:00.000Z').toLocaleDateString());
  });
});

// Date-only ISO strings parse as UTC midnight, so west-of-UTC zones rendered the
// release date one calendar day early (2026-09-15 -> 9/14/2026).
describe('PatchList release date is timezone-stable for date-only values', () => {
  const originalTz = process.env.TZ;
  beforeAll(() => { process.env.TZ = 'America/Los_Angeles'; });
  afterAll(() => {
    if (originalTz === undefined) delete process.env.TZ; else process.env.TZ = originalTz;
  });

  it('renders 2026-09-15 as that calendar date in a US timezone', () => {
    expect(new Date('2026-09-15T12:00:00Z').getTimezoneOffset()).toBeGreaterThan(0);
    const patch = makePatch({ id: '11111111-aaaa-aaaa-aaaa-111111111111', releaseDate: '2026-09-15' });
    render(<List patches={[patch]} />);

    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    expect(desktop.getByTestId(`patch-row-${patch.id}-release`).textContent)
      .toBe(new Date(2026, 8, 15).toLocaleDateString());
  });
});

describe('PatchList outstanding devices column (#8728)', () => {
  const PATCH_ID = '88888888-8888-4888-8888-888888888888';
  const device = (n: number) => ({
    deviceId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    hostname: `host-${n}`,
    status: 'online',
    lastCheckedAt: '2026-10-01T12:00:00.000Z',
  });

  it('has no Devices column when the page cannot load devices (ring view)', () => {
    render(<List patches={[makePatch({ id: PATCH_ID, outstandingDeviceCount: 3 })]} />);
    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    expect(desktop.queryByText('Devices')).toBeNull();
    expect(desktop.queryByTestId(`patch-row-${PATCH_ID}-devices`)).toBeNull();
  });

  it('shows the count as a badge, and zero as a muted dash with no button', () => {
    const zeroId = '99999999-9999-4999-8999-999999999999';
    render(
      <List
        patches={[
          makePatch({ id: PATCH_ID, title: 'Needed', outstandingDeviceCount: 3 }),
          makePatch({ id: zeroId, title: 'Done', outstandingDeviceCount: 0 }),
        ]}
        loadPatchDevices={vi.fn()}
      />
    );
    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    expect(desktop.getByText('Devices')).toBeTruthy();
    expect(desktop.getByTestId(`patch-row-${PATCH_ID}-devices`).textContent).toBe('3 devices');
    expect(desktop.queryByTestId(`patch-row-${zeroId}-devices`)).toBeNull();
    expect(desktop.getByTestId(`patch-row-${zeroId}-devices-none`).textContent).toBe('—');
  });

  it('under the title, where the column is hidden, the number opens the devices too', async () => {
    render(
      <List
        patches={[makePatch({ id: PATCH_ID, outstandingDeviceCount: 3 })]}
        loadPatchDevices={async () => ({ devices: [device(1)], total: 1 })}
      />
    );
    const meta = within(screen.getByTestId(`patch-row-${PATCH_ID}-meta`));
    fireEvent.click(meta.getByRole('button', { name: /Show devices that still need/ }));
    expect((await screen.findByTestId('patch-devices-open-list')).getAttribute('href')).toContain(`patch=${PATCH_ID}`);
  });

  it('loads hostnames on demand when the count is clicked, and pages with Load more', async () => {
    const loadPatchDevices = vi.fn()
      .mockResolvedValueOnce({ devices: [device(1), device(2)], total: 3 })
      .mockResolvedValueOnce({ devices: [device(3)], total: 3 });
    render(
      <List
        patches={[makePatch({ id: PATCH_ID, outstandingDeviceCount: 3 })]}
        loadPatchDevices={loadPatchDevices}
      />
    );
    expect(loadPatchDevices).not.toHaveBeenCalled();

    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    fireEvent.click(desktop.getByTestId(`patch-row-${PATCH_ID}-devices`));

    const popover = await screen.findByTestId('patch-devices-popover');
    expect(loadPatchDevices).toHaveBeenCalledWith(PATCH_ID, 1);
    await waitFor(() => expect(within(popover).getByText('host-1')).toBeTruthy());
    expect(within(popover).getByText('host-2')).toBeTruthy();
    expect(within(popover).getByRole('link', { name: 'host-1' }).getAttribute('href'))
      .toBe(`/devices/${device(1).deviceId}#patches`);

    fireEvent.click(within(popover).getByTestId('patch-devices-load-more'));
    await waitFor(() => expect(within(popover).getByText('host-3')).toBeTruthy());
    expect(loadPatchDevices).toHaveBeenLastCalledWith(PATCH_ID, 2);
    expect(within(popover).queryByTestId('patch-devices-load-more')).toBeNull();
  });

  it('leads to the devices as a list, in the ring the page is narrowed to', async () => {
    const id = '22222222-2222-4222-8222-222222222222';
    const ring = '11111111-1111-4111-8111-111111111111';
    window.history.replaceState(null, '', `/patches#patches&ring=${ring}`);
    render(
      <List
        patches={[makePatch({ id, outstandingDeviceCount: 1 })]}
        loadPatchDevices={vi.fn().mockRejectedValue(new Error('boom'))}
      />
    );
    fireEvent.click(within(screen.getByTestId('responsive-table-desktop')).getByTestId(`patch-row-${id}-devices`));
    const popover = await screen.findByTestId('patch-devices-popover');
    // Also when the names could not be loaded: the list reads them itself.
    await within(popover).findByTestId('patch-devices-retry');
    const link = within(popover).getByRole('link', { name: 'Open as a list' });
    expect(link.getAttribute('href')).toBe(`/patches#compliance&ring=${ring}&patch=${id}`);
    fireEvent.click(link);
    await waitFor(() => expect(screen.queryByTestId('patch-devices-popover')).toBeNull());
    window.history.replaceState(null, '', '/patches');
  });

  it('takes the keyboard focus when it opens, and Escape gives it back to the number', async () => {
    render(
      <List
        patches={[makePatch({ id: PATCH_ID, outstandingDeviceCount: 1 }), makePatch({ id: 'p-other', outstandingDeviceCount: 1 })]}
        loadPatchDevices={vi.fn().mockResolvedValue({ devices: [device(1)], total: 1 })}
      />
    );
    const trigger = within(screen.getByTestId('responsive-table-desktop')).getByTestId(`patch-row-${PATCH_ID}-devices`);
    trigger.focus();
    fireEvent.click(trigger);
    const popover = await screen.findByTestId('patch-devices-popover');
    // It is the last element of the page: left on the number, the next Tab would go to the next row.
    expect(document.activeElement).toBe(popover);
    await within(popover).findByText('host-1');
    await waitFor(() => expect(document.activeElement).toBe(popover));

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('patch-devices-popover')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('shows an error with a retry when loading fails', async () => {
    const loadPatchDevices = vi.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ devices: [device(1)], total: 1 });
    render(
      <List
        patches={[makePatch({ id: PATCH_ID, outstandingDeviceCount: 1 })]}
        loadPatchDevices={loadPatchDevices}
      />
    );
    fireEvent.click(within(screen.getByTestId('responsive-table-desktop')).getByTestId(`patch-row-${PATCH_ID}-devices`));

    const popover = await screen.findByTestId('patch-devices-popover');
    const retry = await within(popover).findByTestId('patch-devices-retry');
    fireEvent.click(retry);
    await waitFor(() => expect(within(popover).getByText('host-1')).toBeTruthy());
  });

  it('retries page 1, not the next page, after a reopen whose first load fails', async () => {
    const loadPatchDevices = vi.fn()
      .mockResolvedValueOnce({ devices: [device(1)], total: 3 })
      .mockResolvedValueOnce({ devices: [device(2)], total: 3 })
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ devices: [device(1)], total: 3 });
    render(
      <List
        patches={[makePatch({ id: PATCH_ID, outstandingDeviceCount: 3 })]}
        loadPatchDevices={loadPatchDevices}
      />
    );
    const trigger = within(screen.getByTestId('responsive-table-desktop')).getByTestId(`patch-row-${PATCH_ID}-devices`);

    fireEvent.click(trigger);
    let popover = await screen.findByTestId('patch-devices-popover');
    await waitFor(() => expect(within(popover).getByText('host-1')).toBeTruthy());
    fireEvent.click(within(popover).getByTestId('patch-devices-load-more'));
    await waitFor(() => expect(within(popover).getByText('host-2')).toBeTruthy());

    fireEvent.click(trigger); // close
    await waitFor(() => expect(screen.queryByTestId('patch-devices-popover')).toBeNull());
    fireEvent.click(trigger); // reopen: page-1 load rejects
    popover = await screen.findByTestId('patch-devices-popover');
    fireEvent.click(await within(popover).findByTestId('patch-devices-retry'));

    await waitFor(() => expect(loadPatchDevices).toHaveBeenCalledTimes(4));
    expect(loadPatchDevices.mock.calls.map((call) => call[1])).toEqual([1, 2, 1, 1]);
    await waitFor(() => expect(within(popover).getByText('host-1')).toBeTruthy());
    expect(within(popover).queryByText('host-2')).toBeNull();
  });

  it('ignores a response that lands after the popover was closed and reopened', async () => {
    let resolveStale: (value: { devices: ReturnType<typeof device>[]; total: number }) => void = () => {};
    const loadPatchDevices = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }))
      .mockResolvedValueOnce({ devices: [device(2)], total: 1 });
    render(
      <List
        patches={[makePatch({ id: PATCH_ID, outstandingDeviceCount: 1 })]}
        loadPatchDevices={loadPatchDevices}
      />
    );
    const trigger = within(screen.getByTestId('responsive-table-desktop')).getByTestId(`patch-row-${PATCH_ID}-devices`);

    fireEvent.click(trigger); // open: first load hangs
    fireEvent.click(trigger); // close
    fireEvent.click(trigger); // reopen: second load resolves
    const popover = await screen.findByTestId('patch-devices-popover');
    await waitFor(() => expect(within(popover).getByText('host-2')).toBeTruthy());

    resolveStale({ devices: [device(9)], total: 1 });
    await new Promise((r) => setTimeout(r, 0));
    expect(within(popover).queryByText('host-9')).toBeNull();
    expect(within(popover).getByText('host-2')).toBeTruthy();
  });

  // #9298 follow-up: device status labels come from devices.json
  // (deviceList.statuses.full), the same wording as the device list.
  it('labels device status with the device list wording', async () => {
    render(
      <List
        patches={[makePatch({ id: PATCH_ID, outstandingDeviceCount: 3 })]}
        loadPatchDevices={vi.fn().mockResolvedValue({
          devices: [device(1), { ...device(2), status: 'decommissioned' }, { ...device(3), status: 'not-a-status' }],
          total: 3,
        })}
      />
    );
    fireEvent.click(within(screen.getByTestId('responsive-table-desktop')).getByTestId(`patch-row-${PATCH_ID}-devices`));
    const popover = await screen.findByTestId('patch-devices-popover');
    await waitFor(() => expect(within(popover).getByText('host-2')).toBeTruthy());
    expect(within(popover).getByText('Online')).toBeTruthy();
    expect(within(popover).getByText('Removed')).toBeTruthy();
    // An unrecognised status gets the device list's "Unknown", never the raw value.
    expect(within(popover).getByText('Unknown')).toBeTruthy();
    expect(within(popover).queryByText('not-a-status')).toBeNull();
  });

  it('closes on Escape', async () => {
    render(
      <List
        patches={[makePatch({ id: PATCH_ID, outstandingDeviceCount: 1 })]}
        loadPatchDevices={vi.fn().mockResolvedValue({ devices: [device(1)], total: 1 })}
      />
    );
    fireEvent.click(within(screen.getByTestId('responsive-table-desktop')).getByTestId(`patch-row-${PATCH_ID}-devices`));
    const popover = await screen.findByTestId('patch-devices-popover');
    fireEvent.keyDown(popover, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('patch-devices-popover')).toBeNull());
  });
});

// #9533: two catalog entries can share a title (e.g. one update id per OS
// build). They looked like the same patch listed twice with identical Review
// buttons; each row now says what tells it apart.
describe('PatchList same-title rows (#9533)', () => {
  it('shows version and catalog id on rows whose title repeats, and only on those', () => {
    render(
      <List
        patches={[
          makePatch({ id: 'a', title: '2026-10 Cumulative Update', externalId: 'kb-a-guid', version: '26100.1' }),
          makePatch({ id: 'b', title: '2026-10 cumulative update ', externalId: 'kb-b-guid', version: null }),
          makePatch({ id: 'c', title: 'Google Chrome', externalId: 'Google.Chrome', version: '141.0' }),
        ]}
      />,
    );
    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    expect(desktop.getByTestId('patch-row-a-disambiguator')).toHaveTextContent('Package version 26100.1 · Catalog ID kb-a-guid');
    expect(desktop.getByTestId('patch-row-b-disambiguator')).toHaveTextContent('Catalog ID kb-b-guid');
    expect(desktop.queryByTestId('patch-row-c-disambiguator')).toBeNull();
  });
});

describe('PatchList rows read like the filter and fit', () => {
  it('names the source as the filter does, in the line under the title, the column and the card', () => {
    const { container } = render(<List patches={[makePatch({ source: 'third_party' })]} />);
    expect(container).not.toHaveTextContent('third_party');
    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    expect(desktop.getAllByText(/^Third-party/)).toHaveLength(2);
    expect(within(screen.getByTestId('responsive-table-cards')).getByText('Third-party')).toBeInTheDocument();
  });

  it('a source the filter does not know is shown as it came', () => {
    render(<List patches={[makePatch({ source: 'acme_feed' as Patch['source'] })]} />);
    expect(within(screen.getByTestId('responsive-table-desktop')).getAllByText(/^acme_feed/)).toHaveLength(2);
  });

  it('the buttons of a row go on a second line before the table grows wider than its box', () => {
    render(<List patches={[makePatch({ approvalStatus: 'approved' })]} onDeploy={vi.fn()} onUnapprove={vi.fn()} />);
    const id = makePatch().id;
    const desktop = within(screen.getByTestId('responsive-table-desktop'));
    // jsdom has no layout. The title must not claim the whole width, or the buttons would always be on two lines.
    expect(desktop.getByTestId(`patch-row-${id}-details`).parentElement).toHaveClass('flex-wrap', 'min-[1800px]:flex-nowrap');
    expect(desktop.getByRole('columnheader', { name: /^patch/i })).toHaveClass('min-[1800px]:w-full');
    expect(desktop.getByRole('columnheader', { name: /^patch/i })).not.toHaveClass('w-full');
  });
});

describe('PatchList: the way to an installation', () => {
  it('says the same true words in the row, on the card and in the bulk bar', async () => {
    const onDeploy = vi.fn();
    render(<List patches={[makePatch({ approvalStatus: 'approved' })]} onDeploy={onDeploy} />);
    const name = 'Choose devices to patch';
    expect(within(screen.getByTestId('responsive-table-desktop')).getByRole('button', { name })).toBeInTheDocument();
    expect(within(screen.getByTestId('responsive-table-cards')).getByRole('button', { name })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Select Example Patch' })[0]!);
    expect(screen.getByTestId('patch-bulk-deploy')).toHaveTextContent(/^Choose devices to patch$/);
    expect(screen.queryByRole('button', { name: /deploy/i })).toBeNull();
    fireEvent.click(screen.getByTestId('patch-bulk-deploy'));
    await waitFor(() => expect(onDeploy).toHaveBeenCalledTimes(1));
  });
});

describe('PatchList — the bar for a person who may not decide', () => {
  it('leaves Approve and Decline to the keyboard, says why, and does nothing', () => {
    const onBulkApprove = vi.fn();
    const onBulkDecline = vi.fn();
    const reason = 'Patches are decided for the whole MSP.';
    render(<List patches={makePatches(2)} onBulkApprove={onBulkApprove} onBulkDecline={onBulkDecline} approvalDisabledReason={reason} />);
    fireEvent.click(within(screen.getByTestId('responsive-table-desktop')).getByRole('button', { name: 'Select Patch 001' }));
    for (const id of ['patch-bulk-approve', 'patch-bulk-decline']) {
      const button = screen.getByTestId(id);
      button.focus();
      expect(button).toHaveFocus();
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveAccessibleDescription(reason);
      expect(button).toHaveClass('aria-disabled:cursor-not-allowed', 'aria-disabled:opacity-50', 'aria-disabled:active:transform-none');
      fireEvent.click(button);
    }
    expect(onBulkApprove).not.toHaveBeenCalled();
    expect(onBulkDecline).not.toHaveBeenCalled();
  });
});
