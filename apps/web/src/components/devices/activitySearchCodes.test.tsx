import { SUPPORTED_LOCALES } from '@breeze/shared';
import { render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyLocale, i18n, loadLocale } from '../../lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { activityCodesNamed, useActivitySearchCodes } from './activitySearchCodes';
import DeviceEventLogViewer from './DeviceEventLogViewer';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

describe('the search of the Activities in German', () => {
  const lastRead = () => new URL(String(fetchMock.mock.calls.at(-1)![0]), 'http://example.test').searchParams;
  const open = async (hash: string) => {
    window.location.hash = hash;
    render(<DeviceEventLogViewer deviceId="d1" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  };
  beforeAll(async () => { await loadLocale('de-DE'); await i18n.changeLanguage('de-DE'); });
  afterAll(async () => { window.location.hash = ''; await i18n.changeLanguage('en'); });
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () =>
      new Response(JSON.stringify({ data: [], pagination: { page: 1, limit: 50, total: 0, totalIsLowerBound: false } }), { status: 200 }));
  });

  it('sends the codes of the actions that the list shows under these words, beside the words', async () => {
    await open('#activities&actSearch=Ger%C3%A4t%20aktualisiert');
    expect(lastRead().get('search')).toBe('Gerät aktualisiert');
    expect(lastRead().get('searchActions')!.split(',')).toContain('device.update');
  });

  it('sends the code of one queued command for its whole shown name, and one for all for the words before it', async () => {
    await open('#activities&actSearch=Befehl%20in%20Warteschlange%3A%20Dienst%20neu%20starten');
    expect(lastRead().get('searchActions')!.split(',')).toEqual(['agent.command.restart_service']);
    await userEvent.clear(screen.getByRole('textbox'));
    await userEvent.type(screen.getByRole('textbox'), 'Befehl in Warteschlange');
    await waitFor(() => expect(lastRead().get('searchActions')).toBe('agent.command.*'));
  });

  // These have no text of their own; the list names them by a rule.
  it.each([
    ['Isolation', ['device.isolation.request', 'device.isolation.refused', 'device.isolation.extend', 'device.isolation.policy_group_refused']],
    ['Gerät Funktion festgelegt', ['device.function.set']],
    ['Diagnosezugriff genehmigt', ['diagnostic_access.approved']],
  ])('finds "%s" among the actions that the list names by the rule', async (search, codes) => {
    await open(`#activities&actSearch=${encodeURIComponent(search)}`);
    expect(lastRead().get('searchActions')?.split(',') ?? []).toEqual(expect.arrayContaining(codes));
  });

  it('asks by the words alone when no shown name has them, and without a search for no codes', async () => {
    await open('#activities&actSearch=PC-1');
    expect(lastRead().has('searchActions')).toBe(false);
    await userEvent.clear(screen.getByRole('textbox'));
    await waitFor(() => expect(lastRead().has('search')).toBe(false));
    expect(lastRead().has('searchActions')).toBe(false);
  });
});

describe('activityCodesNamed', () => {
  const NAMES = {
    'device.update': 'Gerät aktualisiert',
    'device.delete': 'Gerät entfernt',
    'device.restore': 'Cihaz İşlendi, kapalı',
    'agent.command.*': 'Befehl in Warteschlange: {command}',
    'ai.tool.*': 'KI-Werkzeug: {tool}',
    'api.fallback.post': '{target} übermittelt',
  };

  it('asks for every word, each from its start, in any order', () => {
    expect(activityCodesNamed('aktual gerät', NAMES)).toEqual(['device.update']);
    expect(activityCodesNamed('Gerät', NAMES)).toEqual(['device.update', 'device.delete']);
    expect(activityCodesNamed('rät', NAMES)).toEqual([]);
    expect(activityCodesNamed(' — ', NAMES)).toEqual([]);
  });

  it('does not ask for the accents or the dots of a letter', () => {
    expect(activityCodesNamed('GERAT', NAMES)).toEqual(['device.update', 'device.delete']);
    expect(activityCodesNamed('islendi KAPALI', NAMES)).toEqual(['device.restore']);
  });

  it('finds the queued commands by the words before their name, and no other template', () => {
    expect(activityCodesNamed('Befehl in Warteschlange', NAMES)).toEqual(['agent.command.*']);
    expect(activityCodesNamed('command', NAMES)).toEqual([]);
    expect(activityCodesNamed('Werkzeug', NAMES)).toEqual([]);
    expect(activityCodesNamed('übermittelt', NAMES)).toEqual([]);
  });

  it('sends 250 codes at most, which is what the server takes', () => {
    const many = Object.fromEntries(Array.from({ length: 280 }, (_, n) => [`device.a${n}`, 'Gerät']));
    expect(activityCodesNamed('Gerät', many)).toHaveLength(250);
  });

  it.each(SUPPORTED_LOCALES)('leaves no code out in %s, and stays under what the server takes', async (locale) => {
    await applyLocale(locale);
    for (const letter of 'abcdefghijklmnopqrstuvwxyz') {
      const codes = renderHook(() => useActivitySearchCodes(letter)).result.current;
      expect(codes.length, letter).toBeLessThan(250);
      expect(codes.join(',').length, letter).toBeLessThan(8000);
    }
    await applyLocale('en');
  });
});
