import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }), fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ loginPathWithNext: () => '/login' }));
vi.mock('../../lib/runAction', () => ({
  runAction: async (o: { request: () => Promise<Response> }) => {
    const r = await o.request();
    return r.json().catch(() => null);
  },
  handleActionError: vi.fn(),
}));

import AiReplyDisclosureCard from './AiReplyDisclosureCard';

function jsonRes(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body } as unknown as Response;
}

const STORED = 'Acme uses an AI assistant for routine requests; reply to reach a person.';

function routeFetch(line: string | null) {
  fetchWithAuth.mockImplementation((url: string) => {
    if (url === '/ticket-config') return Promise.resolve(jsonRes({ data: { inbound: {}, aiReplies: { line } } }));
    if (url === '/orgs/partners/me') return Promise.resolve(jsonRes({ id: 'p-1' }));
    return Promise.resolve(jsonRes({ data: [] }));
  });
}

function patchBody() {
  const call = fetchWithAuth.mock.calls.find((c) => c[0] === '/orgs/partners/me');
  return call ? JSON.parse((call[1] as { body: string }).body) : null;
}

beforeEach(() => fetchWithAuth.mockReset());

describe('AiReplyDisclosureCard', () => {
  it('shows the stored line and the locked prefix', async () => {
    routeFetch(STORED);
    render(<AiReplyDisclosureCard />);
    const input = (await screen.findByTestId('ai-reply-disclosure-line')) as HTMLInputElement;
    expect(input.value).toBe(STORED);
    expect(screen.getByTestId('ai-reply-disclosure-card').textContent).toContain('AI assistant ·');
  });

  it('saves a valid line without a revision', async () => {
    routeFetch(null);
    render(<AiReplyDisclosureCard />);
    const input = await screen.findByTestId('ai-reply-disclosure-line');
    fireEvent.change(input, { target: { value: STORED } });
    fireEvent.click(screen.getByTestId('ai-reply-disclosure-save'));
    await waitFor(() => expect(patchBody()).not.toBeNull());
    expect(patchBody()).toEqual({ settings: { ticketing: { aiReplies: { line: STORED } } } });
  });

  it('saves null for an empty input', async () => {
    routeFetch(STORED);
    render(<AiReplyDisclosureCard />);
    const input = await screen.findByTestId('ai-reply-disclosure-line');
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.click(screen.getByTestId('ai-reply-disclosure-save'));
    await waitFor(() => expect(patchBody()).not.toBeNull());
    expect(patchBody().settings.ticketing.aiReplies.line).toBeNull();
  });

  it.each([
    ['too short', 'Too short'],
    ['a URL', 'We use an AI assistant, see https://example.com for more'],
    ['a www link', 'We use an AI assistant, see www.example.com for more'],
    ['a template token', 'We use {{an}} AI assistant for routine requests'],
    ['too long', 'x'.repeat(251)],
  ])('rejects %s inline and does not save', async (_n, value) => {
    routeFetch(null);
    render(<AiReplyDisclosureCard />);
    const input = await screen.findByTestId('ai-reply-disclosure-line');
    fireEvent.change(input, { target: { value } });
    fireEvent.click(screen.getByTestId('ai-reply-disclosure-save'));
    expect(await screen.findByTestId('ai-reply-disclosure-error')).toBeInTheDocument();
    expect(patchBody()).toBeNull();
  });
});
