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

/**
 * The deployment list, with its filters and its page:
 *
 *   #deployments[&status=<status>][&type=<schedule>][&from=<day>][&to=<day>][&page=<n>]
 */
export interface DeploymentListView {
  status: string;
  type: string;
  /** YYYY-MM-DD in the reader's own time, or empty. */
  from: string;
  to: string;
  page: number;
}

export const DEPLOYMENT_LIST_TAB = 'deployments';
export const FIRST_DEPLOYMENT_LIST_VIEW: DeploymentListView = { status: 'all', type: 'all', from: '', to: '', page: 1 };

const LIST_STATUSES = ['pending', 'in_progress', 'completed', 'completed_with_errors', 'failed', 'cancelled'];
const LIST_TYPES = ['immediate', 'scheduled', 'maintenance'];

function isDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

export function deploymentListHash({ status, type, from, to, page }: DeploymentListView): string {
  return writeHashKeys(
    `#${DEPLOYMENT_LIST_TAB}`,
    {
      status: one(status === 'all' ? '' : status),
      type: one(type === 'all' ? '' : type),
      from: one(from),
      to: one(to),
      page: one(page > 1 ? String(page) : ''),
    },
    [DEPLOYMENT_LIST_TAB],
  );
}

/** What the hash asks of the list; a value it cannot take counts as not given. */
export function parseDeploymentListView(hash: string): DeploymentListView {
  const { tab, params } = parseHashGrammar(hash, [DEPLOYMENT_LIST_TAB]);
  if (tab !== DEPLOYMENT_LIST_TAB) return FIRST_DEPLOYMENT_LIST_VIEW;
  const taken = (key: string, valid: (value: string) => boolean, otherwise: string) => {
    const value = params[key]?.[0];
    return value !== undefined && valid(value) ? value : otherwise;
  };
  return {
    status: taken('status', (value) => LIST_STATUSES.includes(value), 'all'),
    type: taken('type', (value) => LIST_TYPES.includes(value), 'all'),
    from: taken('from', isDay, ''),
    to: taken('to', isDay, ''),
    page: Number(taken('page', (value) => /^[1-9]\d{0,8}$/.test(value), '1')),
  };
}

/** The start of a day (YYYY-MM-DD) in the reader's own time; `new Date(day)` would be its start in UTC. */
function startOfDay(day: string, daysLater = 0): string {
  const [year, month, date] = day.split('-').map(Number);
  const start = new Date(year!, month! - 1, date! + daysLater).getTime();
  // The API reads years of four digits.
  return new Date(Math.min(start, Date.UTC(9999, 11, 31))).toISOString();
}

/** The day (YYYY-MM-DD) so many days ago in the reader's own time. */
export function dayBefore(days: number, now = new Date()): string {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
}

/**
 * What the server is asked for a view, without its page. The numbers above the
 * list and the list itself both ask with it, so a number is the length of the
 * list it opens. Both chosen days are whole: up to the start of the next one.
 */
export function deploymentListQuery({ status, type, from, to }: DeploymentListView): Record<string, string> {
  return {
    ...(status !== 'all' ? { status } : {}),
    ...(type !== 'all' ? { scheduleType: type } : {}),
    ...(from ? { createdFrom: startOfDay(from) } : {}),
    ...(to ? { createdBefore: startOfDay(to, 1) } : {}),
  };
}
