import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useSettingsDraft } from './useSettingsDraft';

type Shape = { a?: number; b?: string; methods?: { totp?: boolean; sms?: boolean } };
const defaults: Shape = { a: 1, b: 'x', methods: { totp: true, sms: false } };
const setup = (stored: Shape | undefined, onDirty = vi.fn()) => ({
  onDirty,
  ...renderHook(({ s }: { s: Shape | undefined }) => useSettingsDraft<Shape>(s, defaults, onDirty), { initialProps: { s: stored } }),
});

describe('useSettingsDraft', () => {
  it('shows stored over default, and has nothing to save until something is edited', () => {
    const { result, onDirty } = setup({ a: 5 });
    expect(result.current.shown).toEqual({ a: 5, b: 'x', methods: { totp: true, sms: false } });
    expect(result.current.hasEdits).toBe(false);
    expect(onDirty).not.toHaveBeenCalled();
  });

  it('sends the edited field only, and shows what others stored meanwhile in the rest', async () => {
    const { result, rerender, onDirty } = setup({ a: 5, methods: { totp: true, sms: false } });
    act(() => result.current.edit({ methods: { sms: true } }));
    expect(onDirty).toHaveBeenCalledTimes(1);
    rerender({ s: { a: 9, methods: { totp: false, sms: false } } });
    expect(result.current.shown).toEqual({ a: 9, b: 'x', methods: { totp: false, sms: true } });
    const send = vi.fn(async () => true);
    await act(() => result.current.save(send));
    expect(send).toHaveBeenCalledWith({ methods: { sms: true } });
    expect(result.current.hasEdits).toBe(false);
  });

  it('never sends the default of a field beside the edited one: another person may have stored it', async () => {
    const { result } = setup({});
    act(() => result.current.edit({ methods: { totp: false } }));
    const send = vi.fn(async () => true);
    await act(() => result.current.save(send));
    expect(send).toHaveBeenCalledWith({ methods: { totp: false } });
  });

  it('keeps an edit made while a save ran, also one that goes back to the value that was sent', async () => {
    const { result } = setup({});
    act(() => result.current.edit({ a: 2 }));
    let finish!: (ok: boolean) => void;
    let saving!: Promise<boolean>;
    act(() => { saving = result.current.save(() => new Promise<boolean>((resolve) => { finish = resolve; })); });
    act(() => result.current.edit({ a: 3 }));
    act(() => result.current.edit({ a: 2 }));
    await act(async () => { finish(true); await saving; });
    expect(result.current.hasEdits).toBe(true);
    expect(result.current.draft).toEqual({ a: 2 });
  });

  it('null goes back to the default, and an edit after it starts from there', async () => {
    const { result } = setup({ methods: { totp: false, sms: true } });
    act(() => result.current.edit({ methods: null }));
    expect(result.current.shown.methods).toEqual({ totp: true, sms: false });
    act(() => result.current.edit({ methods: { sms: true } }));
    const send = vi.fn(async () => true);
    await act(() => result.current.save(send));
    expect(send).toHaveBeenCalledWith({ methods: { totp: true, sms: true } });
  });

  it('keeps what was edited while the save ran, and everything when it failed', async () => {
    const { result } = setup({});
    act(() => result.current.edit({ a: 2, b: 'typed' }));
    let finish!: (ok: boolean) => void;
    const send = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    let saving!: Promise<boolean>;
    act(() => { saving = result.current.save(send); });
    act(() => result.current.edit({ a: 3 }));
    await act(async () => { finish(true); await saving; });
    expect(result.current.shown.a).toBe(3);
    const again = vi.fn(async () => false);
    await act(() => result.current.save(again));
    expect(again).toHaveBeenCalledWith({ a: 3 });
    expect(result.current.hasEdits).toBe(true);
  });

  it('a value that is put back is no edit any more, stored or shown as the default', () => {
    const { result } = setup({ a: 5, methods: { totp: true, sms: false } });
    act(() => result.current.edit({ a: 6, b: 'typed', methods: { sms: true } }));
    act(() => result.current.edit({ a: 5 }));
    act(() => result.current.edit({ b: 'x' }));
    expect(result.current.draft).toEqual({ methods: { sms: true } });
    act(() => result.current.edit({ methods: { sms: false } }));
    expect(result.current.hasEdits).toBe(false);
  });

  it('emptying a field is an edit only where something is stored', () => {
    const { result, onDirty } = setup({ a: 5 });
    act(() => result.current.edit({ b: null }));
    expect(result.current.hasEdits).toBe(false);
    expect(onDirty).not.toHaveBeenCalled();
    act(() => result.current.edit({ a: null }));
    expect(result.current.draft).toEqual({ a: null });
  });
});
