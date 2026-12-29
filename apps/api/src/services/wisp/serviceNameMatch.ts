/**
 * Wisp (#12956) — how two service names on one device compare under a name
 * rule. Pure: imports only `serviceNames.ts` (itself import-free), so the
 * effective-policy merge can use it without loading the effect identity's
 * dependencies. `effectIdentity.ts` re-exports both functions.
 */
import { wispServiceDispatchName, type WispNameRule } from './serviceNames';

/**
 * The canonical form of a service name under a rule: the dispatch name
 * ({@link wispServiceDispatchName}), lower-cased under `case_insensitive`. A
 * name that cannot be sent keys as its trimmed form (a Wisp writer refuses it
 * before it is stored, and the release check never admits it).
 */
export function wispCanonicalServiceName(name: string, rule: WispNameRule): string {
  const dispatch = wispServiceDispatchName(name, rule);
  const out = dispatch.ok ? dispatch.name : name.trim();
  return rule === 'case_insensitive' ? out.toLowerCase() : out;
}

/** Whether two service names are the same service under a rule. */
export function wispServiceNamesMatch(a: string, b: string, rule: WispNameRule): boolean {
  return wispCanonicalServiceName(a, rule) === wispCanonicalServiceName(b, rule);
}
