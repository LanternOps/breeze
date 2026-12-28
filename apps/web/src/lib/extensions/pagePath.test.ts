import { describe, expect, it } from 'vitest';
import { resolveExtensionPageRoute } from './pagePath';

describe('resolveExtensionPageRoute', () => {
  it('maps the rest of the URL to an extension-relative page path', () => {
    expect(resolveExtensionPageRoute('workspace', 'sources')).toEqual({ path: '/sources', redirectTo: null });
    expect(resolveExtensionPageRoute('workspace', 'a/b')).toEqual({ path: '/a/b', redirectTo: null });
  });

  it.each([undefined, ''])('maps an empty rest (%j) to the extension root', (rest) => {
    expect(resolveExtensionPageRoute('workspace', rest)).toEqual({ path: '/', redirectTo: null });
  });

  it.each([
    'a//b',
    'a/../b',
    'a/./b',
    'a\\b',
    'extensions/workspace//evil.com',
    'extensions/workspace/..',
  ])('rejects the malformed rest %j without redirecting', (rest) => {
    expect(resolveExtensionPageRoute('workspace', rest)).toEqual({ path: null, redirectTo: null });
  });

  it('redirects a legacy doubled URL with no remainder to the extension root', () => {
    expect(resolveExtensionPageRoute('workspace', 'extensions/workspace'))
      .toEqual({ path: null, redirectTo: '/extensions/workspace' });
  });

  it('strips exactly one doubled prefix per redirect', () => {
    expect(resolveExtensionPageRoute('workspace', 'extensions/workspace/extensions/workspace/sources'))
      .toEqual({ path: null, redirectTo: '/extensions/workspace/extensions/workspace/sources' });
  });

  it("does not redirect into another extension's URL space", () => {
    expect(resolveExtensionPageRoute('workspace', 'extensions/other/x'))
      .toEqual({ path: '/extensions/other/x', redirectTo: null });
  });
});
