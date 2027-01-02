import { afterEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { failedAnswerText, unreadableAnswerText } from './failedAnswerText';
import { listFlows } from '../components/flows/api';
import { listConversions } from '../components/automations/conversion/conversionApi';
import { deleteToolSource, testSourceTool } from '../components/toolSources/api';
import { listDeliverables } from './api/serviceDeliverables';

const fetchWithAuth = vi.fn();
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));

const PAGE = '<!doctype html><title>x</title>';
afterEach(async () => { await i18n.changeLanguage('en'); });

describe('failedAnswerText', () => {
  it('keeps what the server says to a person', () => {
    expect(failedAnswerText(409, { error: 'The name is taken' })).toBe('The name is taken');
  });

  it.each([
    [500, undefined], [500, { error: 'Internal Server Error' }], [502, {}], [404, undefined], [422, null], [403, undefined], [429, undefined],
  ])('%s: says it in words, without the number', (status, body) => {
    const text = failedAnswerText(status, body);
    expect(text).toMatch(/\w+ \w+ \w+/);
    expect(text).not.toMatch(/\d|Internal Server Error|common:/);
  });

  it('speaks the language of the person', async () => {
    const english = unreadableAnswerText();
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    expect(unreadableAnswerText()).not.toBe(english);
  });
});

describe('the clients that had "Request failed (500)"', () => {
  const clients: Array<[string, (answer: () => Response) => Promise<unknown>]> = [
    ['deliverables', (answer) => listDeliverables(async () => answer(), 'org-1')],
    ['flows', (answer) => { fetchWithAuth.mockResolvedValueOnce(answer()); return listFlows(); }],
    ['conversions', (answer) => { fetchWithAuth.mockResolvedValueOnce(answer()); return listConversions(); }],
    ['tool sources', (answer) => deleteToolSource(async () => answer(), 's-1')],
    ['the test of a tool', (answer) => testSourceTool(async () => answer(), 's-1', 't-1', {})],
  ];
  it.each(clients)('%s: 500', async (_name, call) => {
    await expect(call(() => new Response('{}', { status: 500 }))).rejects.toMatchObject({ message: failedAnswerText(500), status: 500 });
    await expect(call(() => new Response(PAGE, { status: 500 }))).rejects.toMatchObject({ message: expect.not.stringMatching(/\(500\)|Malformed/), status: 500 });
  });
  it.each(clients.slice(0, 3))('%s: 200 that is not JSON, or has another shape', async (_name, call) => {
    await expect(call(() => new Response(PAGE, { status: 200 }))).rejects.toMatchObject({ message: unreadableAnswerText(), status: 200 });
    await expect(call(() => new Response('{}', { status: 200 }))).rejects.toMatchObject({ message: unreadableAnswerText(), status: 200 });
  });
});
