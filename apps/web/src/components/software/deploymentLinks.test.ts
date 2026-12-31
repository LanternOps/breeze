import { describe, expect, it } from 'vitest';
import { deploymentHash, fleetRequestHash, parseDeploymentsTarget } from './deploymentLinks';

describe('deployment addresses', () => {
  it('a deployment of a fleet request carries its organization and the way back', () => {
    const target = { deploymentId: 'd3', orgId: 'o2', fleetRequestId: 'r1' };
    expect(deploymentHash(target)).toBe('#deployment=d3&org=o2&fleet-request=r1');
    expect(parseDeploymentsTarget(deploymentHash(target))).toEqual(target);
  });

  it('links written before still open: the id alone, and a fleet request', () => {
    expect(deploymentHash({ deploymentId: 'd1' })).toBe('#deployment=d1');
    expect(parseDeploymentsTarget('deployment=d1')).toEqual({ deploymentId: 'd1' });
    expect(parseDeploymentsTarget('fleet-request=a%2Fb')).toEqual({ fleetRequestId: 'a/b' });
    expect(fleetRequestHash('a/b')).toBe('#fleet-request=a%2Fb');
  });

  it('names nothing for another hash, an empty id or a stray %', () => {
    for (const hash of ['', 'catalog', 'deployments', 'deployment=', 'fleet-request=%', 'org=o1']) {
      expect(parseDeploymentsTarget(hash), hash).toBeUndefined();
    }
  });
});
