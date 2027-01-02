import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

import AuditLogViewer from './AuditLogViewer';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

const request = vi.mocked(fetchWithAuth);
const exported = () => request.mock.calls.some(([url]) => String(url).includes('/audit-logs/export'));
const REASON = "Your role doesn't have the permission for this.";
const signIn = (grants: string[] | undefined) =>
  useAuthStore.setState({
    user: {
      id: 'u-1', email: 'reader@example.com', name: 'Reader',
      permissions: grants?.map((grant) => ({ resource: grant.split(':')[0]!, action: grant.split(':')[1]! })),
    } as never,
  });
const button = () => screen.findByRole('button', { name: 'Export Logs' });

describe('Export Logs asks for audit:export', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/audit');
    request.mockReset();
    request.mockImplementation(async () => new Response(JSON.stringify({ data: [], pagination: { total: 0, totalPages: 1 } })));
  });

  it.each([['the page', undefined], ['the tab of an organization', 'org-1']])('is off with the reason on %s', async (_place, orgId) => {
    signIn(['audit:read']);
    render(<AuditLogViewer orgId={orgId} />);
    await screen.findByTestId('audit-empty');
    const exportLogs = await button();
    expect(exportLogs).toHaveAttribute('aria-disabled', 'true');
    expect(exportLogs).toHaveAccessibleDescription(REASON);
    expect(screen.getByText(REASON)).toBeVisible();
    // What an export writes does not concern a person who gets none.
    expect(screen.queryByTestId('audit-export-note')).toBeNull();
    fireEvent.click(exportLogs);
    await act(async () => {});
    expect(exported()).toBe(false);
  });

  it('claims nothing while the permissions are not known', async () => {
    signIn(undefined);
    render(<AuditLogViewer />);
    expect(await button()).not.toHaveAttribute('aria-disabled');
    expect(screen.queryByText(REASON)).toBeNull();
  });

  it('exports with the permission', async () => {
    signIn(['audit:read', 'audit:export']);
    render(<AuditLogViewer />);
    await screen.findByTestId('audit-empty');
    expect(screen.queryByText(REASON)).toBeNull();
    fireEvent.click(await button());
    await waitFor(() => expect(exported()).toBe(true));
  });
});
