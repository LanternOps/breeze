// Date-only values (YYYY-MM-DD) are calendar dates, not instants. A zone west of
// UTC is where parsing them as UTC midnight renders the previous day (#5573 smoke).
process.env.TZ = 'America/Denver';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@/lib/i18n';

const scrollWithinNearest = vi.hoisted(() => vi.fn<typeof import('@/lib/scrollWithin').scrollWithinNearest>(() => true));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));

import OrgServiceTab from './OrgServiceTab';
import type { OrgFetch } from './orgRecordFetch';
import type { Deliverable } from '@/lib/api/serviceDeliverables';

// The ambient fetch must never be reached from inside the record: every request
// carries the org pin through the `orgFetch` prop (orgRecordFetch.ts).
const ambientFetch = vi.fn();
vi.mock('@/stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/auth')>();
  return { ...actual, fetchWithAuth: (...args: unknown[]) => ambientFetch(...args) };
});

vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

// The deliverables components are owned by another task; stub them so this
// suite pins only the tab's own wiring (props handed down, drawer on select).
const tableProps = vi.fn();
vi.mock('@/components/deliverables/DeliverableTable', () => ({
  default: (props: Record<string, unknown>) => {
    tableProps(props);
    const onSelect = props.onSelect as ((d: Deliverable) => void) | undefined;
    return (
      <div data-testid="deliverables-table">
        <button type="button" data-testid="stub-select" onClick={() => onSelect?.(deliverable({ id: 'd-sel', name: 'Picked' }))}>
          select
        </button>
      </div>
    );
  },
}));
const formProps = vi.fn();
vi.mock('@/components/deliverables/DeliverableForm', () => ({
  default: (props: Record<string, unknown>) => {
    formProps(props);
    return <div data-testid="deliverable-form" />;
  },
}));
vi.mock('@/components/deliverables/OccurrenceDrawer', () => ({
  default: (props: { deliverable: Deliverable }) => (
    <div data-testid="occurrence-drawer">{props.deliverable.name}</div>
  ),
}));
const applyTemplateProps = vi.fn();
vi.mock('@/components/deliverables/ApplyTemplateModal', () => ({
  default: (props: Record<string, unknown>) => {
    applyTemplateProps(props);
    const onApplied = props.onApplied as (() => void) | undefined;
    return (
      <div data-testid="apply-template-modal-stub">
        <button type="button" data-testid="stub-apply" onClick={() => onApplied?.()}>
          apply
        </button>
      </div>
    );
  },
}));

