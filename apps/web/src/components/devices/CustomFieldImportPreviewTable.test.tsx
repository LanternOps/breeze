import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import CustomFieldImportPreviewTable, {
  bulkSelectableValueRows,
  defaultValueImportSelection,
  isValueRowSelectable,
  type AnnotatedValueRow,
} from './CustomFieldImportPreviewTable';

const CANDIDATE_0_ID = 'dev-cand-0';

const matched: AnnotatedValueRow = {
  index: 0,
  outcome: 'matched',
  deviceId: 'dev-1',
  method: 'serial',
  organizationId: 'org-1',
  candidates: [],
  values: [{ target: { kind: 'customField', fieldKey: 'asset_owner' }, outcome: 'applied' }],
};

const linkMatch: AnnotatedValueRow = {
  index: 1,
  outcome: 'link-match',
  deviceId: 'dev-2',
  method: 'link',
  organizationId: 'org-1',
  candidates: [],
  values: [{ target: { kind: 'warranty', field: 'warrantyEndDate' }, outcome: 'applied' }],
};

const ambiguous: AnnotatedValueRow = {
  index: 2,
  outcome: 'ambiguous',
  deviceId: null,
  method: null,
  organizationId: 'org-1',
  candidates: [
    {
      deviceId: CANDIDATE_0_ID,
      hostname: 'WKS-01',
      displayName: 'Workstation 1',
      serialNumber: 'SN-100',
      osType: 'windows',
      status: 'online',
      enrolledAt: '2025-01-01T00:00:00Z',
      lastSeenAt: '2026-09-01T00:00:00Z',
      siteId: 'site-1',
      method: 'hostname',
    },
    {
      deviceId: 'dev-cand-1',
      hostname: 'WKS-01-OLD',
      displayName: 'Workstation 1 (old)',
      serialNumber: 'SN-101',
      osType: 'windows',
      status: 'offline',
      enrolledAt: '2024-01-01T00:00:00Z',
      lastSeenAt: '2025-01-01T00:00:00Z',
      siteId: 'site-1',
      method: 'hostname',
    },
  ],
  values: [{ target: { kind: 'customField', fieldKey: 'asset_owner' }, outcome: 'applied' }],
};

const notFound: AnnotatedValueRow = {
  index: 3,
  outcome: 'not-found',
  deviceId: null,
  method: null,
  organizationId: null,
  candidates: [],
  values: [],
};

const identityConflict: AnnotatedValueRow = {
  index: 6,
  outcome: 'identity-conflict',
  deviceId: null,
  method: null,
  organizationId: 'org-1',
  conflictingMethods: ['serial', 'hostname'],
  candidates: [
    {
      deviceId: 'dev-conflict-a',
      hostname: 'WKS-77',
      displayName: 'Workstation 77',
      serialNumber: 'SN-999',
      osType: 'windows',
      status: 'online',
      enrolledAt: null,
      lastSeenAt: null,
      siteId: null,
      method: 'serial',
    },
  ],
  values: [{ target: { kind: 'customField', fieldKey: 'asset_owner' }, outcome: 'applied' }],
};

const partial: AnnotatedValueRow = {
  index: 4,
  outcome: 'matched',
  deviceId: 'dev-5',
  method: 'serial',
  organizationId: 'org-1',
  candidates: [],
  values: [
    { target: { kind: 'customField', fieldKey: 'unknown_field' }, outcome: 'no-definition' },
    { target: { kind: 'customField', fieldKey: 'ticket_count' }, outcome: 'type-error', reason: 'invalid_type' },
  ],
};

const reservedKeyRow: AnnotatedValueRow = {
  index: 5,
  outcome: 'matched',
  deviceId: 'dev-6',
  method: 'serial',
  organizationId: 'org-1',
  candidates: [],
  values: [
    {
      target: { kind: 'customField', fieldKey: 'asset_tag' },
      outcome: 'applied',
      warning:
        "This key feeds the device's partner integration identity (stableIdentifiers), which is republished to every connected integration",
    },
  ],
};

function renderTable(
  rows: AnnotatedValueRow[],
  overrides: Partial<React.ComponentProps<typeof CustomFieldImportPreviewTable>> = {},
) {
  const onSelectedChange = vi.fn();
  const onPick = vi.fn();
  render(
    <CustomFieldImportPreviewTable
      rows={rows}
      selected={new Set<number>()}
      onSelectedChange={onSelectedChange}
      picks={new Map<number, string>()}
      onPick={onPick}
      {...overrides}
    />,
  );
  return { onSelectedChange, onPick };
}

