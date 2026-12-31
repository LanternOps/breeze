import { beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDockTool, useDockStore } from './dockStore';
import { getDocsForPath, DOCS_BASE_URL } from '@breeze/shared';
import { rebaseDocsUrl, useHelpStore } from './helpStore';

const setPathname = (pathname: string) => {
  Object.defineProperty(window, 'location', {
    value: { pathname },
    writable: true,
    configurable: true
  });
};

describe('help store open() href hardening', () => {
  beforeEach(() => {
    useDockStore.setState({ active: null });
    useHelpStore.setState({
      isOpen: false,
      docsUrl: DOCS_BASE_URL,
      label: 'Documentation'
    });
    setPathname('/devices');
  });

  it('closes Breeze AI synchronously and releases the dock on close', ({ onTestFinished }) => {
    const close = vi.fn();
    onTestFinished(registerDockTool('ai', { close }));

    useHelpStore.getState().open();
    expect(close).toHaveBeenCalledOnce();
    expect(useDockStore.getState().active).toBe('help');

    useHelpStore.getState().close();
    expect(useDockStore.getState().active).toBeNull();
  });

  it('keeps a DOCS_BASE_URL-prefixed url as docsUrl and opens', () => {
    const trusted = `${DOCS_BASE_URL}/features/device-groups/`;

    useHelpStore.getState().open(trusted);

    const state = useHelpStore.getState();
    expect(state.isOpen).toBe(true);
    expect(state.docsUrl).toBe(trusted);
    expect(state.label).toBe('Documentation');
  });

  it.each([
    'javascript:alert(1)',
    'https://evil.example/x',
    '//evil.com',
    // Prefix-bypass lookalike: shares the DOCS_BASE_URL string prefix but is a
    // different origin. The old startsWith() check let this through; an origin
    // check must reject it. This case would have caught the original bug.
    'https://docs.breezermm.com.evil.com',
    'https://docs.breezermm.com@evil.com/x',
    'https://docs.breezermm.comevil.com'
  ])('does not write untrusted url %s into docsUrl', (malicious) => {
    const expected = getDocsForPath('/devices');

    useHelpStore.getState().open(malicious);

    const state = useHelpStore.getState();
    expect(state.isOpen).toBe(true);
    // The malicious value must never reach the iframe-bound docsUrl.
    expect(state.docsUrl).not.toBe(malicious);
    // Instead it falls back to the safe contextual docs page.
    expect(state.docsUrl).toBe(expected.url);
    expect(state.label).toBe(expected.label);
  });

  it('resolves contextual docs via getDocsForPath when called with no arg', () => {
    setPathname('/alerts');
    const expected = getDocsForPath('/alerts');

    useHelpStore.getState().open();

    const state = useHelpStore.getState();
    expect(state.isOpen).toBe(true);
    expect(state.docsUrl).toBe(expected.url);
    expect(state.label).toBe(expected.label);
  });
});

describe('rebaseDocsUrl (self-hosted docs origin)', () => {
  const selfHosted = 'https://docs.example.com';

  it('is a no-op when no docs origin is configured', () => {
    const canonical = `${DOCS_BASE_URL}/features/device-groups/`;
    expect(rebaseDocsUrl(canonical, null)).toBe(canonical);
  });

  it('swaps the canonical docs origin for the configured one, keeping path/query/hash', () => {
    expect(rebaseDocsUrl(`${DOCS_BASE_URL}/features/device-groups/?x=1#frag`, selfHosted)).toBe(
      'https://docs.example.com/features/device-groups/?x=1#frag',
    );
    expect(rebaseDocsUrl(DOCS_BASE_URL, selfHosted)).toBe('https://docs.example.com/');
  });

  it('leaves a non-canonical-origin url untouched', () => {
    // Already a self-hosted (or unrelated) origin — nothing to rebase.
    expect(rebaseDocsUrl('https://docs.example.com/x', selfHosted)).toBe('https://docs.example.com/x');
    expect(rebaseDocsUrl('https://unrelated.example/x', selfHosted)).toBe('https://unrelated.example/x');
  });

  it('returns the input unchanged for an unparseable url', () => {
    expect(rebaseDocsUrl('not a url', selfHosted)).toBe('not a url');
  });
});
