import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ContractWorkspace from './ContractWorkspace';
import type { ContractDetail as ContractDetailData } from '../../lib/api/contracts';

type Perm = { resource: string; action: string };

// Mutable grant set the mocked auth store reads from. Guards the NEGATIVE gating
// that an in-browser e2e sweep caught: a read-only billing-viewer (contracts:read
// only) must NOT see the "Edit" affordance on an active contract, and must NOT be
// dropped into the editor on a draft. The server 403s the write either way; this
// hides the write-control. See ContractWorkspace.showEditor / contract-edit-toggle.
const state = vi.hoisted(() => ({ permissions: [] as Perm[] }));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: Perm[] } }) => unknown) =>
      selector({ user: { permissions: state.permissions } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
// Identifiable markers so we can assert which sub-view rendered.
vi.mock('./ContractEditor', () => ({ default: () => <div data-testid="mock-contract-editor" /> }));
vi.mock('./ContractDetail', () => ({ default: () => <div data-testid="mock-contract-detail" /> }));
vi.mock('../agreements/RecordSignedAgreementDialog', () => ({ default: () => null }));

vi.mock('../../lib/api/contracts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api/contracts')>();
  return { ...actual, getContract: vi.fn() };
});

import { getContract } from '../../lib/api/contracts';

function mockContract(status: 'active' | 'draft' | 'paused'): void {
  const detail = {
    contract: { id: 'c1', name: 'Acme Retainer', status },
    lines: [],
  } as unknown as ContractDetailData;
  vi.mocked(getContract).mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ data: detail }),
  } as Response);
}

describe('ContractWorkspace permission gating', () => {
  beforeEach(() => {
    state.permissions = [];
    window.location.hash = '';
    vi.clearAllMocks();
  });

  it('hides the Edit toggle on an active contract for a read-only viewer', async () => {
    state.permissions = [{ resource: 'contracts', action: 'read' }];
    mockContract('active');
    render(<ContractWorkspace contractId="c1" />);
    await screen.findByTestId('contract-workspace-title');
    expect(screen.queryByTestId('contract-edit-toggle')).toBeNull();
    expect(screen.queryByTestId('mock-contract-editor')).toBeNull();
    expect(screen.getByTestId('mock-contract-detail')).toBeInTheDocument();
  });

  it('shows the Edit toggle on an active contract for a writer', async () => {
    state.permissions = [{ resource: 'contracts', action: 'write' }];
    mockContract('active');
    render(<ContractWorkspace contractId="c1" />);
    await screen.findByTestId('contract-workspace-title');
    expect(screen.getByTestId('contract-edit-toggle')).toBeInTheDocument();
  });

  it('keeps the editing state of an active contract in the address', async () => {
    state.permissions = [{ resource: 'contracts', action: 'write' }];
    mockContract('active');
    window.location.hash = '#edit=1';
    render(<ContractWorkspace contractId="c1" />);
    expect(await screen.findByTestId('mock-contract-editor')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByTestId('contract-edit-toggle')); });
    expect(screen.getByTestId('mock-contract-detail')).toBeInTheDocument();
    expect(window.location.hash).toBe('');
    await act(async () => { fireEvent.click(screen.getByTestId('contract-edit-toggle')); });
    expect(screen.getByTestId('mock-contract-editor')).toBeInTheDocument();
    expect(window.location.hash).toBe('#edit=1');
  });

  it('stays in the editor when a link goes to a section of the same page', async () => {
    state.permissions = [{ resource: 'contracts', action: 'write' }];
    mockContract('active');
    window.location.hash = '#edit=1';
    render(<ContractWorkspace contractId="c1" />);
    await screen.findByTestId('mock-contract-editor');
    act(() => { window.location.hash = '#signed-agreements'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(screen.getByTestId('mock-contract-editor')).toBeInTheDocument();
    act(() => { window.location.hash = ''; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(screen.getByTestId('mock-contract-detail')).toBeInTheDocument();
  });

  it.each([['paused', 'write'], ['active', 'read']] as const)('an address with the editing state opens no editor on a %s contract for a holder of %s', async (status, action) => {
    state.permissions = [{ resource: 'contracts', action }];
    mockContract(status);
    window.location.hash = '#edit=1';
    render(<ContractWorkspace contractId="c1" />);
    expect(await screen.findByTestId('mock-contract-detail')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-contract-editor')).toBeNull();
  });

  it('does not drop a read-only viewer into the editor on a draft contract', async () => {
    state.permissions = [{ resource: 'contracts', action: 'read' }];
    mockContract('draft');
    render(<ContractWorkspace contractId="c1" />);
    await screen.findByTestId('contract-workspace-title');
    expect(screen.queryByTestId('mock-contract-editor')).toBeNull();
    expect(screen.getByTestId('mock-contract-detail')).toBeInTheDocument();
  });

  it('shows the editor for a writer on a draft contract', async () => {
    state.permissions = [{ resource: 'contracts', action: 'write' }];
    mockContract('draft');
    render(<ContractWorkspace contractId="c1" />);
    await waitFor(() => expect(screen.getByTestId('mock-contract-editor')).toBeInTheDocument());
  });

  // #9075 W2a (OD7 B): recording a client's signature is an agreements:send
  // act, no longer agreements:write. The server re-checks; this hides the entry.
  it('shows Record signed agreement to a holder of agreements:send', async () => {
    state.permissions = [{ resource: 'agreements', action: 'send' }];
    mockContract('active');
    render(<ContractWorkspace contractId="c1" />);
    await screen.findByTestId('contract-workspace-title');
    expect(screen.getByTestId('contract-record-signed-open')).toBeInTheDocument();
  });

  it('hides Record signed agreement from a holder of agreements:write alone', async () => {
    state.permissions = [{ resource: 'agreements', action: 'write' }];
    mockContract('active');
    render(<ContractWorkspace contractId="c1" />);
    await screen.findByTestId('contract-workspace-title');
    expect(screen.queryByTestId('contract-record-signed-open')).toBeNull();
  });
});
