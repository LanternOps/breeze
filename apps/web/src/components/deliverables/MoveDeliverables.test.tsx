import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeliverableTable from './DeliverableTable';
import { MoveHereDialog } from './MoveDeliverablesDialogs';
import type { Deliverable } from '../../lib/api/serviceDeliverables';
import { useAuthStore } from '../../stores/auth';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const jsonResp = (status: number, payload: unknown): Response =>
  ({ ok: status >= 200 && status < 300, status, statusText: 'x', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const row = (over: Partial<Deliverable>): Deliverable => ({
  id: 'd-1', orgId: 'org-1', contractId: 'ct-1', name: 'Backups', description: null, cadence: 'monthly',
  anchorDueDate: '2026-01-05', effectiveFrom: '2026-01-01', effectiveUntil: null, leadDays: 7, graceDays: 14,
  artifactRequired: true, completionMode: 'explicit', autoEvidenceReportId: null, ownerUserId: null,
  ticketCategoryId: null, instructions: null, checklistTemplateId: null, portalVisible: true, active: true,
  sortOrder: 0, createdBy: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  contractName: 'Draft A', nextDue: '2026-10-05', lastDelivered: null, openCount: 0, status: 'on_track', ...over,
});

const ROWS = [row({ id: 'd-1', name: 'Backups' }), row({ id: 'd-2', name: 'Patching' })];
const CONTRACTS = [
  { id: 'ct-1', name: 'Draft A', status: 'draft' },
  { id: 'ct-2', name: 'Signed MSA', status: 'active' },
  { id: 'ct-x', name: 'Dead', status: 'cancelled' },
];

function makeFetcher(moveResponse: () => Response = () => jsonResp(200, { data: { moved: 2 } })) {
  return vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET' && path.startsWith('/contracts')) return jsonResp(200, { data: CONTRACTS });
    if (method === 'GET' && path.startsWith('/orgs/org-1/deliverables')) return jsonResp(200, { data: ROWS });
    if (method === 'POST' && path === '/orgs/org-1/deliverables/move') return moveResponse();
    throw new Error(`unexpected ${method} ${path}`);
  });
}

const moveCalls = (f: ReturnType<typeof makeFetcher>) =>
  f.mock.calls.filter(([p, i]) => p === '/orgs/org-1/deliverables/move' && i?.method === 'POST');

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'contracts', action: 'write' }] } as never });
});

/** Cancel, Escape and a click outside. */
const leaveEveryWay = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  const dialog = screen.queryByRole('dialog');
  if (dialog) fireEvent.keyDown(dialog, { key: 'Escape' });
  const backdrop = document.querySelector('.dialog-backdrop');
  if (backdrop) fireEvent.click(backdrop);
};

