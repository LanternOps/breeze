/**
 * #13578 — which /orgs reads take the own-organization read gate, and how.
 * Registration-level (no database): the gate label carries where the org is
 * named and the grant, so a route that drops `orgIdFrom` (and with it the
 * strict fallback for a foreign org id) fails here.
 */
import { describe, expect, it } from 'vitest';
import { permissionGateLabel } from '../middleware/permissionGate';
import { orgRoutes } from './orgs';

function gateLabels(method: string, path: string): string[] {
  return orgRoutes.routes
    .filter((r) => r.method === method && r.path === path)
    .map((r) => permissionGateLabel(r.handler))
    .filter((label): label is string => label !== undefined && label.startsWith('organizations:read'));
}

describe('/orgs own-organization read gates (#13578)', () => {
  it('GET /organizations/:id/effective-settings checks the :id path param', () => {
    expect(gateLabels('GET', '/organizations/:id/effective-settings')).toEqual(['organizations:read|own-org@param:id']);
  });

  it('GET / names no org (the handler pins the token org)', () => {
    expect(gateLabels('GET', '/')).toEqual(['organizations:read|own-org']);
  });

  it('no other /orgs route uses the own-org gate', () => {
    const withGate = orgRoutes.routes
      .filter((r) => permissionGateLabel(r.handler)?.startsWith('organizations:read|own-org'))
      .map((r) => `${r.method} ${r.path}`)
      .sort();
    expect(withGate).toEqual(['GET /', 'GET /organizations/:id/effective-settings']);
  });
});
