import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

vi.mock('./auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('./orgStore', () => ({ useOrgStore: { getState: () => ({ currentOrgId: null }) } }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

import { showToast } from '@/components/shared/Toast';
import { fetchWithAuth } from './auth';
import { useAiStore } from './aiStore';

const store = () => useAiStore.getState();
const answer = (status: number, body: unknown = {}) =>
  vi.mocked(fetchWithAuth).mockImplementation(async () => ({ ok: status < 400, status, json: async () => body, body: null }) as unknown as Response);
const create = () => { useAiStore.setState({ sessionId: null }); return store().createSession(); };

const ACTIONS: [string, () => Promise<unknown>, string][] = [
  ['createSession', create, 'Die Unterhaltung konnte nicht gestartet werden.'],
  ['loadSession', () => store().loadSession('s2'), 'Die Unterhaltung konnte nicht geladen werden'],
  ['switchSession', () => store().switchSession('s2'), 'Die Unterhaltung konnte nicht geladen werden'],
  ['sendMessage', () => store().sendMessage('hi'), 'Die Nachricht konnte nicht gesendet werden.'],
  ['abortPlan', () => store().abortPlan(), 'Der Plan konnte nicht abgebrochen werden.'],
  ['pauseAi', () => store().pauseAi(true), 'Die KI konnte nicht angehalten werden.'],
  ['closeSession', () => store().closeSession(), 'Die Unterhaltung konnte nicht geschlossen werden'],
  ['interruptResponse', () => store().interruptResponse(), 'Die Antwort konnte nicht unterbrochen werden.'],
  ['flagSession', () => store().flagSession(), 'Die Unterhaltung konnte nicht markiert werden.'],
  ['unflagSession', () => store().unflagSession(), 'Die Markierung konnte nicht entfernt werden.'],
];

describe('a conversation that fails, in another language', () => {
  // The language changes after the store was made, as on a page that is already drawn.
  beforeEach(async () => {
    vi.clearAllMocks();
    useAiStore.setState({ sessionId: 's1', messages: [], isStreaming: false, isLoading: false, error: null, errorCode: null, wisp: null, pendingApproval: null, pendingPlan: null });
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it.each(ACTIONS)('%s: refused without a reason', async (_name, act, text) => {
    answer(500);
    await act();
    expect(store().error).toBe(text);
  });

  it.each(ACTIONS)('%s: no answer', async (_name, act, text) => {
    vi.mocked(fetchWithAuth).mockRejectedValue('no error object');
    await act();
    expect(store().error).toBe(text);
  });

  it.each([
    [409, 'model_unavailable'],
    [402, 'credits_exhausted'],
  ])('a message refused with %i %s and no sentence', async (status, code) => {
    answer(status, { code });
    await store().sendMessage('hi');
    expect(store()).toMatchObject({ error: 'Die Nachricht konnte nicht gesendet werden.', errorCode: code });
  });

  it('shows a sentence of the server as it came', async () => {
    answer(500, { error: 'Sentence of the server' });
    await store().sendMessage('hi');
    expect(store().error).toBe('Sentence of the server');
  });

  it('an answer without content', async () => {
    answer(200);
    await store().sendMessage('hi');
    expect(store().error).toBe('Die Antwort war leer');
  });

  it('a conversation of another kind is not opened', async () => {
    answer(200, { session: { type: 'script_builder' } });
    await store().switchSession('s2');
    expect(store().error).toBe('Die Unterhaltung konnte nicht geladen werden');
  });

  it('an approval and a plan that cannot be processed', async () => {
    answer(500);
    await store().approveExecution('e1', true);
    expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({
      message: 'Die Genehmigung konnte nicht verarbeitet werden. Möglicherweise ist ihre Zeit abgelaufen.',
    }));
    await store().approvePlan(true);
    expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'Die Genehmigung des Plans konnte nicht verarbeitet werden' }));
  });
});
