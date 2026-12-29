import type { MiddlewareHandler } from 'hono';
import { BREAKING_CHANGES_MANIFEST, BREAKING_CHANGES_MANIFEST_ERROR } from '../upgrade/breakingChangesManifest';

const RETIREMENT_DOCS_URL = 'https://docs.breezermm.com/deploy/upgrades/#check-what-an-upgrade-retires';

/**
 * Marks responses of an announced-but-still-served endpoint. Both dates come
 * from the entry in `breaking-changes.json`, so the headers and the upgrade
 * preflight cannot disagree. `Deprecation` is an RFC 9745 Date (`@<epoch>`),
 * `Sunset` an HTTP-date (RFC 8594). Mount it after authentication.
 *
 * Throws on an unknown id, or on an entry that is removed, undated or not an
 * endpoint,
 * when the route is registered, not on a request. If the bundled manifest
 * itself failed validation, the upgrade preflight reports that and this does
 * nothing: a defective manifest must not stop the API from booting.
 */
export function deprecatedRoute(entryId: string): MiddlewareHandler {
  if (BREAKING_CHANGES_MANIFEST_ERROR) return async (_c, next) => next();
  const entry = BREAKING_CHANGES_MANIFEST.entries.find((e) => e.id === entryId);
  if (!entry) throw new Error(`deprecatedRoute: no breaking-changes entry "${entryId}"`);
  if (entry.kind !== 'api-endpoint' || entry.removedIn !== null) {
    throw new Error(`deprecatedRoute: "${entryId}" is not an endpoint that is still served`);
  }
  if (!entry.deprecatedOn) {
    throw new Error(`deprecatedRoute: "${entryId}" has no deprecatedOn date`);
  }
  const deprecation = `@${Date.parse(`${entry.deprecatedOn}T00:00:00Z`) / 1000}`;
  const sunset = new Date(`${entry.earliestRemovalDate}T00:00:00Z`).toUTCString();

  return async (c, next) => {
    c.header('Deprecation', deprecation);
    c.header('Sunset', sunset);
    c.header('Link', `<${RETIREMENT_DOCS_URL}>; rel="deprecation"`, { append: true });
    await next();
  };
}
