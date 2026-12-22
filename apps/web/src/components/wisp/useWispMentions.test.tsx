import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WISP_MENTIONS_TEXT_MAX, type WispMention } from '@breeze/shared';

const api = vi.hoisted(() => ({ findWispMentions: vi.fn() }));
vi.mock('@/lib/wispLinksApi', () => ({ findWispMentions: api.findWispMentions }));

import { useWispMentions } from './useWispMentions';

const FS: WispMention = { name: 'NW-FS-01', kind: 'device', id: 'd1', href: '/devices/d1', label: 'NW-FS-01', status: 'online' };
const DC: WispMention = { ...FS, name: 'HL-DC-01', id: 'd2', href: '/devices/d2' };
const names = (r: { current: ReturnType<typeof useWispMentions> }) => [...r.current.byName.keys()];

beforeEach(() => {
  api.findWispMentions.mockReset().mockImplementation(async (_t: string, text: string) =>
    [FS, DC].filter((m) => text.includes(m.name)));
});

describe('useWispMentions', () => {
  it('finds the names in what Wisp wrote', async () => {
    const { result } = renderHook(() => useWispMentions('t1', ['NW-FS-01 is full']));
    await waitFor(() => expect(names(result)).toEqual(['NW-FS-01']));
  });

  it('reads each text once and keeps the names it already knows', async () => {
    const { result, rerender } = renderHook(({ texts }) => useWispMentions('t1', texts), { initialProps: { texts: ['NW-FS-01 is full'] } });
    await waitFor(() => expect(names(result)).toEqual(['NW-FS-01']));
    rerender({ texts: ['NW-FS-01 is full', 'HL-DC-01 missed a backup'] });
    await waitFor(() => expect(names(result)).toEqual(['NW-FS-01', 'HL-DC-01']));
    expect(api.findWispMentions.mock.calls.map((c) => c[1])).toEqual(['NW-FS-01 is full', 'HL-DC-01 missed a backup']);
  });

  it('starts over on another thread', async () => {
    const { result, rerender } = renderHook(({ id, texts }) => useWispMentions(id, texts), { initialProps: { id: 't1', texts: ['NW-FS-01'] } });
    await waitFor(() => expect(names(result)).toEqual(['NW-FS-01']));
    rerender({ id: 't2', texts: ['HL-DC-01'] });
    await waitFor(() => expect(names(result)).toEqual(['HL-DC-01']));
  });

  it('leaves names as plain text when the lookup fails, and tries again with the next text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    api.findWispMentions.mockRejectedValueOnce(new Error('offline'));
    const { result, rerender } = renderHook(({ texts }) => useWispMentions('t1', texts), { initialProps: { texts: ['NW-FS-01'] } });
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(names(result)).toEqual([]);
    rerender({ texts: ['NW-FS-01', 'HL-DC-01'] });
    await waitFor(() => expect(names(result)).toEqual(['NW-FS-01', 'HL-DC-01']));
    warn.mockRestore();
  });

  it('a failing lookup is not repeated while a reply streams, and gives up after three tries', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    api.findWispMentions.mockRejectedValue(new Error('offline'));
    const { rerender } = renderHook(({ texts }) => useWispMentions('t1', texts), { initialProps: { texts: ['NW-FS-01'] } });
    for (let i = 0; i < 20; i++) await act(async () => rerender({ texts: ['NW-FS-01'] }));
    expect(api.findWispMentions).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) await act(async () => rerender({ texts: ['NW-FS-01', ...Array.from({ length: i + 1 }, (_, n) => `reply ${n}`)] }));
    const tries = api.findWispMentions.mock.calls.filter((c) => (c[1] as string).split('\n').includes('NW-FS-01'));
    expect(tries).toHaveLength(3);
    warn.mockRestore();
  });

  it('a text too long for one request does not hold back the others', async () => {
    const { result } = renderHook(() => useWispMentions('t1', ['NW-FS-01 is full', 'x'.repeat(WISP_MENTIONS_TEXT_MAX + 1)]));
    await waitFor(() => expect(names(result)).toEqual(['NW-FS-01']));
  });

  it('asks for nothing without a thread or without text', async () => {
    renderHook(() => useWispMentions(null, ['NW-FS-01']));
    renderHook(() => useWispMentions('t1', []));
    await act(async () => {});
    expect(api.findWispMentions).not.toHaveBeenCalled();
  });
});
