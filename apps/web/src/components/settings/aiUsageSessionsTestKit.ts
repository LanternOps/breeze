import { screen } from '@testing-library/react';
import { vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import type { SessionRow } from './AiUsageSessions';

export const aiSession = (n: number, over: Partial<SessionRow> = {}): SessionRow => ({
  id: `s${n}`, userId: 'u', title: `Chat ${n}`, model: 'claude-x', turnCount: 1, totalCostCents: 1, status: 'closed',
  flaggedAt: null, flaggedBy: null, flagReason: null, createdAt: '2026-12-20T10:00:00.000Z', ...over,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const period = { inputTokens: 10, outputTokens: 20, totalCostCents: 5, messageCount: 1 };

/** Serves the sessions by `limit`, `offset` and `flagged`, as the route does. `answer` takes a request over. */
export function serveSessions(rows: readonly SessionRow[], answer?: (query: URLSearchParams) => Promise<Response> | undefined): void {
  vi.mocked(fetchWithAuth).mockImplementation(async (input) => {
    const url = new URL(String(input), 'http://x');
    if (url.pathname === '/ai/usage') return json({ daily: period, monthly: period, budget: null });
    if (url.pathname === '/ai/sessions/s1') return json({ session: {}, messages: [] });
    if (url.pathname !== '/ai/admin/sessions') return json({ data: [] });
    const own = answer?.(url.searchParams);
    if (own) return own;
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const wanted = url.searchParams.has('flagged') ? rows.filter((row) => row.flaggedAt) : rows;
    return json({ data: wanted.slice(offset, offset + Number(url.searchParams.get('limit'))) });
  });
}

export const sessionRequests = (): string[] =>
  vi.mocked(fetchWithAuth).mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/ai/admin/sessions'));

/** The table row of a session. The same session is also a card for a phone, which is left out here. */
export async function sessionRow(title: string): Promise<HTMLElement> {
  const found = await screen.findAllByText(title);
  const row = found.map((element) => element.closest('tr')).find((tr) => tr !== null);
  if (!row) throw new Error(`no table row holds "${title}"`);
  return row;
}
export const listsSession = (title: string): boolean => screen.queryAllByText(title).some((element) => element.closest('tr') !== null);