const ORG_ID = 'org-record-1';

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function isoDaysFromToday(days: number): string {
  const d = new Date();
  d.setUTCHours(12, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function deliverable(overrides: Partial<Deliverable> = {}): Deliverable {
  return {
    id: 'd-1',
    orgId: ORG_ID,
    contractId: null,
    name: 'Monthly report',
    description: null,
    cadence: 'monthly',
    anchorDueDate: '2026-01-31',
    effectiveFrom: '2026-01-01',
    effectiveUntil: null,
    leadDays: 7,
    graceDays: 3,
    artifactRequired: false,
    completionMode: 'explicit',
    autoEvidenceReportId: null,
    ownerUserId: null,
    ticketCategoryId: null,
    instructions: null,
    checklistTemplateId: null,
    portalVisible: false,
    active: true,
    sortOrder: 0,
    createdBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    contractName: null,
    nextDue: null,
    lastDelivered: null,
    openCount: 0,
    status: 'on_track',
    ...overrides,
  };
}

function fetchFor(
  deliverables: Deliverable[],
  contracts: Array<{ id: string; name: string; startDate?: string }> | Response = [],
  total?: number,
): OrgFetch {
  return vi.fn(async (path: string) => {
    if (path.startsWith(`/orgs/${ORG_ID}/deliverables`)) return json({ data: deliverables });
    if (path.startsWith('/contracts')) return contracts instanceof Response ? contracts : json({ data: contracts, ...(total === undefined ? {} : { total }) });
    return json({ error: 'unexpected' }, 500);
  }) as unknown as OrgFetch;
}

afterEach(() => {
  ambientFetch.mockClear();
  tableProps.mockClear();
  formProps.mockClear();
  applyTemplateProps.mockClear();
});

describe('OrgServiceTab', () => {
  it('builds the upcoming-90-days list from nextDue through orgFetch, sorted ascending, never via ambient fetchWithAuth', async () => {
    const orgFetch = fetchFor([
      deliverable({ id: 'far', name: 'Far away', nextDue: isoDaysFromToday(120) }),
      deliverable({ id: 'late', name: 'Later this quarter', nextDue: isoDaysFromToday(60) }),
      deliverable({ id: 'soon', name: 'Soon', nextDue: isoDaysFromToday(5) }),
      deliverable({ id: 'past', name: 'Overdue', nextDue: isoDaysFromToday(-3) }),
      deliverable({ id: 'none', name: 'Unscheduled', nextDue: null }),
    ]);
    render(<OrgServiceTab orgId={ORG_ID} orgFetch={orgFetch} />);

    const upcoming = await screen.findByTestId('org-service-upcoming');
    await waitFor(() => expect(upcoming.textContent).toContain('Soon'));
    const items = Array.from(upcoming.querySelectorAll('li')).map((li) => li.textContent ?? '');
    expect(items.length).toBe(2);
    expect(items[0]).toContain('Soon');
    expect(items[1]).toContain('Later this quarter');
    // The due date is a calendar date: render the same day the API sent, not the
    // previous day that a UTC-midnight parse yields west of Greenwich.
    const laterIso = isoDaysFromToday(60);
    expect(items[1]).toContain(new Date(`${laterIso}T00:00:00`).toLocaleDateString());
    expect(upcoming.textContent).not.toContain('Far away');
    expect(upcoming.textContent).not.toContain('Overdue');
    expect(upcoming.textContent).not.toContain('Unscheduled');

    const calls = (orgFetch as unknown as ReturnType<typeof vi.fn>).mock.calls as [string][];
    expect(calls.some(([path]) => path === `/orgs/${ORG_ID}/deliverables`)).toBe(true);
    expect(ambientFetch).not.toHaveBeenCalled();
  });

  it('shows the empty copy when nothing is due within 90 days', async () => {
    render(<OrgServiceTab orgId={ORG_ID} orgFetch={fetchFor([deliverable({ nextDue: isoDaysFromToday(200) })])} />);
    await waitFor(() => expect(screen.getByTestId('org-service-upcoming').textContent).toContain('Nothing due in the next 90 days.'));
  });

  it('renders the table grouped by contract with the record orgFetch, and opens the drawer on select', async () => {
    const orgFetch = fetchFor([]);
    render(<OrgServiceTab orgId={ORG_ID} orgFetch={orgFetch} />);
    await screen.findByTestId('deliverables-table');
    const props = tableProps.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(props.groupByContract).toBe(true);
    expect(props.orgId).toBe(ORG_ID);
    expect(props.fetcher).toBe(orgFetch);
    expect(props.contractId).toBeUndefined();

    await userEvent.click(screen.getByTestId('stub-select'));
    expect((await screen.findByTestId('occurrence-drawer')).textContent).toContain('Picked');
  });

  it('opens the add form with the org contracts loaded through orgFetch as picker options', async () => {
    const orgFetch = fetchFor([], [{ id: 'c-1', name: 'Gold support', startDate: '2026-03-01' }]);
    render(<OrgServiceTab orgId={ORG_ID} orgFetch={orgFetch} />);
    await screen.findByTestId('deliverables-table');
    expect(screen.queryByTestId('deliverable-form')).toBeNull();

    await userEvent.click(screen.getByTestId('org-service-add'));
    await screen.findByTestId('deliverable-form');
    await waitFor(() => {
      const props = formProps.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(props.contractOptions).toEqual([{ id: 'c-1', name: 'Gold support', startDate: '2026-03-01' }]);
      expect(props.contractsState).toBeUndefined();
    });
    const calls = (orgFetch as unknown as ReturnType<typeof vi.fn>).mock.calls as [string][];
    // `listContractsQuerySchema` caps limit at 100; the org pin is orgFetch's job.
    expect(calls.some(([path]) => path === '/contracts?limit=100&includeTotal=true')).toBe(true);
    expect(ambientFetch).not.toHaveBeenCalled();
  });

  it('tells the form how many contracts there are, so it can say that its choice is cut', async () => {
    render(<OrgServiceTab orgId={ORG_ID} orgFetch={fetchFor([], [{ id: 'c-1', name: 'Gold support' }], 134)} />);
    await screen.findByTestId('deliverables-table');
    await userEvent.click(screen.getByTestId('org-service-add'));
    await waitFor(() => expect(formProps.mock.calls.at(-1)?.[0]).toMatchObject({ contractsTotal: 134 }));
  });

  it('hands the form contractsState=failed (not an empty list) when the contracts request fails', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const orgFetch = fetchFor([], json({ error: 'contracts unavailable' }, 503));
      render(<OrgServiceTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await screen.findByTestId('deliverables-table');
      await userEvent.click(screen.getByTestId('org-service-add'));
      await screen.findByTestId('deliverable-form');
      await waitFor(() => {
        const props = formProps.mock.calls.at(-1)?.[0] as Record<string, unknown>;
        expect(props.contractsState).toBe('failed');
        expect(props.contractOptions).toEqual([]);
      });
      expect(errSpy).toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('renders the server message, not the empty copy, when the deliverables request fails', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const orgFetch = vi.fn(async (path: string) => {
        if (path.startsWith('/contracts')) return json({ data: [] });
        return json({ error: 'deliverables are on fire' }, 500);
      }) as unknown as OrgFetch;
      render(<OrgServiceTab orgId={ORG_ID} orgFetch={orgFetch} />);
      const error = await screen.findByTestId('org-service-error');
      expect(error.textContent).toBe('deliverables are on fire');
      expect(screen.getByTestId('org-service-upcoming').textContent).not.toContain('Nothing due in the next 90 days.');
      expect(errSpy).toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('falls back to the generic copy when the failure carries no message', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const orgFetch = vi.fn(async (path: string) => {
        if (path.startsWith('/contracts')) return json({ data: [] });
        return new Response('<html>bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } });
      }) as unknown as OrgFetch;
      render(<OrgServiceTab orgId={ORG_ID} orgFetch={orgFetch} />);
      const error = await screen.findByTestId('org-service-error');
      // unwrapData's own fallback for a body-less failure; still the real status.
      expect(error.textContent).toBe('Request failed (502)');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('opens the apply-template modal org-pinned via orgFetch and refetches its deliverables after a successful apply', async () => {
    const orgFetch = fetchFor([deliverable({ id: 'd-1', name: 'Monthly report' })]);
    render(<OrgServiceTab orgId={ORG_ID} orgFetch={orgFetch} />);
    await screen.findByTestId('deliverables-table');
    expect(screen.queryByTestId('apply-template-modal-stub')).toBeNull();

    await userEvent.click(screen.getByTestId('org-service-apply-template'));
    await screen.findByTestId('apply-template-modal-stub');
    const props = applyTemplateProps.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(props.orgId).toBe(ORG_ID);
    expect(props.fetcher).toBe(orgFetch);
    expect(props.contractId).toBeUndefined();

    const callsList = () => (orgFetch as unknown as ReturnType<typeof vi.fn>).mock.calls as [string][];
    const callsBefore = callsList().filter(([path]) => path === `/orgs/${ORG_ID}/deliverables`).length;

    await userEvent.click(screen.getByTestId('stub-apply'));
    // The modal closes and the deliverables list is reloaded.
    expect(screen.queryByTestId('apply-template-modal-stub')).toBeNull();
    await waitFor(() => {
      const callsAfter = callsList().filter(([path]) => path === `/orgs/${ORG_ID}/deliverables`).length;
      expect(callsAfter).toBeGreaterThan(callsBefore);
    });
  });
});

describe('the upcoming list on a small screen', () => {
  it('gives the name a line of its own below sm, with the contract under it, and never cuts it', async () => {
    const name = `Restore test ${'x'.repeat(50)}`;
    const row = deliverable({ name, contractId: 'c-1', contractName: 'Managed services', nextDue: isoDaysFromToday(5) });
    render(<OrgServiceTab orgId={ORG_ID} orgFetch={fetchFor([row])} />);

    const button = await screen.findByRole('button', { name });
    const item = button.closest('li')!;
    // Side by side, a long contract leaves the name no width at all: that starts at sm.
    expect(item).toHaveClass('flex-col', 'sm:flex-row');
    expect(item.firstElementChild).toBe(button);
    expect(item.lastElementChild).toHaveTextContent('Managed services');
    // jsdom has no layout: these are what lets one long word break and keeps the contract to its half.
    expect(button).toHaveClass('min-w-0', '[overflow-wrap:anywhere]');
    expect(button).not.toHaveClass('truncate');
    expect(item.lastElementChild).toHaveClass('sm:max-w-[50%]');
  });
});

describe('a long upcoming list', () => {
  beforeEach(() => window.history.replaceState(null, '', '/organizations/org-record-1#service'));
  const due = (n: number) => Array.from({ length: n }, (_, i) => deliverable({ id: `d-${i}`, name: `Report ${String(i + 1).padStart(2, '0')}`, nextDue: isoDaysFromToday(i + 1) }));
  const shown = () => Array.from(screen.getByTestId('org-service-upcoming').querySelectorAll('li button')).map((b) => b.textContent);
  const open = async (n: number) => {
    const view = render(<OrgServiceTab orgId={ORG_ID} orgFetch={fetchFor(due(n))} />);
    await screen.findByRole('button', { name: 'Report 01' });
    return view;
  };

  it('shows the ten that are due first, and all after a press, with the focus on the first new one', async () => {
    await open(12);
    expect(shown()).toHaveLength(10);
    expect(shown().at(-1)).toBe('Report 10');
    const more = screen.getByRole('button', { name: 'Show all (12)' });
    await userEvent.click(more);
    expect(shown()).toHaveLength(12);
    expect(screen.getByRole('button', { name: 'Report 11' })).toHaveFocus();
    const less = screen.getByRole('button', { name: 'Show less' });
    expect(scrollWithinNearest).not.toHaveBeenCalled();
    await userEvent.click(less);
    expect(shown()).toHaveLength(10);
    // The rows above it are gone, and the button with them from where it was.
    expect(less).toHaveFocus();
    expect(less).toHaveTextContent('Show all (12)');
    expect(scrollWithinNearest).toHaveBeenCalledExactlyOnceWith(less);
  });

  it('keeps the choice over another tab, beside the open tab in the address', async () => {
    const view = await open(12);
    await userEvent.click(screen.getByRole('button', { name: 'Show all (12)' }));
    expect(window.location.hash).toBe('#service&upcoming=all');
    view.unmount();
    await open(12);
    expect(shown()).toHaveLength(12);
    // Opened like this, nothing was pressed: the focus stays where it is.
    expect(document.body).toHaveFocus();
  });

  it('has no button for ten or fewer', async () => {
    await open(10);
    expect(shown()).toHaveLength(10);
    expect(screen.queryByRole('button', { name: /show all/i })).toBeNull();
  });
});