function nextSelection(onSelectedChange: ReturnType<typeof vi.fn>, prev: Iterable<number> = []): Set<number> {
  const arg = onSelectedChange.mock.calls.at(-1)![0] as unknown;
  expect(typeof arg, 'setState must be called with a functional updater').toBe('function');
  return (arg as (p: Set<number>) => Set<number>)(new Set(prev));
}

describe('CustomFieldImportPreviewTable', () => {
  it('select-all spans only matched and link-match rows', async () => {
    const { onSelectedChange } = renderTable([matched, linkMatch, ambiguous, notFound]);
    await userEvent.click(screen.getByTestId('cf-import-select-all'));
    const next = nextSelection(onSelectedChange);
    expect([...next].sort()).toEqual([matched.index, linkMatch.index].sort());
  });

  it('select-all deselects the bulk set on a second click, without touching non-bulk rows', async () => {
    const { onSelectedChange } = renderTable([matched, linkMatch, ambiguous, notFound], {
      selected: new Set([matched.index, linkMatch.index]),
    });
    await userEvent.click(screen.getByTestId('cf-import-select-all'));
    const next = nextSelection(onSelectedChange, [matched.index, linkMatch.index]);
    expect(next.has(matched.index)).toBe(false);
    expect(next.has(linkMatch.index)).toBe(false);
    expect(next.size).toBe(0);
  });

  it('toggling an unselected row checkbox adds only that row', async () => {
    const { onSelectedChange } = renderTable([matched, linkMatch]);
    await userEvent.click(screen.getByTestId(`cf-import-select-${matched.index}`));
    const next = nextSelection(onSelectedChange);
    expect(next).toEqual(new Set([matched.index]));
  });

  it('toggling an already-selected row checkbox removes only that row', async () => {
    const { onSelectedChange } = renderTable([matched, linkMatch], {
      selected: new Set([matched.index, linkMatch.index]),
    });
    await userEvent.click(screen.getByTestId(`cf-import-select-${matched.index}`));
    const next = nextSelection(onSelectedChange, [matched.index, linkMatch.index]);
    expect(next).toEqual(new Set([linkMatch.index]));
  });

  it('an ambiguous row expands to ranked candidates showing serial, OS, enrolled and last-seen', async () => {
    renderTable([ambiguous]);
    await userEvent.click(screen.getByTestId(`cf-import-expand-${ambiguous.index}`));
    const first = screen.getByTestId('cf-import-candidate-0');
    for (const field of ['serial', 'os', 'enrolled', 'last-seen']) {
      expect(within(first).getByTestId(`cf-import-candidate-${field}`)).toBeInTheDocument();
    }
  });

  it('an ambiguous row cannot be committed until a candidate is picked', async () => {
    const { onPick } = renderTable([ambiguous]);
    expect(screen.getByTestId(`cf-import-row-${ambiguous.index}`)).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(screen.getByTestId(`cf-import-expand-${ambiguous.index}`));
    await userEvent.click(screen.getByTestId('cf-import-candidate-0-pick'));
    expect(onPick).toHaveBeenCalledWith(ambiguous.index, CANDIDATE_0_ID);
  });

  it('a row with a pick registered is no longer aria-disabled', () => {
    renderTable([ambiguous], { picks: new Map([[ambiguous.index, CANDIDATE_0_ID]]) });
    expect(screen.getByTestId(`cf-import-row-${ambiguous.index}`)).toHaveAttribute('aria-disabled', 'false');
  });

  it('renders per-value outcomes under a partially-applied row', () => {
    renderTable([partial]);
    expect(screen.getByTestId('cf-import-value-outcome-no-definition')).toBeInTheDocument();
    expect(screen.getByTestId('cf-import-value-outcome-type-error')).toBeInTheDocument();
  });

  it('renders the reserved-key warning inline', () => {
    renderTable([reservedKeyRow]);
    expect(screen.getByTestId('cf-import-reserved-key-warning')).toBeInTheDocument();
  });

  it('a not-found row is never selectable, even via select-all', () => {
    renderTable([notFound]);
    expect(screen.getByTestId(`cf-import-select-${notFound.index}`)).toBeDisabled();
  });

  it('an identity-conflict row can never be picked into a commit — the server refuses it unconditionally', async () => {
    const { onPick } = renderTable([identityConflict]);
    // Candidates are shown as read-only diagnostic evidence...
    await userEvent.click(screen.getByTestId(`cf-import-expand-${identityConflict.index}`));
    expect(screen.getByTestId('cf-import-candidate-0')).toBeInTheDocument();
    // ...but there is no pick control, and the row stays disabled no matter what.
    expect(screen.queryByTestId('cf-import-candidate-0-pick')).toBeNull();
    expect(screen.getByTestId(`cf-import-row-${identityConflict.index}`)).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId(`cf-import-select-${identityConflict.index}`)).toBeDisabled();
    expect(onPick).not.toHaveBeenCalled();
  });

  it('an identity-conflict row stays unselectable even if a pick were somehow recorded for it', () => {
    renderTable([identityConflict], { picks: new Map([[identityConflict.index, 'dev-conflict-a']]) });
    expect(screen.getByTestId(`cf-import-select-${identityConflict.index}`)).toBeDisabled();
  });
});

