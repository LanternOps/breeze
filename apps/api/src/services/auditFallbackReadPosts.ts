/**
 * Routes that only read and use POST because their input does not fit a query
 * string. Like a GET, they leave no row in the audit trail: a page calls them
 * each time it is opened (#15364). A read that is itself worth a record writes
 * its own audit event, or stays out of this list. Every POST route named like a
 * read is sorted by `__tests__/auditFallbackReadPosts.contract.test.ts`.
 */
const ID = '[^/]+';
const at = (path: string) => new RegExp(`^/api/v1/${path}$`);

export const READ_ONLY_POST_PATHS: readonly RegExp[] = [
  // The shared device list, its counts and the devices of "select all matching".
  at('devices/query'),
  at('devices/query/counts'),
  at('devices/query/targets'),
  // What a chosen device group does as a target; the devices a group's rule matches.
  at('(?:groups|device-groups)/execution-verdicts'),
  at(`(?:groups|device-groups)/${ID}/preview`),
  // The Software Inventory page and its removal dialog (#14796).
  at('software-inventory/query/targets'),
  at('software-inventory/removals/summary'),
  at('software-inventory/remove/preview'),
  // What an action would do, asked by its form while it is filled in.
  at('scripts/group-target/preview'),
  at('patches/install/preview'),
  at('security/sweeps/preview'),
  at('software/deployment-requests/preview'),
  at('software/deployments/window-preview'),
  at(`update-rings/${ID}/held-indefinitely/preview`),
  at('pam/rules/preview'),
  at('ai/agents/preview'),
  at('reports/series/recipients/preview'),
  at('ticket-routing-rules/test'),
  at('(?:devices/)?custom-fields/import/preview'),
  // Checks of a form's input.
  at('flows/validate'),
  at('snmp/oids/validate'),
];
