// End-to-end path check on the REAL Workspace manifest (#13372): every way a
// user reaches a Workspace page (sidebar item, settings card, the extension's
// own navigate event) must produce a URL that the generic extension route
// resolves to a declared page. Fixtures elsewhere use made-up paths, which is
// how a manifest that used the full `/extensions/workspace/...` form shipped
// with pages that only opened through a doubled sidebar URL.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: { getState: () => ({ isAuthenticated: false }), subscribe: () => () => {} },
}));

import { findExtensionPage, __resetExtensionRegistryForTests, type RuntimeWebRegistry } from './registry';
import { resolveExtensionPageRoute } from './pagePath';
import { extensionNavLinksFromRegistry } from '../../components/extensions/useExtensionNavigation';
import { SETTINGS_CATALOG } from '../settingsCatalog';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../../..');
const workspaceDir = path.join(repoRoot, 'ee/workspace');

interface ManifestWeb {
  pages: { id?: string; path: string; element: string }[];
  navigation: { id?: string; label: string; path: string; order?: number }[];
  slots: { id?: string; slot: string; contractVersion: number; element: string; label?: string; order?: number }[];
}
const manifest = JSON.parse(readFileSync(path.join(workspaceDir, 'manifest.json'), 'utf8')) as {
  name: string;
  version: string;
  web: ManifestWeb;
};

// The API copies manifest.web pages/navigation/slots through unchanged
// (apps/api/src/extensions/webRegistry.ts); mirror that wire shape.
function registryFromManifest(): RuntimeWebRegistry {
  return {
    apiVersion: 'breeze.extensions.web/v1',
    revision: 'rev-manifest',
    extensions: [{
      name: manifest.name,
      version: manifest.version,
      digest: 'digest',
      moduleUrl: `/api/v1/extensions/assets/${manifest.name}/digest/web/index.js`,
      pages: manifest.web.pages,
      navigation: manifest.web.navigation,
      slots: manifest.web.slots,
    }],
  };
}

/** What `[...path].astro` does with a URL: split `[name]` and `[...path]`,
 *  then derive the page path (following a redirect, as the browser would). */
async function resolveUrl(url: string, hops = 0): Promise<{ element: string } | null> {
  const match = /^\/extensions\/([^/]+)(?:\/(.*))?$/.exec(url);
  if (!match) return null;
  const [, name, rest] = match;
  const route = resolveExtensionPageRoute(name!, rest);
  if (route.redirectTo) {
    if (hops > 0) throw new Error(`redirect loop at ${url}`);
    return resolveUrl(route.redirectTo, hops + 1);
  }
  if (route.path === null) return null;
  const found = await findExtensionPage(name!, route.path);
  return found ? { element: found.page.element } : null;
}

/** Every `type: 'navigate'` path the Workspace web bundle emits. */
function navigateEventPaths(): string[] {
  const webDir = path.join(workspaceDir, 'src/web');
  const paths: string[] = [];
  for (const file of readdirSync(webDir)) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
    const source = readFileSync(path.join(webDir, file), 'utf8');
    for (const m of source.matchAll(/type:\s*'navigate',\s*path:\s*'([^']+)'/g)) paths.push(m[1]!);
  }
  return paths;
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async () => new Response(JSON.stringify(registryFromManifest()), { status: 200 }));
  __resetExtensionRegistryForTests();
});

describe('Workspace manifest page paths resolve from every entry point (#13372)', () => {
  it('declares pages', () => {
    expect(manifest.name).toBe('workspace');
    expect(manifest.web.pages.length).toBeGreaterThan(0);
  });

  it('opens every declared page at /extensions/workspace/<page>', async () => {
    for (const page of manifest.web.pages) {
      const url = `/extensions/${manifest.name}${page.path}`;
      expect(url).not.toMatch(/^\/extensions\/workspace\/extensions\//);
      expect(await resolveUrl(url), url).toEqual({ element: page.element });
    }
  });

  it('resolves every sidebar link, with no doubled prefix', async () => {
    const links = extensionNavLinksFromRegistry(registryFromManifest());
    expect(links.map((l) => l.href).sort()).toEqual(['/extensions/workspace/dashboard', '/extensions/workspace/sources']);
    for (const link of links) {
      expect(await resolveUrl(link.href), link.href).not.toBeNull();
    }
  });

  it('resolves the settings card link', async () => {
    const entries = SETTINGS_CATALOG.filter((entry) => entry.requiresExtension === 'workspace');
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(await resolveUrl(entry.href), entry.href).toEqual({ element: 'workspace-sources-page' });
    }
  });

  it('resolves every navigate event the extension emits', async () => {
    const paths = navigateEventPaths();
    expect(paths).toContain('/extensions/workspace/sources');
    for (const p of paths) {
      expect(await resolveUrl(p), p).not.toBeNull();
    }
  });

  it('keeps an old bookmarked doubled-prefix URL working by redirecting to the canonical URL', async () => {
    expect(resolveExtensionPageRoute('workspace', 'extensions/workspace/sources'))
      .toEqual({ path: null, redirectTo: '/extensions/workspace/sources' });
    expect(await resolveUrl('/extensions/workspace/extensions/workspace/sources'))
      .toEqual({ element: 'workspace-sources-page' });
  });

  it('percent-encodes the redirect target so a decoded non-ASCII segment cannot break the Location header', () => {
    // Astro hands the route decoded params; a raw non-ASCII Location makes
    // `new Response(...)` throw, turning an old link into a 500.
    const route = resolveExtensionPageRoute('workspace', 'extensions/workspace/雪 x');
    expect(route).toEqual({ path: null, redirectTo: '/extensions/workspace/%E9%9B%AA%20x' });
    expect(() => new Headers({ Location: route.redirectTo! })).not.toThrow();
  });
});
