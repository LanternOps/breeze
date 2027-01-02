import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PamRulesTab from './PamRulesTab';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import type { PamRule } from './types';
import { onDesktop } from './desktopTestKit';

onDesktop();

type Perm = { resource: string; action: string };

// Mutable grant set the mocked auth store reads from — same shape as
// InvoiceEditor.permissions.test.tsx. Covers the NEGATIVE gating branch (PR
// review fix): a caller without pam:manage_policy must not see Add rule,
// per-row Edit/Delete/Re-approve, or the Default verdict config control. The
// wildcard-positive sibling (PamRulesTab.test.tsx) never exercises this path.
const state = vi.hoisted(() => ({ permissions: [] as Perm[] | undefined }));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: Perm[] | undefined } }) => unknown) => selector({ user: { permissions: state.permissions } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

function makeJsonResponse(payload: unknown, ok = true, status = ok ? 200 : 500): Response {
  return { ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) } as unknown as Response;
}

const suspendedRule: PamRule = {
  id: 'rule-suspended',
  orgId: 'org-1',
  name: 'Auto-elevate installer',
  enabled: true,
  priority: 10,
  matchSigner: 'Acme Corp',
  verdict: 'require_approval',
  suspendedVerdict: 'auto_approve',
  reapprovedAt: null,
  reapprovedByUserId: null,
  createdAt: '2026-06-10T00:00:00.000Z',
  updatedAt: '2026-06-10T00:00:00.000Z',
};

function installFetchRoutes(rules: PamRule[]) {
  fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url.startsWith('/orgs/organizations')) return makeJsonResponse({ data: [{ id: 'org-1', name: 'Acme' }] });
    if (url.startsWith('/orgs/sites')) return makeJsonResponse({ data: [] });
    if (url === '/pam/config' && method === 'GET') {
      return makeJsonResponse({ success: true, config: { orgId: 'org-1', defaultUnmatchedVerdict: 'require_approval' } });
    }
    return makeJsonResponse({ success: true, rules });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.permissions = [{ resource: 'devices', action: 'execute' }];
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false });
});

describe('PamRulesTab — permission gating (pam:manage_policy)', () => {
  it('without pam:manage_policy: hides Add rule, per-row Edit/Delete/Re-approve, and disables the Default verdict control', async () => {
    installFetchRoutes([suspendedRule]);
    render(<PamRulesTab />);
    await waitFor(() => screen.getByTestId('pam-rule-row-rule-suspended'));

    expect(screen.queryByTestId('pam-add-rule-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pam-rule-edit-rule-suspended')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pam-rule-delete-rule-suspended')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pam-rule-reapprove-rule-suspended')).not.toBeInTheDocument();
    // The suspended badge itself is informational, not a write control — stays visible.
    expect(screen.getByTestId('pam-rule-suspended-badge-rule-suspended')).toBeInTheDocument();
    expect(screen.getByTestId('pam-default-unmatched-verdict')).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Enabled: Auto-elevate installer' })).toBeDisabled();
  });

  it('with pam:manage_policy: shows Add rule, per-row Edit/Delete/Re-approve, and enables the Default verdict control', async () => {
    state.permissions = [{ resource: 'pam', action: 'manage_policy' }];
    installFetchRoutes([suspendedRule]);
    render(<PamRulesTab />);
    await waitFor(() => screen.getByTestId('pam-rule-row-rule-suspended'));

    expect(screen.getByTestId('pam-add-rule-btn')).toBeInTheDocument();
    expect(screen.getByTestId('pam-rule-edit-rule-suspended')).toBeInTheDocument();
    expect(screen.getByTestId('pam-rule-delete-rule-suspended')).toBeInTheDocument();
    expect(screen.getByTestId('pam-rule-reapprove-rule-suspended')).toBeInTheDocument();
    expect(screen.getByTestId('pam-default-unmatched-verdict')).not.toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Enabled: Auto-elevate installer' })).not.toBeDisabled();
  });

  const WHY = 'Only users with the pam.manage_policy permission can change the rules and the default verdict.';

  it('says in one line which permission is missing, and each locked switch says it too', async () => {
    installFetchRoutes([suspendedRule]);
    render(<PamRulesTab />);
    expect(await screen.findByText(WHY)).toBeInTheDocument();
    expect(await screen.findByRole('switch')).toHaveAttribute('title', WHY);
  });

  it('says nothing to a person who has it, nor while the permissions are not known yet', async () => {
    installFetchRoutes([suspendedRule]);
    state.permissions = undefined;
    const { unmount } = render(<PamRulesTab />);
    expect(await screen.findByRole('switch')).not.toHaveAttribute('title');
    expect(screen.queryByText(WHY)).toBeNull();
    unmount();
    state.permissions = [{ resource: 'pam', action: 'manage_policy' }];
    render(<PamRulesTab />);
    expect(await screen.findByRole('switch')).not.toHaveAttribute('title');
    expect(screen.queryByText(WHY)).toBeNull();
  });

  it('still says that the verdict could not be read again when the permission is taken away meanwhile', async () => {
    state.permissions = [{ resource: 'pam', action: 'manage_policy' }];
    installFetchRoutes([]);
    const user = userEvent.setup();
    const { rerender } = render(<PamRulesTab />);
    await user.selectOptions(await screen.findByTestId('pam-default-unmatched-verdict'), 'auto_deny');
    fetchWithAuthMock.mockImplementation(async () => makeJsonResponse({ error: 'x' }, false, 503));
    await user.click(screen.getByTestId('pam-default-verdict-save'));
    expect(await screen.findByTestId('pam-default-verdict-unsure')).toBeInTheDocument();
    state.permissions = [];
    rerender(<PamRulesTab liveTick={0} />);
    expect(screen.getByTestId('pam-default-unmatched-verdict')).toBeDisabled();
    expect(screen.getByTestId('pam-default-verdict-unsure')).toBeInTheDocument();
  });
});
