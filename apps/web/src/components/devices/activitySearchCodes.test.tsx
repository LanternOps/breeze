import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '../../lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { activityCodesNamed } from './activitySearchCodes';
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

  it('sends 100 codes at most, which is what the server takes', () => {
    const many = Object.fromEntries(Array.from({ length: 130 }, (_, n) => [`device.a${n}`, 'Gerät']));
    expect(activityCodesNamed('Gerät', many)).toHaveLength(100);
  });

  it('leaves no code out in any language that we have', () => {
    const locales = resolve(__dirname, '../../locales');
    for (const locale of readdirSync(locales, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
      const names = JSON.parse(readFileSync(resolve(locales, locale.name, 'admin.json'), 'utf8')).audit.actions;
      for (const letter of 'abcdefghijklmnopqrstuvwxyz') {
        expect(activityCodesNamed(letter, names).length, `${locale.name} ${letter}`).toBeLessThan(100);
      }
    }
  });
});