describe('isValueRowSelectable', () => {
  it('matched and link-match are always selectable', () => {
    expect(isValueRowSelectable(matched, new Map())).toBe(true);
    expect(isValueRowSelectable(linkMatch, new Map())).toBe(true);
  });

  it('ambiguous requires a pick', () => {
    expect(isValueRowSelectable(ambiguous, new Map())).toBe(false);
    expect(isValueRowSelectable(ambiguous, new Map([[ambiguous.index, CANDIDATE_0_ID]]))).toBe(true);
  });

  it('not-found and org-not-found are never selectable', () => {
    expect(isValueRowSelectable(notFound, new Map())).toBe(false);
  });

  it('identity-conflict is never selectable, picked or not — the server refuses it unconditionally', () => {
    expect(isValueRowSelectable(identityConflict, new Map())).toBe(false);
    expect(
      isValueRowSelectable(identityConflict, new Map([[identityConflict.index, 'dev-conflict-a']])),
    ).toBe(false);
  });
});

describe('bulkSelectableValueRows / defaultValueImportSelection', () => {
  it('excludes ambiguous rows even when picked', () => {
    const rows = [matched, linkMatch, ambiguous, notFound];
    const bulk = bulkSelectableValueRows(rows);
    expect(bulk.map((r) => r.index).sort()).toEqual([matched.index, linkMatch.index].sort());
    expect(defaultValueImportSelection(rows)).toEqual(new Set([matched.index, linkMatch.index]));
  });
});

describe('device labels (#9679)', () => {
  it('shows the hostname, not the raw uuid, for a picked candidate and in the Device column', () => {
    render(
      <CustomFieldImportPreviewTable
        rows={[ambiguous]}
        selected={new Set()}
        onSelectedChange={vi.fn()}
        picks={new Map([[2, CANDIDATE_0_ID]])}
        onPick={vi.fn()}
      />,
    );
    const row = screen.getByTestId('cf-import-row-2');
    expect(within(row).getByTestId('cf-import-picked-2')).toHaveTextContent('WKS-01');
    expect(row).not.toHaveTextContent(CANDIDATE_0_ID);
  });

  it('keeps "unresolved" for a row with no resolved device even when a file label exists', () => {
    const notFound: AnnotatedValueRow = { ...matched, index: 5, outcome: 'not-found', deviceId: null, method: null };
    render(
      <CustomFieldImportPreviewTable
        rows={[notFound]}
        selected={new Set()}
        onSelectedChange={vi.fn()}
        picks={new Map()}
        onPick={vi.fn()}
        rowLabels={new Map([[5, 'WKS-77']])}
      />,
    );
    expect(screen.getByTestId('cf-import-row-5')).not.toHaveTextContent('WKS-77');
  });

  it('shows a caller-supplied label for matched rows instead of the uuid', () => {
    render(
      <CustomFieldImportPreviewTable
        rows={[matched]}
        selected={new Set()}
        onSelectedChange={vi.fn()}
        picks={new Map()}
        onPick={vi.fn()}
        rowLabels={new Map([[0, 'WKS-09']])}
      />,
    );
    const row = screen.getByTestId('cf-import-row-0');
    expect(row).toHaveTextContent('WKS-09');
    expect(row).not.toHaveTextContent('dev-1');
  });
});

it('writes the dates of a possible device the German way when the console is German', async () => {
  localStorage.setItem('breeze.locale', 'de-DE');
  try {
    renderTable([{ ...ambiguous, candidates: ambiguous.candidates.map((c) => ({ ...c, enrolledAt: '2025-03-14T12:00:00Z', lastSeenAt: '2026-09-15T12:00:00Z' })) }]);
    await userEvent.click(screen.getByTestId('cf-import-expand-2'));
    expect(screen.getAllByText(/14\.3\.2025/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/15\.9\.2026/).length).toBeGreaterThan(0);
  } finally {
    localStorage.clear();
  }
});
