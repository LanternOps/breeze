/**
 * The four queues of platform administration in each state that is not rows:
 * being read, failed, empty, nothing found, not allowed. Each says something of
 * its own, and none of them another.
 */
import '@/lib/i18n';
import type { ComponentType } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth';
import AccountDeletionRequestsList from './AccountDeletionRequestsList';
import SendingDomainsAdmin from './SendingDomainsAdmin';
import TrustQueue from './TrustQueue';
import WispAdminPage from './WispAdminPage';
import { answer, wispPartner } from './adminPagesTestServer';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

interface Queue {
  name: string;
  Page: ComponentType;
  /** What tells each state, by test id. Where words stand beside it, it holds them. */
  reading: string;
  failed: [testId: string, text: string];
  empty: [testId: string, text: string];
  /** No partner, domain or request at all. */
  none: unknown;
  /** An address that finds nothing of what the server has. The trust queue has neither a search nor a filter. */
  search?: { hash: string; finds: unknown; says: [testId: string, text: string] };
  refused: string;
}
const QUEUES: Queue[] = [
  {
    name: 'account deletion requests', Page: AccountDeletionRequestsList,
    reading: 'deletion-requests-state-loading',
    failed: ['deletion-requests-state-error', 'boom'],
    empty: ['deletion-requests-empty', 'No requests with the status “Pending”'], none: { requests: [], total: 0 },
    search: { hash: '#class=completed', finds: { requests: [], total: 0 }, says: ['deletion-requests-empty', 'No requests with the status “Completed”'] },
    refused: 'Not allowed',
  },
  {
    name: 'sending domains', Page: SendingDomainsAdmin,
    reading: 'sending-domains-admin-state-loading',
    failed: ['sending-domains-admin-state-error', 'boom'],
    empty: ['sending-domains-admin-empty', 'No partner has added a sending domain yet.'], none: { data: [], total: 0 },
    search: { hash: '#q=zzz', finds: { data: [], total: 0 }, says: ['sending-domains-admin-state-no-match', 'No sending domains match'] },
    refused: 'Only platform administrators can open this page.',
  },
  {
    name: 'trust queue', Page: TrustQueue,
    reading: 'trust-queue-loading',
    failed: ['trust-queue-error', 'Unable to load the partner trust queue'],
    empty: ['trust-queue-empty', 'The trust queue is empty'], none: { partners: [], nextCursor: null },
    refused: 'Only platform administrators can open this page.',
  },
  {
    name: 'Wisp', Page: WispAdminPage,
    reading: 'wisp-admin-state-loading',
    failed: ['wisp-admin-error', 'Failed to load the Wisp overview'],
    empty: ['wisp-admin-empty', 'No partners have Wisp grants yet'], none: { partners: [] },
    search: { hash: '#q=zzz', finds: { partners: [wispPartner()] }, says: ['wisp-admin-state-no-match', 'No partners match'] },
    refused: 'Only platform administrators can open this page.',
  },
];

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/admin/queue');
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
  fetchMock.mockReset();
});

describe.each(QUEUES)('$name', ({ Page, reading, failed, empty, none, search, refused }) => {
  /** The states that are on the page, and that no rows are. */
  const states = () => {
    expect(screen.queryByRole('table')).toBeNull();
    const all = [reading, failed[0], empty[0], ...(search ? [search.says[0]] : [])];
    return [...new Set(all)].filter((testId) => screen.queryByTestId(testId)).concat(screen.queryByText(refused) ? [refused] : []);
  };

  it('being read', async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    render(<Page />);
    await screen.findByTestId(reading);
    expect(states()).toEqual([reading]);
  });

  it('failed: says so, and reads again', async () => {
    fetchMock.mockImplementation(async () => answer({ error: 'boom' }, 500));
    render(<Page />);
    expect(await screen.findByTestId(failed[0])).toHaveTextContent(failed[1]);
    expect(states()).toEqual([failed[0]]);
    fetchMock.mockImplementation(async () => answer(none));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByTestId(empty[0]);
    expect(states()).toEqual([empty[0]]);
  });

  it('empty', async () => {
    fetchMock.mockImplementation(async () => answer(none));
    render(<Page />);
    expect(await screen.findByTestId(empty[0])).toHaveTextContent(empty[1]);
    expect(states()).toEqual([empty[0]]);
  });

  if (search) {
    it('nothing found', async () => {
      window.history.replaceState(null, '', `/admin/queue${search.hash}`);
      fetchMock.mockImplementation(async () => answer(search.finds));
      render(<Page />);
      expect(await screen.findByTestId(search.says[0])).toHaveTextContent(search.says[1]);
      expect(states()).toEqual([search.says[0]]);
    });
  }

  it('not allowed', async () => {
    fetchMock.mockImplementation(async () => answer({ error: 'No' }, 403));
    render(<Page />);
    await screen.findByText(refused);
    expect(states()).toEqual([refused]);
  });
});