describe('bulk move from the table (#9302)', () => {
  it('multi-selects rows, picks a non-cancelled target and POSTs one batch', async () => {
    const fetcher = makeFetcher();
    render(<DeliverableTable fetcher={fetcher} orgId="org-1" groupByContract selectable />);
    fireEvent.click(await screen.findByTestId('deliverables-table-select-d-1'));
    fireEvent.click(screen.getByTestId('deliverables-table-select-d-2'));
    fireEvent.click(screen.getByTestId('deliverables-bulk-action-move'));
    const target = (await screen.findByTestId('move-to-target')) as HTMLSelectElement;
    await waitFor(() => expect(target).not.toBeDisabled());
    expect(Array.from(target.options).map((o) => o.value)).toEqual(['', 'ct-2']); // cancelled + the shared source contract excluded
    fireEvent.change(target, { target: { value: 'ct-2' } });
    fireEvent.click(screen.getByTestId('move-to-confirm'));
    await waitFor(() => expect(moveCalls(fetcher)).toHaveLength(1));
    expect(JSON.parse(String(moveCalls(fetcher)[0][1]?.body))).toEqual({ deliverableIds: ['d-1', 'd-2'], contractId: 'ct-2' });
  });

  it('goes by the contract a ticked deliverable has now, not the one it had when it was ticked', async () => {
    const fetcher = makeFetcher();
    let contractId = 'ct-1';
    fetcher.mockImplementation(async (path: string) => jsonResp(200, {
      data: path.startsWith('/contracts') ? CONTRACTS : [row({ id: 'd-1', contractId }), row({ id: 'd-2', name: 'Patching' })],
    }));
    const { rerender } = render(<DeliverableTable fetcher={fetcher} orgId="org-1" selectable />);
    fireEvent.click(await screen.findByTestId('deliverables-table-select-d-1'));
    contractId = 'ct-2';
    // The list is read again, as after an edit.
    const reads = fetcher.mock.calls.length;
    rerender(<DeliverableTable fetcher={fetcher} orgId="org-1" selectable refreshKey={1} />);
    await waitFor(() => expect(fetcher.mock.calls.length).toBeGreaterThan(reads));
    fireEvent.click(await screen.findByTestId('deliverables-bulk-action-move'));
    const target = (await screen.findByTestId('move-to-target')) as HTMLSelectElement;
    await waitFor(() => expect(target).not.toBeDisabled());
    expect(Array.from(target.options).map((o) => o.value)).toEqual(['', 'ct-1']);
  });

  it('cannot be left while it is being sent, and the next move holds its own deliverables only', async () => {
    let answer: ((response: Response) => void) | undefined;
    const fetcher = makeFetcher(() => new Promise<Response>((resolve) => { answer = resolve; }) as never);
    render(<DeliverableTable fetcher={fetcher} orgId="org-1" selectable />);
    fireEvent.click(await screen.findByTestId('deliverables-table-select-d-1'));
    fireEvent.click(screen.getByTestId('deliverables-bulk-action-move'));
    await waitFor(() => expect(screen.getByTestId('move-to-target')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('move-to-confirm'));
    await waitFor(() => expect(answer).toBeDefined());
    leaveEveryWay();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await act(async () => { answer!(jsonResp(200, { data: { moved: 1 } })); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(await screen.findByTestId('deliverables-table-select-d-2'));
    fireEvent.click(screen.getByTestId('deliverables-bulk-action-move'));
    await waitFor(() => expect(screen.getByTestId('move-to-target')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('move-to-confirm'));
    await waitFor(() => expect(moveCalls(fetcher)).toHaveLength(2));
    expect(JSON.parse(String(moveCalls(fetcher)[1][1]?.body)).deliverableIds).toEqual(['d-2']);
  });

  it('can be left again after the server refused it', async () => {
    const fetcher = makeFetcher(() => jsonResp(409, { error: 'dup', code: 'DUPLICATE_NAME', details: { names: ['Backups'] } }));
    render(<DeliverableTable fetcher={fetcher} orgId="org-1" selectable />);
    fireEvent.click(await screen.findByTestId('deliverables-table-select-d-1'));
    fireEvent.click(screen.getByTestId('deliverables-bulk-action-move'));
    await waitFor(() => expect(screen.getByTestId('move-to-target')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('move-to-confirm'));
    await screen.findByTestId('move-error');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('still offers the source contract when the selection spans several contracts', async () => {
    const fetcher = makeFetcher();
    const mixed = [row({ id: 'd-1', name: 'Backups' }), row({ id: 'd-3', name: 'Audit', contractId: 'ct-2' })];
    fetcher.mockImplementation(async (path: string) => {
      if (path.startsWith('/contracts')) return jsonResp(200, { data: CONTRACTS });
      return jsonResp(200, { data: mixed });
    });
    render(<DeliverableTable fetcher={fetcher} orgId="org-1" groupByContract selectable />);
    fireEvent.click(await screen.findByTestId('deliverables-table-select-d-1'));
    fireEvent.click(screen.getByTestId('deliverables-table-select-d-3'));
    fireEvent.click(screen.getByTestId('deliverables-bulk-action-move'));
    const target = (await screen.findByTestId('move-to-target')) as HTMLSelectElement;
    await waitFor(() => expect(target).not.toBeDisabled());
    expect(Array.from(target.options).map((o) => o.value)).toEqual(['', 'ct-1', 'ct-2']);
  });

  it('says that only the first contracts are listed, in the move window and in the form', async () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ id: `ct-${i}`, name: `Contract ${i}`, status: 'active' }));
    const answer = makeFetcher();
    render(<DeliverableTable orgId="org-1" selectable fetcher={vi.fn(async (path: string, init?: RequestInit) =>
      path.startsWith('/contracts') ? jsonResp(200, { data: many }) : answer(path, init))} />);
    fireEvent.click(await screen.findByTestId('deliverables-table-select-d-1'));
    fireEvent.click(screen.getByTestId('deliverables-bulk-action-move'));
    await waitFor(() => expect(screen.getByTestId('move-to-target')).toHaveAccessibleDescription('Up to 100 contracts are listed.'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit: Backups' })[0]!);
    await waitFor(() => expect(screen.getByTestId('deliverable-form-contract')).toHaveAccessibleDescription('Up to 100 contracts are listed.'));
  });

  it('names the colliding deliverables when the batch is refused with 409', async () => {
    const fetcher = makeFetcher(() =>
      jsonResp(409, { error: 'dup', code: 'DUPLICATE_NAME', details: { names: ['Patching'] } }));
    render(<DeliverableTable fetcher={fetcher} orgId="org-1" selectable />);
    fireEvent.click(await screen.findByTestId('deliverables-table-select-d-1'));
    fireEvent.click(screen.getByTestId('deliverables-bulk-action-move'));
    await waitFor(() => expect(screen.getByTestId('move-to-target')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('move-to-confirm'));
    expect((await screen.findByTestId('move-error')).textContent).toContain('Patching');
  });

  it('does not render checkboxes unless selectable', async () => {
    render(<DeliverableTable fetcher={makeFetcher()} orgId="org-1" />);
    await screen.findByTestId('deliverables-table-row-d-1');
    expect(screen.queryByTestId('deliverables-table-select-d-1')).toBeNull();
  });
});

describe('MoveHereDialog (#9302)', () => {
  it('lists only deliverables of OTHER contracts and moves the picked ones here', async () => {
    const fetcher = makeFetcher();
    const onMoved = vi.fn();
    render(<MoveHereDialog fetcher={fetcher} orgId="org-1" targetContractId="ct-2" onClose={vi.fn()} onMoved={onMoved} />);
    fireEvent.click(await screen.findByTestId('move-here-pick-d-1'));
    fireEvent.click(screen.getByTestId('move-here-confirm'));
    await waitFor(() => expect(moveCalls(fetcher)).toHaveLength(1));
    expect(JSON.parse(String(moveCalls(fetcher)[0][1]?.body))).toEqual({ deliverableIds: ['d-1'], contractId: 'ct-2' });
    await waitFor(() => expect(onMoved).toHaveBeenCalled());
  });

  it('cannot be left while it is being sent', async () => {
    let answer: ((response: Response) => void) | undefined;
    const fetcher = makeFetcher(() => new Promise<Response>((resolve) => { answer = resolve; }) as never);
    const onClose = vi.fn();
    render(<MoveHereDialog fetcher={fetcher} orgId="org-1" targetContractId="ct-2" onClose={onClose} onMoved={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('move-here-pick-d-1'));
    fireEvent.click(screen.getByTestId('move-here-confirm'));
    await waitFor(() => expect(answer).toBeDefined());
    leaveEveryWay();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => { answer!(jsonResp(200, { data: { moved: 1 } })); });
  });

  it('shows the empty state when everything already lives on this contract', async () => {
    render(<MoveHereDialog fetcher={makeFetcher()} orgId="org-1" targetContractId="ct-1" onClose={vi.fn()} onMoved={vi.fn()} />);
    expect(await screen.findByTestId('move-here-empty')).toBeTruthy();
    expect(screen.getByTestId('move-here-confirm')).toBeDisabled();
  });
});
