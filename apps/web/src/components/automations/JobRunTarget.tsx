import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { LEGACY_CONDITION_TYPES, type FilterConditionGroup } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { TargetCountRegion } from '../filters/TargetCount';
import { RUN_EXCLUDED_STATUS, useTargetCount } from '../filters/useTargetCount';
import { readBody, useRead } from '../shared/states/useRead';

/** What a run of a job started now works on, read from the job in the order the run itself reads it. */
export type JobTarget =
  | { type: 'all' }
  | { type: 'filter'; filter: FilterConditionGroup }
  | { type: 'devices'; count: number }
  | { type: 'groups'; ids: string[] }
  /** The conditions of an older job: how many devices they match is only known to the run. */
  | { type: 'conditions'; count: number };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const idsOf = (value: unknown): string[] =>
  (Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && id !== '') : []);

/** `null` when the stored target has a shape this page cannot put into words. */
export function jobTargetOf(conditions: unknown, trigger: unknown): JobTarget | null {
  if (isRecord(conditions)) {
    switch (conditions.type) {
      case 'all': return { type: 'all' };
      case 'devices': return { type: 'devices', count: idsOf(conditions.deviceIds).length };
      case 'groups': return { type: 'groups', ids: idsOf(conditions.groupIds) };
      case 'filter': return isRecord(conditions.filter)
        ? { type: 'filter', filter: conditions.filter as unknown as FilterConditionGroup } : null;
      default: break; // no target: the run reads on
    }
  }
  if (Array.isArray(conditions)) {
    const count = conditions.filter((condition) => isRecord(condition)
      && (LEGACY_CONDITION_TYPES as readonly unknown[]).includes(condition.type)
      && typeof condition.value === 'string' && condition.value !== '').length;
    return count > 0 ? { type: 'conditions', count } : { type: 'all' };
  }
  const ids = idsOf(isRecord(trigger) ? trigger.deviceIds : null);
  return ids.length > 0 ? { type: 'devices', count: ids.length } : { type: 'all' };
}

/** More names than this are a number. */
const GROUP_NAMES_MAX = 5;

function GroupNames({ ids, orgId }: { ids: string[]; orgId: string | null | undefined }): JSX.Element {
  const { t } = useTranslation('scripts');
  const wanted = ids.length > 0 && ids.length <= GROUP_NAMES_MAX;
  const { data } = useRead<Map<string, string>>(wanted ? `/groups?ownerScope=all ${String(orgId)}` : null, async (_key, signal) => {
    const body = await readBody<{ data?: unknown }>(await fetchWithAuth('/groups?ownerScope=all', { signal, orgIdOverride: orgId }));
    return new Map((Array.isArray(body.data) ? body.data : []).filter(isRecord)
      .map((group): [string, string] => [String(group.id), typeof group.name === 'string' ? group.name : '']));
  });
  const names = ids.map((id) => data?.get(id)).filter(Boolean);
  return (
    <span>
      {names.length > 0 && names.length === ids.length
        ? t('automationsPage.runDialog.groups', { names: names.join(', ') })
        : t('common:filters.targets.selectedGroups', { count: ids.length })}
    </span>
  );
}

/** The devices a run started now works on, in the question before it. Without a number where none is known. */
export function JobRunTarget({ target, orgId }: { target: JobTarget | null | undefined; orgId: string | null | undefined }): JSX.Element {
  const { t } = useTranslation('scripts');
  const organizations = useOrgStore((s) => s.organizations) ?? [];
  const allOrgs = orgId === null;
  const counted = target?.type === 'all' || target?.type === 'filter' ? target : null;
  const read = useTargetCount({ target: counted, orgId: orgId ?? undefined, allOrgs, excludeStatus: RUN_EXCLUDED_STATUS });
  const owner = allOrgs ? t('common:layout.org.allOrganizations') : organizations.find((org) => org.id === orgId)?.name;
  return (
    <div className="rounded-md border bg-muted/40 p-3 text-sm" data-testid="job-run-target">
      <p className="text-muted-foreground">{t('common:filters.targets.count.runReaches')}</p>
      {owner && <p>{owner}</p>}
      <div className="font-medium">
        {!target ? <span>{t('automationsPage.runDialog.unknownTarget')}</span>
          : target.type === 'devices' ? <span>{t('common:filters.targets.selectedDevices', { count: target.count })}</span>
            : target.type === 'groups' ? <GroupNames ids={target.ids} orgId={orgId} />
              : target.type === 'conditions' ? <span>{t('automationsPage.runDialog.conditions', { count: target.count })}</span>
                : (
                  <>
                    <span>{target.type === 'all' ? t('common:filters.targets.modes.all') : t('automationsPage.runDialog.filter')}</span>
                    <TargetCountRegion read={read} allOrgs={allOrgs} />
                  </>
                )}
      </div>
    </div>
  );
}
