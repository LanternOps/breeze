import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import { readBody } from '../shared/states';
import { fetchWithAuth } from '../../stores/auth';
import type { Baseline } from './BaselineFormModal';

export async function loadBaselines(url: string, init?: Parameters<typeof fetchWithAuth>[1]): Promise<{ baselines: Baseline[]; canManage: boolean }> {
  const body = await readBody<Baseline[] | { data?: Baseline[]; canManage?: boolean } | null>(await fetchWithAuth(url, init));
  const baselines = Array.isArray(body) ? body : body?.data;
  if (!Array.isArray(baselines)) throw new Error('The baselines came without a list');
  return { baselines, canManage: Array.isArray(body) || body?.canManage !== false };
}

/** Why this person cannot change baselines, or null when they can. `canManage` is the API's answer. */
export function useBaselineLimit(canManage: boolean): string | null {
  const { t } = useTranslation(['security', 'flows']);
  const { permissions, can } = usePermissions();
  if (!canManage) return t('flows:bulk.codes.DELEGATION_SCOPE_RESTRICTED');
  // An unknown permission list is left to the server.
  return permissions === undefined || can('organizations', 'write') ? null : t('security:auditBaselinesBaselineList.messages.noPermission');
}

/**
 * The names of the baselines that go off when `baseline` becomes the active
 * one: an organization has one active baseline for each operating system.
 */
export function switchedOffBy(baselines: Baseline[], baseline: { id?: string; orgId: string | null; osType: string }): string {
  return baselines
    .filter((other) => other.isActive && other.id !== baseline.id && other.orgId === baseline.orgId && other.osType === baseline.osType)
    .map((other) => other.name)
    .join(', ');
}
