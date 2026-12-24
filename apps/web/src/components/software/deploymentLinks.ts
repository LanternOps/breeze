/**
 * The addresses of the Deployments tab of /software:
 *
 *   #deployment=<id>[&org=<orgId>][&fleet-request=<requestId>]   one deployment
 *   #fleet-request=<requestId>                                   one fleet request
 *
 * `org` is the organization the deployment belongs to. The server reads a
 * deployment in one organization, so under "All organizations" a link without
 * it opens nothing. `fleet-request` is where Back goes.
 */
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';

export interface DeploymentTarget {
  deploymentId: string;
  orgId?: string;
  /** The fleet request the deployment was opened from. */
  fleetRequestId?: string;
}

export type DeploymentsTarget = DeploymentTarget | { deploymentId?: undefined; fleetRequestId: string };

const one = (value: string | null | undefined): string[] | null => (value ? [value] : null);

export function deploymentHash({ deploymentId, orgId, fleetRequestId }: DeploymentTarget): string {
  return writeHashKeys('', { deployment: [deploymentId], org: one(orgId), 'fleet-request': one(fleetRequestId) }, []);
}

export function fleetRequestHash(requestId: string): string {
  return writeHashKeys('', { 'fleet-request': [requestId] }, []);
}

/** The deployment or fleet request the hash names; undefined when it names neither. */
export function parseDeploymentsTarget(hash: string): DeploymentsTarget | undefined {
  try {
    decodeURIComponent(hash);
  } catch {
    // A pasted link with a stray "%" names nothing.
    return undefined;
  }
  const { params } = parseHashGrammar(hash, []);
  const deploymentId = params.deployment?.[0];
  const fleetRequestId = params['fleet-request']?.[0];
  const orgId = params.org?.[0];
  if (deploymentId) {
    return { deploymentId, ...(orgId ? { orgId } : {}), ...(fleetRequestId ? { fleetRequestId } : {}) };
  }
  return fleetRequestId ? { fleetRequestId } : undefined;
}
