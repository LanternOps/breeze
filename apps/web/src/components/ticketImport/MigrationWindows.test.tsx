import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const { fetchMock, toastMock } = vi.hoisted(() => ({ fetchMock: vi.fn(), toastMock: vi.fn() }));
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'u1', permissions: [] }, preferencesUnread: false };
  return {
    fetchWithAuth: fetchMock,
    registerOrgIdProvider: vi.fn(),
    useAuthStore: Object.assign((pick: (s: typeof state) => unknown) => pick(state), { getState: () => state, subscribe: () => () => {} }),
  };
});
const refused = vi.hoisted(() => new Set<string>());
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !refused.has(`${r}:${a}`) }) }));
vi.mock('../shared/Toast', () => ({ showToast: toastMock }));

import { writeLocalePreference } from '../../lib/appearance';
import { useOrgStore } from '../../stores/orgStore';
import MigrationWindowList from './MigrationWindows';
import CloseStep from './CloseStep';
import OrgTicketsTab from '../organizations/record/OrgTicketsTab';
import { ORG_A, WINDOW_ID, json, migrationWindow, sourceDetail } from './testFixtures';

const nameOfOrg = (id: string) => (id === ORG_A ? 'Acme' : id);

beforeEach(() => { vi.clearAllMocks(); refused.clear(); });

