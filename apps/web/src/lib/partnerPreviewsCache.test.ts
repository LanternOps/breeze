import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  partnerPreviewsCache,
  resetPartnerPreviewsCache,
  setPartnerPreviewsSignedIn,
  subscribePartnerPreviewsCache,
} from './partnerPreviewsCache';

describe('partnerPreviewsCache', () => {
  afterEach(() => {
    setPartnerPreviewsSignedIn(false);
  });

  it('a reset bumps the generation and notifies every listener synchronously', () => {
    const before = partnerPreviewsCache.generation;
    const first = vi.fn();
    const second = vi.fn();
    const offFirst = subscribePartnerPreviewsCache(first);
    const offSecond = subscribePartnerPreviewsCache(second);

    resetPartnerPreviewsCache();

    expect(partnerPreviewsCache.generation).toBe(before + 1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    offFirst();
    offSecond();
  });

  it('an unsubscribed listener is not called', () => {
    const listener = vi.fn();
    const off = subscribePartnerPreviewsCache(listener);
    off();
    resetPartnerPreviewsCache();
    expect(listener).not.toHaveBeenCalled();
  });

  it('a throwing listener does not stop the reset or the other listeners', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = partnerPreviewsCache.generation;
    const after = vi.fn();
    const offThrow = subscribePartnerPreviewsCache(() => { throw new Error('boom'); });
    const offAfter = subscribePartnerPreviewsCache(after);

    expect(() => resetPartnerPreviewsCache()).not.toThrow();
    expect(partnerPreviewsCache.generation).toBe(before + 1);
    expect(after).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalled();
    offThrow();
    offAfter();
    errSpy.mockRestore();
  });

  it('signing in notifies without a new generation; signing out also starts a new generation', () => {
    setPartnerPreviewsSignedIn(false);
    const listener = vi.fn();
    const off = subscribePartnerPreviewsCache(listener);
    const before = partnerPreviewsCache.generation;

    setPartnerPreviewsSignedIn(true);
    expect(partnerPreviewsCache.signedIn).toBe(true);
    expect(partnerPreviewsCache.generation).toBe(before);
    expect(listener).toHaveBeenCalledTimes(1);

    // Same value again: nothing changes, nobody is told.
    setPartnerPreviewsSignedIn(true);
    expect(listener).toHaveBeenCalledTimes(1);

    setPartnerPreviewsSignedIn(false);
    expect(partnerPreviewsCache.signedIn).toBe(false);
    expect(partnerPreviewsCache.generation).toBe(before + 1);
    expect(listener).toHaveBeenCalledTimes(2);
    off();
  });
});
