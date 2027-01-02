/** "Start scan" by keyboard and screen reader. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { expectReady, expectWaiting, held } from '@/testUtils/waitingButton';
import { useAuthStore } from '@/stores/auth';
import ToastContainer from '../shared/Toast';
import { answer, serve, type Handler } from './readStatesTestKit';
import SecurityScanManager from './SecurityScanManager';

const options: Handler = () => answer({
  data: ['pc-1', 'pc-2'].map((id) => ({ id, hostname: id, displayName: null, osType: 'windows', status: 'online', siteId: 's', orgId: 'o1' })),
  page: { hasMore: false, nextCursor: null, total: 2, limit: 50 },
});
const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST').length;

beforeEach(() => {
  window.location.hash = '';
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

async function ready(scan: Handler) {
  serve(fetchWithAuth, { '/devices/options': options, '/security/scan/': scan });
  render(<><SecurityScanManager /><ToastContainer /></>);
  for (const name of [/pc-1/, /pc-2/]) fireEvent.click(await screen.findByRole('checkbox', { name }));
  const start = screen.getByRole('button', { name: 'Start scan' });
  await waitFor(() => expect(start).toBeEnabled());
  start.focus();
  return { start, user: userEvent.setup() };
}

describe('Start scan', () => {
  it('keeps the focus while it sends and after it, and a second press starts nothing more', async () => {
    const { promise, answer: arrive } = held<void>();
    const { start, user } = await ready(async () => { await promise; return answer({ id: 's1' }); });
    const said = screen.getAllByRole('status');
    await user.keyboard('{Enter}');
    expectWaiting(start);
    await user.keyboard('{Enter}');
    expect(posts()).toBe(2);
    await act(async () => arrive());
    await waitFor(() => expectReady(start));
    expect(start).toHaveFocus();
    // Once, in a region that was there before.
    await waitFor(() => expect(said.filter((region) => region.textContent?.includes('2 scans queued'))).toHaveLength(1));
  });

  it.each([
    ['all', () => true, 'All 2 scan requests failed'],
    ['some', (url: string) => url.endsWith('pc-2'), '1 of 2 scan requests failed'],
  ] as const)('reads out that %s failed in a region that was there before, and again after another try', async (_name, fails, text) => {
    const { start, user } = await ready((url) => (fails(url) ? answer({ error: 'x' }, 500) : answer({ id: 's' })));
    const region = screen.getByTestId('scan-start-error');
    expect(region).toHaveAttribute('role', 'alert');
    expect(region).toBeEmptyDOMElement();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(region).toHaveTextContent(text));
    expect(start).toHaveFocus();
    const seen: string[] = [];
    const watch = new MutationObserver(() => seen.push(region.textContent ?? ''));
    watch.observe(region, { childList: true, subtree: true });
    await user.keyboard('{Enter}');
    await waitFor(() => expect(seen.at(-1)).toContain(text));
    watch.disconnect();
    expect(seen[0]).toBe('');
  });

  it('speaks of one failed request in the singular', async () => {
    const { start, user } = await ready(() => answer({ error: 'x' }, 500));
    fireEvent.click(screen.getByRole('checkbox', { name: /pc-2/ }));
    start.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('scan-start-error')).toHaveTextContent('The scan request failed'));
    expect(posts()).toBe(1);
  });

  it('says under the button that the scans failed, once, with the reason of the server', async () => {
    const { start, user } = await ready(() => answer({ error: 'The device is being moved' }, 409));
    const region = screen.getByTestId('scan-start-error');
    expect(start.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(start.parentElement!.nextElementSibling).toBe(region);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(region).toHaveTextContent('All 2 scan requests failed The device is being moved'));
    expect(screen.getAllByText(/The device is being moved/)).toHaveLength(1);
    expect(screen.getAllByRole('alert').filter((el) => el.textContent)).toEqual([region]);
  });

  it('a refusal keeps its own message, and no answer at all adds no reason', async () => {
    const { user } = await ready(async (url) => {
      if (url.endsWith('pc-1')) return answer({ error: 'This device is not trusted yet' }, 403);
      throw new TypeError('Failed to fetch');
    });
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('scan-start-error')).toHaveTextContent('All 2 scan requests failed'));
    const messages = screen.getAllByRole('alert').filter((el) => el.textContent && el.dataset.testid !== 'scan-start-error');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toHaveTextContent('This device is not trusted yet');
    expect(screen.queryByText(/Scan request failed|Failed to fetch/)).toBeNull();
  });

  it('tells each reason once when the devices are refused for different ones', async () => {
    const reasons: Record<string, string> = { 'pc-1': 'The device is being moved', 'pc-2': 'A scan is running already' };
    const { user } = await ready((url) => answer({ error: reasons[url.split('/').at(-1)!] }, 409));
    await user.keyboard('{Enter}');
    const region = screen.getByTestId('scan-start-error');
    await waitFor(() => expect(region).toHaveTextContent('All 2 scan requests failed'));
    for (const reason of Object.values(reasons)) expect(region.textContent!.split(reason)).toHaveLength(2);
  });
});
