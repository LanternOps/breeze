// The Details tab's "Device groups" card (#14588): the groups the device is
// in, whether jobs on each group run on it and, for a group that needs review,
// its admission state. Read-only: a group's name opens the Devices list on that
// group (and state), which is where Admit and Dismiss are.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { DeviceGroupStanding, DeviceGroupStandings } from '@breeze/shared';
import '@/lib/i18n';
import { withRequestLimit } from '@/hooks/requestLimit';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { EmptyState } from '../shared/EmptyState';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import { ListStates } from '../shared/list/ListStates';
import { AllOrgsBadge } from './AllOrgsBadge';
import { admissionStateLabel } from './admissions/AdmissionCell';
import { ADMISSION_HASH_KEY } from './admissions/admissionHash';
import { groupReference } from './deviceGroupMenuData';
import type { Device } from './deviceTypes';
import { devicesListHref } from './list/devicesHref';

const FIRST_ROWS = 10;
const PILL = 'rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground';

type Load =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'forbidden' }
  | { kind: 'ready'; groups: DeviceGroupStanding[]; siteLimited: boolean };

/** Rows that need a decision first, then groups no job runs on, then the rest. */
function rank(group: DeviceGroupStanding): number {
  switch (group.admissionState) {
    case 'removal_proposed': return 0;
    case 'proposed': return 1;
    case 'pinned_unmatched': return 2;
    default: return group.jobs === 'refused' ? 3 : 4;
  }
}

function inOrder(groups: DeviceGroupStanding[]): DeviceGroupStanding[] {
  return [...groups].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** What the platform does. `jobs` decides; the state only says why. */
function effectLine(t: TFunction, { jobs, admissionState }: DeviceGroupStanding): string {
  if (jobs === null) return t('deviceGroupsCard.line.managedByPartner');
  if (jobs === 'refused') return t('deviceGroupsCard.line.refused');
  if (jobs === 'run') {
    return admissionState === 'removal_proposed'
      ? t('deviceGroupsCard.line.removalProposed')
      : t('deviceGroupsCard.line.run');
  }
  switch (admissionState) {
    case 'proposed': return t('deviceGroupsCard.line.proposed');
    case 'dismissed': return t('deviceGroupsCard.line.dismissed');
    case 'pinned_unmatched': return t('deviceGroupsCard.line.pinnedUnmatched');
    default: return t('deviceGroupsCard.line.notAdmitted');
  }
}

function isStandings(body: unknown): body is DeviceGroupStandings {
  return typeof body === 'object' && body !== null && Array.isArray((body as { data?: unknown }).data);
}

function useDeviceGroupStandings(deviceId: string): { load: Load; reload: () => void } {
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const current = useRef<AbortController | null>(null);

  const reload = useCallback(() => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setLoad({ kind: 'loading' });
    void (async () => {
      let next: Load;
      try {
        next = await withRequestLimit(controller.signal, async (signal): Promise<Load> => {
          const res = await fetchWithAuth(`/devices/${deviceId}/groups`, { signal });
          if (res.status === 403) return { kind: 'forbidden' };
          const body: unknown = res.ok ? await res.json() : null;
          return isStandings(body)
            ? { kind: 'ready', groups: inOrder(body.data), siteLimited: body.siteLimited === true }
            : { kind: 'error' };
        });
      } catch {
        next = { kind: 'error' };
      }
      // An answer for a device the page has left is dropped.
      if (!controller.signal.aborted) setLoad(next);
    })();
  }, [deviceId]);

  useEffect(() => {
    reload();
    return () => current.current?.abort();
  }, [reload]);

  return { load, reload };
}

interface DeviceGroupsCardProps {
  device: Pick<Device, 'id' | 'orgId' | 'status'>;
  /** The organization selected in the switcher; null or absent when all are. */
  workingOrgId?: string | null;
}

