import '@/lib/i18n';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import RecommendationsPage from './RecommendationsPage';

const TOTAL = 120;
const answer = (body: unknown, status = 200) =>
  ({ ok: status < 300, status, statusText: String(status), json: async () => body }) as unknown as Response;
const pageOf = (page: number) => {
  const first = (page - 1) * 50 + 1;
  const count = Math.min(50, TOTAL - first + 1);
  return answer({
    data: Array.from({ length: count }, (_, i) => ({
      id: `rec-${first + i}`, title: `Recommendation ${first + i}`, description: 'd', priority: 'low', category: 'firewall',
      status: 'open', impact: 'low', effort: 'low', affectedDevices: 1, steps: [],
    })),
    pagination: { page, limit: 50, total: TOTAL, totalPages: 3 },
    summary: null,
  });
};
const pageAsked = (url: string) => Number(new URL(url, 'http://example.com').searchParams.get('page') ?? 1);
const isList = (url: string) => !url.includes('status=open');
/** How often that page of the list was asked for. */
const reads = (page: number) =>
  fetchWithAuth.mock.calls.filter(([url]) => isList(String(url)) && pageAsked(String(url)) === page).length;

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => (isList(url) ? pageOf(pageAsked(url)) : answer({ data: [] })));
});

/** The region of the pager that reads the range out. */
const range = () => within(screen.getByRole('navigation', { name: 'Pagination' })).getByRole('status');
const button = (name: string) => screen.getByRole('button', { name });

describe('RecommendationsPage by keyboard', () => {
  it('Next keeps the focus up to the last page, and the rows shown are read out', async () => {
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    await screen.findByText('Recommendation 1');
    const status = range();
    expect(status).toHaveTextContent('1–50 of 120');
    expect(button('Previous page')).toHaveAttribute('aria-disabled', 'true');

    button('Previous page').focus();
    // The numbers of the three pages are between them.
    for (let i = 0; i < 4; i += 1) await user.tab();
    expect(button('Next page')).toHaveFocus();
    await user.keyboard('{Enter}');
    await screen.findByText('Recommendation 51');
    expect(range()).toBe(status);
    expect(status).toHaveTextContent('51–100 of 120');
    expect(button('Next page')).toHaveFocus();

    await user.keyboard('{Enter}');
    await screen.findByText('Recommendation 120');
    expect(status).toHaveTextContent('101–120 of 120');
    expect(button('Next page')).toHaveFocus();
    expect(button('Next page')).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(reads(3)).toBe(1);
    expect(reads(4)).toBe(0);
  });

  it('a second press while a page is read does nothing, and the range is read out once', async () => {
    let arrive!: (response: Response) => void;
    fetchWithAuth.mockImplementation((url: string) => {
      if (!isList(url)) return Promise.resolve(answer({ data: [] }));
      return pageAsked(url) === 2 ? new Promise((resolve) => { arrive = resolve; }) : Promise.resolve(pageOf(pageAsked(url)));
    });
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    await screen.findByText('Recommendation 1');
    button('Next page').focus();
    const said: string[] = [];
    const watch = new MutationObserver(() => said.push(range().textContent ?? ''));
    watch.observe(range(), { childList: true, subtree: true, characterData: true });
    await user.keyboard('{Enter}');
    await waitFor(() => expect(reads(2)).toBe(1));
    await user.keyboard('{Enter}');
    expect(reads(3)).toBe(0);
    await act(async () => arrive(pageOf(2)));
    await screen.findByText('Recommendation 51');
    expect(said).toEqual(['51–100 of 120']);
    watch.disconnect();
    expect(button('Next page')).toHaveFocus();
  });

  it('a page that cannot be read leaves the focus and the way back, and claims no range', async () => {
    fetchWithAuth.mockImplementation(async (url: string) =>
      (!isList(url) ? answer({ data: [] }) : pageAsked(url) === 2 ? answer({}, 500) : pageOf(pageAsked(url))));
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    await screen.findByText('Recommendation 1');
    button('Next page').focus();
    await user.keyboard('{Enter}');
    await screen.findByTestId('recommendations-error');
    expect(button('Next page')).toHaveFocus();
    expect(range().textContent).toBe('Page 2');
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(button('Previous page')).toHaveFocus();
    await user.keyboard('{Enter}');
    await screen.findByText('Recommendation 1');
    expect(range()).toHaveTextContent('1–50 of 120');
  });

  it('Refresh keeps the focus, and does not read the same range out again', async () => {
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    await screen.findByText('Recommendation 1');
    const changes = vi.fn();
    const watch = new MutationObserver(changes);
    watch.observe(range(), { childList: true, subtree: true, characterData: true });
    button('Refresh').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(reads(1)).toBe(2));
    await waitFor(() => expect(button('Refresh')).not.toHaveAttribute('aria-busy'));
    expect(button('Refresh')).toHaveFocus();
    watch.disconnect();
    expect(changes).not.toHaveBeenCalled();
  });
});
