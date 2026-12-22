import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useOrgStore } from '@/stores/orgStore';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

import { ObjectList } from '../../shared/list/ObjectList';
import { createSoftwareTitleSource } from './source';
import { SOFTWARE_TITLE_DEFAULT_COLUMNS, softwareTitleColumns } from './columns';
import { titleRowId, type SoftwareTitleRow } from './types';
import { StatusFilter, filterForPolicyStatuses, policyStatusesFromFilter } from './StatusFilter';

const ORG = '11111111-2222-4333-8444-555566667777';
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
const source = createSoftwareTitleSource({ orgId: ORG, siteId: null });
const columns = softwareTitleColumns({ onOpen: () => undefined, statusLines: [] });

function mount() {
  return render(
    <ObjectList
      listId="software-titles"
      label="Software"
      columns={columns}
      defaultColumns={SOFTWARE_TITLE_DEFAULT_COLUMNS}
      source={source}
      getRowId={titleRowId}
      rowSelection={false}
      toolbar={(api) => <StatusFilter api={api} />}
      testId="software-titles"
    />,
  );
}
function lastParams(): URLSearchParams {
  const call = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]!;
  return new URLSearchParams(String(call[0]).split('?')[1]);
}
const chip = (v: string) => screen.getByTestId(`software-titles-status-filter-${v}`);

describe('software titles status filter', () => {
  beforeEach(() => {
    cleanup();
    fetchMock.mockReset();
    fetchMock.mockImplementation(() => Promise.resolve(json({ data: [], pagination: { total: 0 } })));
    useOrgStore.setState({
      currentOrgId: ORG,
      allOrgs: false,
      organizations: [{ id: ORG, name: 'Org One' }] as never,
      organizationsLoaded: true,
      error: null,
    });
    window.history.replaceState(null, '', '/software#inventory');
  });

  it('choosing No policy sends policyStatus=no_policy', async () => {
    mount();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.getByRole('group')).toHaveAttribute('data-testid', 'software-titles-status-filter');
    fireEvent.click(chip('no_policy'));
    await waitFor(() => expect(lastParams().getAll('policyStatus')).toEqual(['no_policy']));
  });

  it('two values send two params', async () => {
    mount();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fireEvent.click(chip('blocked'));
    fireEvent.click(chip('no_policy'));
    await waitFor(() => expect(lastParams().getAll('policyStatus')).toEqual(['no_policy', 'blocked']));
    fireEvent.click(chip('blocked'));
    fireEvent.click(chip('no_policy'));
    await waitFor(() => expect(lastParams().getAll('policyStatus')).toEqual([]));
  });

  it('the filter is in the hash and survives reload', async () => {
    const first = mount();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fireEvent.click(chip('audit'));
    await waitFor(() => expect(window.location.hash).toContain('filters='));
    first.unmount();
    fetchMock.mockClear();
    mount();
    expect(chip('audit')).toBeChecked();
    expect(chip('allowed')).not.toBeChecked();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(new URLSearchParams(String(fetchMock.mock.calls[0]![0]).split('?')[1]).getAll('policyStatus')).toEqual(['audit']);
  });

  it('Allowed rows with allowedRequired show "Allowed, required"', () => {
    const base: SoftwareTitleRow = {
      name: 'Chrome', vendor: 'Google', deviceCount: 1, versions: [], firstSeen: null, lastSeen: null, policyStatus: 'allowed',
    };
    const cell = columns.find((c) => c.id === 'policyStatus')!.cell;
    const req = render(<>{cell({ ...base, allowedRequired: true })}</>);
    expect(req.container.textContent).toBe('Allowed, required');
    req.unmount();
    const plain = render(<>{cell({ ...base, allowedRequired: false })}</>);
    expect(plain.container.textContent).toBe('Allowed');
    plain.unmount();
    const absent = render(<>{cell(base)}</>);
    expect(absent.container.textContent).toBe('Allowed');
  });

  it('the helpers read only policyStatus in a stable order', () => {
    expect(policyStatusesFromFilter(null)).toEqual([]);
    expect(
      policyStatusesFromFilter({
        operator: 'AND',
        conditions: [
          { field: 'policyStatus', operator: 'in', value: ['audit', 'bogus', 'no_policy', 'audit'] },
          { field: 'other', operator: 'in', value: ['allowed'] },
        ],
      }),
    ).toEqual(['no_policy', 'audit']);
    expect(filterForPolicyStatuses([])).toBeNull();
    expect(filterForPolicyStatuses(['blocked'])).toEqual({
      operator: 'AND',
      conditions: [{ field: 'policyStatus', operator: 'in', value: ['blocked'] }],
    });
  });
});