function GroupRow({ group, device, workingOrgId }: DeviceGroupsCardProps & { group: DeviceGroupStanding }) {
  const { t } = useTranslation('devices');
  const { id, name, type, ownerScope, admissionState } = group;
  const partnerWide = ownerScope === 'partner';
  const href = devicesListHref({
    // Only a group of the device's organization needs the switcher moved to it.
    orgId: !partnerWide && workingOrgId && device.orgId && workingOrgId !== device.orgId ? device.orgId : null,
    filter: groupReference(id),
    extra: admissionState ? { [ADMISSION_HASH_KEY]: admissionState } : undefined,
  });
  return (
    <li className="py-3 first:pt-0 last:pb-0" data-testid={`device-group-row-${id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <a href={href} className={cn(ENTITY_LINK_CLASS, 'text-sm font-medium text-foreground')} data-testid={`device-group-link-${id}`}>
          <span className="min-w-0 truncate">{name}</span>
        </a>
        <span className={PILL}>{type === 'static' ? t('deviceGroupsPage.static') : t('deviceGroupsPage.dynamic')}</span>
        {partnerWide && <AllOrgsBadge groupId={id} />}
        {admissionState && (
          <span className={PILL} data-testid={`device-group-state-${id}`}>{admissionStateLabel(t, admissionState)}</span>
        )}
        {partnerWide && admissionState && workingOrgId && (
          <span className="text-xs text-muted-foreground" data-testid={`device-group-all-orgs-${id}`}>
            {t('deviceGroupsCard.selectAllOrgs')}
          </span>
        )}
      </div>
      <p className="mt-1 text-sm text-muted-foreground" data-testid={`device-group-line-${id}`}>{effectLine(t, group)}</p>
    </li>
  );
}

function CardBody({ device, workingOrgId }: DeviceGroupsCardProps) {
  const { t } = useTranslation('devices');
  const { load, reload } = useDeviceGroupStandings(device.id);
  const [showAll, setShowAll] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);

  // "Show all" goes away when used, so focus moves to the first row it added.
  useEffect(() => {
    if (showAll) listRef.current?.children[FIRST_ROWS]?.querySelector('a')?.focus();
  }, [showAll]);

  if (load.kind === 'loading' || load.kind === 'forbidden') {
    return <ListStates state={load} object={t('common:stateParts.objects.deviceGroups')} columnCount={3} testId="device-groups" />;
  }
  if (load.kind === 'error') {
    return (
      <ListStates
        state={{ kind: 'error', message: t('deviceGroupsCard.loadError') }}
        object={t('common:stateParts.objects.deviceGroups')}
        columnCount={3}
        onRetry={reload}
        testId="device-groups"
      />
    );
  }

  const { groups, siteLimited } = load;
  const shown = showAll ? groups : groups.slice(0, FIRST_ROWS);
  return (
    <>
      {groups.length === 0 ? (
        <EmptyState
          size="sm"
          variant="plain"
          headingLevel={4}
          title={t('deviceGroupsCard.empty')}
          testId="device-groups-empty"
          action={
            <a href="/devices/groups" className={cn(ENTITY_LINK_CLASS, 'text-sm')} data-testid="device-groups-open-page">
              {t('deviceGroupsCard.openPage')}
            </a>
          }
        />
      ) : (
        <ul ref={listRef} className="divide-y">
          {shown.map((group) => <GroupRow key={group.id} group={group} device={device} workingOrgId={workingOrgId} />)}
        </ul>
      )}
      {!showAll && groups.length > FIRST_ROWS && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="mt-3 inline-flex h-9 items-center rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted"
          data-testid="device-groups-show-all"
        >
          {t('deviceGroupsCard.showAll', { count: groups.length })}
        </button>
      )}
      {siteLimited && (
        <p className="mt-3 text-xs text-muted-foreground" data-testid="device-groups-site-limited">
          {t('deviceGroupsCard.siteLimited')}
        </p>
      )}
    </>
  );
}

export default function DeviceGroupsCard({ device, workingOrgId }: DeviceGroupsCardProps) {
  const { t } = useTranslation('devices');
  // A removed device's admissions have ended, though some memberships can remain.
  if (device.status === 'decommissioned') return null;
  return (
    <section className="rounded-lg border bg-card p-6 shadow-xs" aria-labelledby="device-groups-card-title" data-testid="device-groups-card">
      <h3 id="device-groups-card-title" className="mb-4 text-base font-semibold">{t('deviceGroupsCard.title')}</h3>
      {/* Keyed, so "Show all" does not carry over to the next device. */}
      <CardBody key={device.id} device={device} workingOrgId={workingOrgId} />
    </section>
  );
}
