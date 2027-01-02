import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock, user } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  user: { current: {} as { id: string; permissions: { resource: string; action: string }[] } },
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: fetchMock,
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: user.current }),
}));
vi.mock('../shared/MaturityBadge', () => ({ default: () => null }));

import DevicePlaybookHistory from './DevicePlaybookHistory';

const SESSION = '11111111-1111-4111-8111-111111111111';
const OLD_REASON = 'Automatically cancelled: no update for 2+ hours';
const NEW_REASON = 'Started in a chat; its end is not recorded.';
const SENTENCE = 'Breeze does not record when a run in a chat is finished.';

const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const chatRun = {
  id: 'run-1', status: 'cancelled', currentStepIndex: 0, steps: [], rollbackExecuted: false, triggeredBy: 'ai',
  triggeredByUserId: 'me', errorMessage: OLD_REASON, startedAt: null, completedAt: '2026-07-01T02:30:00Z',
  createdAt: '2026-07-01T00:00:00Z', context: { variables: {} },
};
let answerSession: () => Promise<Response>;

async function show(overrides: Record<string, unknown> = {}) {
  fetchMock.mockImplementation(async (url: string) => (url.startsWith('/ai/sessions/')
    ? answerSession()
    : json(200, { executions: [{ execution: { ...chatRun, ...overrides }, playbook: { id: 'p', name: 'Free disk space', category: 'disk' }, device: null }] })));
  const view = render(<DevicePlaybookHistory deviceId="d1" />);
  const row = await screen.findByRole('button', { name: /Free disk space/ });
  return { ...view, row };
}
const sessionReads = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/ai/sessions/'));
const link = () => screen.queryByRole('link', { name: 'Open the conversation' });

beforeEach(() => {
  fetchMock.mockReset();
  user.current = { id: 'me', permissions: [{ resource: 'ai_sessions', action: 'use' }] };
  answerSession = async () => json(200, { session: { id: SESSION, type: 'general', status: 'active', orgId: 'o' }, messages: [] });
});

describe('DevicePlaybookHistory, what started a run', () => {
  it.each([['ai', 'AI'], ['manual', 'Manual'], ['something_new', 'something_new']])('says for "%s": %s', async (triggeredBy, word) => {
    const { row } = await show({ triggeredBy });
    expect(row).toHaveTextContent(`Triggered by: ${word}`);
  });
});

describe('DevicePlaybookHistory, a run that was started in a chat (#14905)', () => {
  it.each([
    ['cancelled by the clean-up of before', {}],
    ['cancelled by the clean-up of today', { errorMessage: NEW_REASON }],
    ['not cleaned up yet', { status: 'pending', errorMessage: null, completedAt: null }],
    ['known by its conversation alone', { triggeredByUserId: null, context: { conversationId: SESSION } }],
  ])('%s, says so and claims no end', async (_name, overrides) => {
    const { row } = await show(overrides);
    expect(row).toHaveTextContent('Started in a chat');
    expect(row).toHaveTextContent(SENTENCE);
    fireEvent.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    for (const claim of ['Cancelled', 'Pending', 'Duration']) expect(row).not.toHaveTextContent(claim);
    expect(screen.queryByText(OLD_REASON)).toBeNull();
    expect(screen.queryByText(NEW_REASON)).toBeNull();
  });

  it.each([
    ['the program carried it out', { startedAt: '2026-07-01T00:00:00Z' }, 'Cancelled'],
    ['it has results of steps', { steps: [{ stepIndex: 0, stepName: 'Check', status: 'completed' }] }, 'Cancelled'],
    ['something else started it', { triggeredBy: 'alert' }, 'Cancelled'],
    ['an agent made it, with no person and no conversation', { triggeredByUserId: null }, 'Cancelled'],
    ['somebody cancelled it with a reason', { errorMessage: 'Not needed' }, 'Cancelled'],
    ['it has an end', { status: 'completed', errorMessage: null }, 'Completed'],
  ])('stays as it was when %s', async (_name, overrides, status) => {
    const { row } = await show(overrides);
    expect(row).toHaveTextContent(status);
    expect(row).not.toHaveTextContent('Started in a chat');
    expect(row).not.toHaveTextContent(SENTENCE);
  });

  it('links to its conversation once it is known to open', async () => {
    const { row } = await show({ context: { conversationId: SESSION } });
    expect(sessionReads()).toHaveLength(0);
    fireEvent.click(row);
    await waitFor(() => expect(link()).toHaveAttribute('href', `/ai/chat#session=${SESSION}`));
  });

  it.each<[string, () => Promise<Response>]>([
    ['is gone', async () => json(404)],
    ['could not be read', async () => json(500)],
    ['is closed', async () => json(200, { session: { id: SESSION, type: 'general', status: 'expired' }, messages: [] })],
    ['opens only from a map', async () => json(200, { session: { id: SESSION, type: 'topology', status: 'active' }, messages: [] })],
  ])('has no link when the conversation %s', async (_name, answer) => {
    answerSession = answer;
    const { row } = await show({ context: { conversationId: SESSION } });
    fireEvent.click(row);
    await waitFor(() => expect(sessionReads()).toHaveLength(1));
    await act(async () => {});
    expect(link()).toBeNull();
  });

  it.each<[string, Record<string, unknown>, () => void]>([
    ['another person started it', { triggeredByUserId: 'someone-else', context: { conversationId: SESSION } }, () => {}],
    ['the person may not use the chat', { context: { conversationId: SESSION } }, () => { user.current.permissions = []; }],
    ['the run knows no conversation', {}, () => {}],
    ['what is stored is no conversation', { context: { conversationId: 'the chat of today' } }, () => {}],
  ])('asks for no conversation when %s', async (_name, overrides, prepare) => {
    prepare();
    const { row } = await show(overrides);
    fireEvent.click(row);
    await act(async () => {});
    expect(sessionReads()).toHaveLength(0);
    expect(link()).toBeNull();
  });

  it('an answer after the row was closed draws nothing', async () => {
    let answer: (res: Response) => void = () => {};
    answerSession = () => new Promise((resolve) => { answer = resolve; });
    const { row } = await show({ context: { conversationId: SESSION } });
    fireEvent.click(row);
    await waitFor(() => expect(sessionReads()).toHaveLength(1));
    fireEvent.click(row);
    await act(async () => { answer(json(200, { session: { id: SESSION, type: 'general', status: 'active' }, messages: [] })); });
    expect(link()).toBeNull();
  });
});
