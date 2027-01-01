/**
 * #13578 — which backup reads an organization-scope user may make for its own
 * organization without organizations:read.
 *
 * Every backup read below was gated on organizations:read alone, which no
 * built-in organization role holds, so an Org Admin with backup:read saw 403s
 * on the Backup pages. The listed reads now take `requireOrgReadOrOwnOrgRead(BACKUP_OWN_ORG_READ)`
 * (organizations:read, or an organization user with backup:read reading its
 * own org). Each applies the caller's site restriction from
 * `c.get('permissions')`, which the gate sets on every admitted path.
 *
 * The Hyper-V, SQL Server and encryption-key reads keep organizations:read:
 * they apply no site restriction, so opening them to a site-restricted
 * organization user would widen what it can see.
 *
 * Registration-level check (no database): reads the gate label each GET
 * route's chain carries.
 */
import { describe, expect, it } from 'vitest';
import { permissionGateLabel } from '../../middleware/permissionGate';
import { backupRoutes } from './index';

const OWN_ORG_GATE = 'organizations:read|own-org@query:orgId+backup:read';

const OPEN_FOR_OWN_ORG = [
  '/jobs',
  '/jobs/:id',
  '/jobs/run-all/preview',
  '/usage-history',
  '/dashboard',
  '/overdue-devices',
  '/attention-items',
  '/status/:deviceId',
  '/sla/configs',
  '/sla/events',
  '/sla/dashboard',
  '/health',
  '/verifications',
  '/recovery-readiness',
  '/vault',
  '/vault/:id/status',
];

const STILL_ORGS_READ = [
  '/hyperv/vms',
  '/hyperv/vms/:deviceId',
  '/hyperv/checkpoint-availability',
  '/hyperv/discovery-targets',
  '/mssql/instances',
  '/mssql/instances/:deviceId',
  '/mssql/discovery-targets',
  '/mssql/chains',
  '/encryption/keys',
  '/encryption/keys/:id',
];

function gateLabels(path: string): string[] {
  return backupRoutes.routes
    .filter((r) => r.method === 'GET' && r.path.replace(/\/$/, '') === path)
    .map((r) => permissionGateLabel(r.handler))
    .filter((label): label is string => label !== undefined);
}

describe('backup read gates (#13578)', () => {
  it.each(OPEN_FOR_OWN_ORG)('GET %s admits an organization user with backup:read for its own org', (path) => {
    expect(gateLabels(path)).toEqual([OWN_ORG_GATE]);
  });

  it.each(STILL_ORGS_READ)('GET %s still requires organizations:read', (path) => {
    expect(gateLabels(path)).toEqual(['organizations:read']);
  });

  it('no other backup GET uses the own-org gate', () => {
    const withGate = new Set(
      backupRoutes.routes
        .filter((r) => r.method === 'GET' && permissionGateLabel(r.handler) === OWN_ORG_GATE)
        .map((r) => r.path.replace(/\/$/, '')),
    );
    expect([...withGate].sort()).toEqual([...OPEN_FOR_OWN_ORG].sort());
  });
});
