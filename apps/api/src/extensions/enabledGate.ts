/**
 * The per-request ENABLED gate for runtime extensions.
 *
 * `installed_extensions.enabled` is the administrative on/off switch. The gate
 * is consulted on EVERY dispatched extension request (see gateway.ts) with NO
 * caching: an operator disabling an extension on one replica must take effect on
 * the next request across the whole fleet, so a flip of the flag is honored
 * immediately rather than at some cache-expiry horizon.
 *
 * The store's `isEnabled` already runs its read under `withSystemDbAccessContext`
 * (installed_extensions is a system-only FORCE-RLS table), so the gate must NOT
 * double-wrap. One store instance is created and closed over — never one per
 * request.
 */
import type { Hono } from 'hono';
import type { ExtensionContributionRegistry } from './contributionRegistry';
import { mountExtensionGateway } from './gateway';
import {
  createExtensionStateStore,
  readEnabledInHeldSystemContext,
  type ExtensionStateStore,
} from './stateStore';

/** The subset of the state store the gate depends on (injectable for tests). */
export type EnabledGateStore = Pick<ExtensionStateStore, 'isEnabled'>;

/**
 * Build the `isEnabled(name)` callback that {@link mountExtensionGateway}
 * consumes. Defaults to the shared Drizzle-backed system-scoped store; tests
 * inject a fake store.
 */
export function createEnabledGate(
  store: EnabledGateStore = createExtensionStateStore(),
): (name: string) => Promise<boolean> {
  return (name: string) => store.isEnabled(name);
}

/**
 * #13615 — the enabled read for agent requests, passed to
 * {@link mountExtensionGateway} as `readEnabledInAgentLookup`. Agent auth runs
 * it inside the system transaction it opens for the device lookup, so it reads
 * in that held context instead of opening its own on a second connection. Same
 * contract as the gate above: read on every request, no cache.
 */
export function createAgentLookupEnabledRead(): (name: string) => Promise<boolean> {
  return (name: string) => readEnabledInHeldSystemContext(name);
}

/**
 * The production gateway wiring (index.ts): user requests read the enabled
 * flag through `store`; agent requests read it inside agent auth's device
 * lookup transaction (#13615). One helper so the DB budget integration test
 * measures exactly this wiring.
 */
export function mountExtensionGatewayWithEnabledGate(
  app: Hono,
  registry: ExtensionContributionRegistry,
  store: EnabledGateStore,
): void {
  mountExtensionGateway(app, registry, createEnabledGate(store), createAgentLookupEnabledRead());
}
