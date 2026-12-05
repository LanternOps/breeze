import type { MiddlewareHandler } from 'hono';
import { BREAKING_CHANGES_MANIFEST } from '../upgrade/breakingChangesManifest';

const RETIREMENT_DOCS_URL = 'https://docs.breezermm.com/deploy/upgrades/#check-what-an-upgrade-retires';

/**
 * Marks responses of an announced-but-still-served endpoint. The removal date
 * comes from the entry in `breaking-changes.json`, so the headers and the
 * upgrade preflight cannot disagree. Mount it after authentication.
 *
 * Throws on an unknown id when the route is registered, not on a request.
 */
export function deprecatedRoute(entryId: string): MiddlewareHandler {
  const entry = BREAKING_CHANGES_MANIFEST.entries.find((e) => e.id === entryId);
  if (!entry) throw new Error(`deprecatedRoute: no breaking-changes entry "${entryId}"`);
  const sunset = new Date(`${entry.earliestRemovalDate}T00:00:00Z`).toUTCString();

  return async (c, next) => {
    c.header('Deprecation', 'true');
    c.header('Sunset', sunset);
    c.header('Link', `<${RETIREMENT_DOCS_URL}>; rel="deprecation"`, { append: true });
    await next();
  };
}
