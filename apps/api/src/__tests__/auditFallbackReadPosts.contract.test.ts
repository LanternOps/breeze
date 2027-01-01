/**
 * A POST route whose path is named like a read is either a read, which leaves no
 * audit row (`services/auditFallbackReadPosts.ts`), or it is listed here with the
 * reason why it is recorded. Without this a new list route fills the audit trail
 * with "Submitted …" rows each time its page is opened (#15364).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { READ_ONLY_POST_PATHS } from '../services/auditFallbackReadPosts';

const routesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'routes');
const READ_NAME = /(?:^|[/-])(?:query|counts?|summary|targets|verdicts|preview|validate|diff|search|lookup)$/;

/** `file route` → the address it is mounted at. */
const READS: Record<string, string> = {
  'aiAgents.ts /preview': '/ai/agents/preview',
  'customFieldImport.ts /import/preview': '/custom-fields/import/preview',
  'devices/customFieldImport.ts /custom-fields/import/preview': '/devices/custom-fields/import/preview',
  'devices/query.ts /query': '/devices/query',
  'devices/queryCounts.ts /query/counts': '/devices/query/counts',
  'devices/queryTargets.ts /query/targets': '/devices/query/targets',
  'flows.ts /validate': '/flows/validate',
  'groups.ts /:id/preview': '/groups/x/preview',
  'groupsExecution.ts /execution-verdicts': '/groups/execution-verdicts',
  'pam.ts /rules/preview': '/pam/rules/preview',
  'patches/install.ts /install/preview': '/patches/install/preview',
  'reports/series.ts /recipients/preview': '/reports/series/recipients/preview',
  'scriptsGroupTarget.ts /preview': '/scripts/group-target/preview',
  'security/sweeps.ts /sweeps/preview': '/security/sweeps/preview',
  'snmp.ts /oids/validate': '/snmp/oids/validate',
  'software.ts /deployments/window-preview': '/software/deployments/window-preview',
  'softwareDeploymentRequests.ts /preview': '/software/deployment-requests/preview',
  'softwareInventoryBulk.ts /query/targets': '/software-inventory/query/targets',
  'softwareInventoryRemoval.ts /remove/preview': '/software-inventory/remove/preview',
  'softwareInventoryRemoval.ts /removals/summary': '/software-inventory/removals/summary',
  'updateRings.ts /:id/held-indefinitely/preview': '/update-rings/x/held-indefinitely/preview',
};

/** Recorded (as before), and why. */
const RECORDED: Record<string, string> = {
  'analytics.ts /query': 'writes its own audit event',
  'devices/filesystem.ts /:id/filesystem/cleanup-preview': 'writes its own audit event',
  'filters.ts /:id/preview': 'writes its own audit event',
  'filters.ts /preview': 'writes its own audit event',
  'configurationPolicies/resolution.ts /effective/:deviceId/diff': 'writes the assignments in a transaction that it rolls back',
  'admin/monitorConversion.ts /partners/:partnerId/preview': 'the step before a bulk write or a merge, kept with it',
  'fleetDesign.ts /:reportRunId/apply/preview': 'the step before a bulk write or a merge, kept with it',
  'monitorDefinitions.conversion.ts /partner/preview': 'the step before a bulk write or a merge, kept with it',
  'orgContacts.ts /contacts/import/preview': 'the step before a bulk write or a merge, kept with it',
  'orgMerge.ts /organizations/:id/merge-preview': 'the step before a bulk write or a merge, kept with it',
  'orgs.ts /import/preview': 'the step before a bulk write or a merge, kept with it',
  'scriptBundle.ts /preview': 'the step before a bulk write or a merge, kept with it',
  'topology/templateApplications.ts /template-applications/preview': 'the step before a bulk write or a merge, kept with it',
  'psa.ts /connections/:id/import/preview': "asks the partner's PSA",
  'logs.ts /search': 'reads event logs of customers, and updates a saved search',
  'auth/invite.ts /invite/preview': 'a page before sign-in',
  'officeAddin/emailContext.ts /orgs/search': 'a session of the Office add-in',
  'quotes/quotes.ts /:id/lines/refresh-device-counts': 'changes the quote',
};

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '__tests__') return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });
}

const found = files(routesDir).flatMap((path) =>
  [...readFileSync(path, 'utf8').matchAll(/\.post\(\s*(['"`])([^'"`]+)\1/g)]
    .filter((match) => READ_NAME.test(match[2]!))
    .map((match) => `${relative(routesDir, path)} ${match[2]}`)).sort();

describe('POST routes named like a read', () => {
  it('are each sorted as a read or as recorded', () => {
    expect(found.filter((route) => !(route in READS) && !(route in RECORDED))).toEqual([]);
    expect([...Object.keys(READS), ...Object.keys(RECORDED)].filter((route) => !found.includes(route))).toEqual([]);
  });

  it.each(Object.entries(READS))('%s leaves no audit row', (_route, path) => {
    expect(READ_ONLY_POST_PATHS.some((pattern) => pattern.test(`/api/v1${path}`))).toBe(true);
  });
});