describe('MigrationWindowList (#8313 W6)', () => {
  it('lists every window with its counts and closes an open one after confirmation', async () => {
    fetchMock.mockResolvedValue(json(200, { data: migrationWindow({ status: 'closed' }), alreadyClosed: false }));
    const onChanged = vi.fn();
    render(<MigrationWindowList windows={[migrationWindow()]} loadError={null} onRetry={vi.fn()} nameOfOrg={nameOfOrg} onChanged={onChanged} />);
    expect(screen.getByTestId(`ticket-import-window-status-${WINDOW_ID}`)).toHaveTextContent('Open');
    expect(screen.getByTestId(`ticket-import-window-row-${WINDOW_ID}`)).toHaveTextContent('5 tickets, 9 comments, 1 files');
    fireEvent.click(screen.getByTestId(`ticket-import-window-close-${WINDOW_ID}`));
    fireEvent.click(await screen.findByTestId('ticket-import-window-close-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(`/migration-windows/${WINDOW_ID}/close`, expect.objectContaining({ method: 'POST', skipOrgIdInjection: true }));
  });

  it('says when there is none, or when they could not be read', () => {
    const { rerender } = render(<MigrationWindowList windows={[]} loadError={null} onRetry={vi.fn()} nameOfOrg={nameOfOrg} onChanged={vi.fn()} />);
    expect(screen.getByTestId('ticket-import-windows-empty')).toBeInTheDocument();
    rerender(<MigrationWindowList windows={[]} loadError={{ kind: 'error', retryable: true }} onRetry={vi.fn()} nameOfOrg={nameOfOrg} onChanged={vi.fn()} />);
    expect(screen.getByTestId('ticket-import-windows-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-import-windows-empty')).toBeNull();
  });

  it('a refusal names the missing access and offers no Retry', () => {
    render(<MigrationWindowList windows={[]} loadError={{ kind: 'forbidden', retryable: false }} onRetry={vi.fn()} nameOfOrg={nameOfOrg} onChanged={vi.fn()} />);
    expect(screen.getByTestId('ticket-import-windows-failed')).toHaveTextContent("Could not load the migration windows. You don't have permission to view this.");
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});

describe('CloseStep (#8313 W6)', () => {
  it('closes the source\'s open window, showing what it imported so far', async () => {
    fetchMock.mockResolvedValue(json(200, { data: migrationWindow({ status: 'closed' }), alreadyClosed: false }));
    const onClosed = vi.fn();
    render(<CloseStep source={sourceDetail()} latestWindow={migrationWindow()} runActive nameOfOrg={nameOfOrg} onClosed={onClosed} onManageSource={vi.fn()} />);
    expect(screen.getByTestId('ticket-import-close-run-active')).toBeInTheDocument();
    expect(screen.getByTestId(`ticket-import-window-total-tickets-${WINDOW_ID}`)).toHaveTextContent('5');
    fireEvent.click(screen.getByTestId(`ticket-import-window-close-${WINDOW_ID}`));
    fireEvent.click(await screen.findByTestId('ticket-import-window-close-confirm'));
    await waitFor(() => expect(onClosed).toHaveBeenCalled());
  });

  it('shows the closed window\'s summary and the after-cutover steps', () => {
    const onManageSource = vi.fn();
    render(<CloseStep source={sourceDetail()} latestWindow={migrationWindow({ status: 'closed', closedReason: 'closed_by_admin', closedAt: '2026-11-14T00:00:00.000Z' })}
      runActive={false} nameOfOrg={nameOfOrg} onClosed={vi.fn()} onManageSource={onManageSource} />);
    expect(screen.getByTestId('ticket-import-close-summary')).toHaveTextContent('closed by an administrator');
    expect(screen.getByTestId(`ticket-import-window-summary-${WINDOW_ID}`)).toHaveTextContent('Acme');
    fireEvent.click(screen.getByTestId('ticket-import-close-manage-source'));
    expect(onManageSource).toHaveBeenCalled();
  });

  it('says when the source has no window', () => {
    render(<CloseStep source={sourceDetail()} latestWindow={null} runActive={false} nameOfOrg={nameOfOrg} onClosed={vi.fn()} onManageSource={vi.fn()} />);
    expect(screen.getByTestId('ticket-import-close-no-window')).toBeInTheDocument();
  });
});

describe('MigrationWindowList — organizations and numbers', () => {
  const show = (over = {}) => {
    render(<MigrationWindowList windows={[migrationWindow(over)]} loadError={null} onRetry={vi.fn()} nameOfOrg={nameOfOrg} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByTestId(`ticket-import-window-toggle-${WINDOW_ID}`));
  };
  const counts = (orgId: string, n = 5) => ({ counts: { orgs: [{ orgId, ticketsImported: n, commentsImported: 9, attachmentsImported: 1 }], ticketsImported: n, commentsImported: 9, attachmentsImported: 1 } });

  it('an organization opens its record', () => {
    show();
    expect(screen.getByRole('link', { name: 'Acme' })).toHaveAttribute('href', `/organizations/${ORG_A}`);
  });

  it('an organization without a known name is not a link', () => {
    show(counts('org-gone'));
    expect(screen.getByText('org-gone')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('writes numbers as the rest of the console does', () => {
    writeLocalePreference('de-DE');
    try {
      show(counts(ORG_A, 12345));
      expect(screen.getByTestId(`ticket-import-window-total-tickets-${WINDOW_ID}`)).toHaveTextContent('12.345');
    } finally {
      writeLocalePreference('en');
    }
  });

  it('the imported tickets of an organization open from its row, in every status', async () => {
    show();
    const href = screen.getByRole('link', { name: 'Imported tickets of Acme' }).getAttribute('href')!;
    expect(href.split('#')[0]).toBe(`/organizations/${ORG_A}`);
    // What the page behind the link then asks the server for.
    window.history.replaceState(null, '', href);
    fetchMock.mockResolvedValue(json(200, { data: [] }));
    const orgFetch = vi.fn(async (_path: string) => json(200, { data: [], pagination: { total: 0 } }));
    render(<OrgTicketsTab orgId={ORG_A} orgFetch={orgFetch as never} />);
    await waitFor(() => expect(orgFetch).toHaveBeenCalled());
    const query = new URLSearchParams(orgFetch.mock.calls[0]![0].split('?')[1]);
    expect(query.get('imported')).toBe('true');
    expect(query.get('showMerged')).toBe('true');
    expect(query.has('statusGroup')).toBe(false);
    expect(query.has('status')).toBe(false);
  });

  it('says which tickets the link shows', () => {
    show();
    expect(screen.getByTestId(`ticket-import-window-links-note-${WINDOW_ID}`)).toHaveTextContent(
      'The links open every imported ticket of an organization, of all windows and including merged ones. Deleted tickets are not listed.',
    );
  });

  it.each([['off', false], ['external', true], ['native', true]] as const)('service management %s: the link is there only when the tab is', (mode, there) => {
    useOrgStore.setState({ serviceManagementMode: mode });
    try {
      show();
      expect(screen.queryByRole('link', { name: 'Imported tickets of Acme' }) !== null).toBe(there);
      expect(screen.queryByTestId(`ticket-import-window-links-note-${WINDOW_ID}`) !== null).toBe(there);
    } finally {
      useOrgStore.setState({ serviceManagementMode: 'native' });
    }
  });

  it('an organization with no imported ticket has no such link', () => {
    show(counts(ORG_A, 0));
    expect(screen.queryByRole('link', { name: /Imported tickets/ })).toBeNull();
  });

  it('without the right to read tickets there is no link to them', () => {
    refused.add('tickets:read');
    show();
    expect(screen.queryByRole('link', { name: /Imported tickets/ })).toBeNull();
  });
});
