// Path derivation for the single generic extension page route,
// `pages/extensions/[name]/[...path].astro`. Kept here, outside the .astro
// file, so the exact derivation the route uses can be unit-tested against
// real manifests (see workspaceManifestPaths.test.ts).
//
// Convention (stated in @breeze/extension-sdk's manifest schema): a manifest
// `web.pages[].path` / `web.navigation[].path` is relative to the extension,
// e.g. `/sources`. The page is served at `/extensions/<name>/sources`; the
// route strips `/extensions/<name>` and looks up `/sources`.

export interface ExtensionPageRoute {
  /** Extension-relative page path to look up in the registry (`/sources`),
   *  or null when the URL is malformed or must be redirected first. */
  readonly path: string | null;
  /** Canonical URL to redirect to, or null when the URL is already canonical. */
  readonly redirectTo: string | null;
}

/**
 * Turns the `[...path]` rest parameter of `/extensions/<name>/<rest>` into the
 * extension-relative page path that `findExtensionPage` compares against the
 * manifest's `web.pages[].path`.
 *
 * A rest that itself starts with `extensions/<name>/` is the doubled URL the
 * sidebar produced before #13372 (`/extensions/workspace/extensions/workspace/
 * sources`); it is answered with a redirect to the canonical URL so old
 * bookmarks keep working. This is unambiguous because the manifest schema
 * rejects a page path whose first segment is `extensions`.
 */
export function resolveExtensionPageRoute(
  extensionName: string,
  rest: string | undefined,
): ExtensionPageRoute {
  const segments = rest ? rest.split('/') : [];
  const valid = segments.every(
    (segment) => segment !== '' && segment !== '.' && segment !== '..' && !segment.includes('\\'),
  );
  if (!valid) return { path: null, redirectTo: null };

  if (segments[0] === 'extensions' && segments[1] === extensionName) {
    // Params arrive decoded; re-encode so the Location header stays ASCII.
    const remainder = segments.slice(2).map(encodeURIComponent);
    const canonical = `/extensions/${extensionName}`;
    return {
      path: null,
      redirectTo: remainder.length > 0 ? `${canonical}/${remainder.join('/')}` : canonical,
    };
  }

  return { path: '/' + segments.join('/'), redirectTo: null };
}
