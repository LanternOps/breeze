/** What the topology pages say when a read or a save fails and the server sent no sentence of its own. */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { i18n, loadLocale } from '@/lib/i18n';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));

import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { saveTopologyLayout } from './layoutPersistence';
import { topologyApi, topologyRead } from './topologyApi';
import { useTopologyGraph } from './useTopologyGraph';
import { useTopologyInterfaceHistory } from './useTopologyInterfaceHistory';

const fetchMock = vi.mocked(fetchWithAuth);
const siteId = '11111111-1111-4111-8111-111111111111';
const nodeId = '22222222-2222-4222-8222-222222222222';
const answer = (status: number, body: unknown = {}) => fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status }));

beforeEach(async () => {
  vi.clearAllMocks();
  await loadLocale('de-DE');
  await i18n.changeLanguage('de-DE');
});
afterEach(async () => { await i18n.changeLanguage('en'); });

it.each([
  [403, { error: 'Forbidden' }, 'Der Zugriff auf diese Topologie wurde verweigert'],
  [409, { code: 'target_not_configured' }, 'Kein Ziel konfiguriert. Konfigurieren Sie ein explizites Ziel, bevor Sie diese Prüfung ausführen.'],
  [500, {}, 'Topologie konnte nicht geladen werden'],
  // The sentence of the server stays as it is.
  [404, { error: 'Site not found' }, 'Site not found'],
])('a read that ends with HTTP %i %o says: %s', async (status, body, text) => {
  answer(status, body);
  await expect(topologyRead('/x', z.unknown())).rejects.toThrow(text);
});

const point = { nodeId, x: 1, y: 2, pinned: false };
it('says that the layout could not be saved', async () => {
  answer(500);
  await expect(saveTopologyLayout({ siteId }, 'overview', '1', [point])).rejects.toThrow();
  expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Das Layout der Topologie konnte nicht gespeichert werden' }));
});

it('says that the layout was saved', async () => {
  answer(200, { siteId, view: 'overview', layoutRevision: '2', positions: [] });
  await saveTopologyLayout({ siteId }, 'overview', '1', [point]);
  expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Layout der Topologie gespeichert' }));
});

it('says that the history of an interface could not be loaded', async () => {
  vi.spyOn(topologyApi, 'interfaceHistory').mockRejectedValueOnce({ reason: 'none' });
  const { result } = renderHook(() => useTopologyInterfaceHistory({ siteId }, nodeId, { series: ['in_bps'], from: '2026-09-01T00:00:00Z', to: '2026-09-01T00:05:00Z' }));
  await waitFor(() => expect(result.current.error).toBe('Der Verlauf der Schnittstelle konnte nicht geladen werden'));
});

it('says that the graph, and then that a part of it, could not be loaded', async () => {
  vi.spyOn(topologyApi, 'graph').mockRejectedValue({ reason: 'none' });
  fetchMock.mockRejectedValue({ reason: 'none' });
  const { result } = renderHook(() => useTopologyGraph({ siteId }, { view: 'overview' }, true));
  await waitFor(() => expect(result.current.error).toBe('Topologie konnte nicht geladen werden'));
  await act(async () => { await result.current.expand('token'); });
  expect(result.current.error).toBe('Topologie konnte nicht erweitert werden');
});
