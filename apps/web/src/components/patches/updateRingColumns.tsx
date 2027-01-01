// The columns of the update rings, and what their cells say.
import type { TFunction } from 'i18next';
import { formatDate } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import HashLink from '../shared/HashLink';
import type { ListColumn } from '../shared/list';
import { MissingValue } from '../shared/states';
import { encodePatchListHash } from './patchesHash';
import RingWithoutPolicyNote from './RingWithoutPolicyNote';
import type { UpdateRingItem } from './UpdateRingList';

// Summarizes the ring's auto-approval gate: OS severities and third-party apps
// are independent switches, so a ring can auto-approve one, both, or neither.
function AutoApproveBadges({ ring, t }: { ring: UpdateRingItem; t: TFunction<'patches'> }) {
  const aa = ring.autoApprove;
  const osOn = !!aa?.enabled && aa.severities.length > 0;
  const tpOn = !!aa?.enabled && !!aa.thirdPartyApps;
  const appRuleCount = ring.appRules?.length ?? 0;
  const featureUpdates = ring.featureUpdates;
  // Feature releases are blocked unless the ring says otherwise, so only a
  // ring that allows or pins them gets a badge.
  const featureUpdatesBadge = featureUpdates && featureUpdates.mode !== 'block' && (
    <span
      className="inline-flex items-center rounded-full border bg-muted/40 px-2 py-0.5 text-xs"
      data-testid="ring-feature-updates-badge"
    >
      {featureUpdates.mode === 'pin'
        ? t('patches:updateRingList.badges.featureUpdatesPinned', {
            // 22H2 exists for both Windows 10 and 11, so name the version too.
            release: `${featureUpdates.product === 'windows-10'
              ? t('patches:updateRingForm.featureUpdates.productWindows10')
              : t('patches:updateRingForm.featureUpdates.productWindows11')} ${featureUpdates.targetVersion}`,
          })
        : t('patches:updateRingList.badges.featureUpdatesNewest')}
    </span>
  );
  // Block / pin rules are independent of auto-approval: a manual ring can
  // still hold or pin specific applications.
  const appRulesBadge = appRuleCount > 0 && (
    <span
      className="inline-flex items-center rounded-full border bg-muted/40 px-2 py-0.5 text-xs"
      data-testid="ring-app-rules-badge"
    >
      {t('patches:updateRingList.badges.appRules', { count: appRuleCount })}
    </span>
  );
  if (!osOn && !tpOn) {
    return (
      <div className="flex flex-wrap items-center gap-1">
        <span className="text-muted-foreground">{t('patches:updateRingList.badges.manual')}</span>
        {appRulesBadge}
        {featureUpdatesBadge}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap gap-1">
      {osOn && (
        <span
          className="inline-flex items-center rounded-full border bg-muted/40 px-2 py-0.5 text-xs"
          data-testid={`ring-badge-os-${ring.id}`}
        >
          {t('patches:updateRingList.badges.os', {
            severities: aa!.severities.map((s) => t(/* i18n-dynamic */ `patches:updateRingForm.severities.${s}`)).join(', '),
          })}
        </span>
      )}
      {tpOn && (
        <span
          className="inline-flex items-center rounded-full border bg-muted/40 px-2 py-0.5 text-xs"
          data-testid={`ring-badge-third-party-${ring.id}`}
        >
          {t('patches:updateRingList.badges.thirdParty')}
        </span>
      )}
      {appRulesBadge}
      {featureUpdatesBadge}
    </div>
  );
}

// The count links to the patches it counts.
function HeldIndefinitelyCell({ ring, t }: { ring: UpdateRingItem; t: TFunction<'patches'> }) {
  const held = ring.heldIndefinitely;
  if (!held) return <MissingValue reason="notReported" />;
  if (held.patchCount === 0) return <>{formatNumber(0)}</>;
  const label = t('patches:updateRingList.heldIndefinitely', {
    ring: ring.name,
    patches: held.patchCount,
    devices: held.deviceCount,
  });
  return (
    <HashLink
      hash={encodePatchListHash({ heldRingId: ring.id })}
      data-testid={`ring-held-indefinitely-${ring.id}`}
      title={label}
      aria-label={label}
      className="font-medium text-warning-ink underline underline-offset-2 hover:text-foreground"
    >
      {formatNumber(held.patchCount)}
    </HashLink>
  );
}

export const RING_COLUMNS = ['order', 'ring', 'deferral', 'deadline', 'autoApprove', 'heldIndefinitely', 'devices', 'updated'];

export function updateRingColumns(t: TFunction<'patches'>, onSelect?: (ring: UpdateRingItem) => void): ListColumn<UpdateRingItem>[] {
  const days = (count: number | null | undefined) => (
    <span className="whitespace-nowrap text-muted-foreground">{count ? t('patches:updateRingList.days', { count }) : t('patches:updateRingList.none')}</span>
  );
  return [
    {
      id: 'order', label: t('patches:updateRingList.table.order'), sortKey: 'order', exportValue: (ring) => ring.ringOrder,
      cell: (ring) => (
        <span className="inline-flex h-7 min-w-7 items-center justify-center rounded-full bg-primary/10 px-1 text-xs font-bold text-primary-ink">{ring.ringOrder}</span>
      ),
    },
    {
      id: 'ring', label: t('patches:updateRingList.table.ring'), locked: true, card: 'title', sortKey: 'ring', exportValue: (ring) => ring.name,
      cell: (ring) => (
        <div className="min-w-40">
          <button type="button" onClick={() => onSelect?.(ring)} className="text-left">
            <span className="block font-medium text-foreground hover:text-primary-ink">{ring.name}</span>
            {ring.description && <span className="line-clamp-1 text-xs font-normal text-muted-foreground">{ring.description}</span>}
          </button>
          {ring.usedByPolicy === false && <RingWithoutPolicyNote className="mt-1 font-normal" />}
        </div>
      ),
    },
    { id: 'deferral', label: t('patches:updateRingList.table.deferral'), sortKey: 'deferral', exportValue: (ring) => ring.deferralDays, cell: (ring) => days(ring.deferralDays) },
    {
      id: 'deadline', label: t('patches:updateRingList.table.deadline'), sortKey: 'deadline', exportValue: (ring) => ring.deadlineDays ?? null,
      // A deadline of 0 days is one.
      cell: (ring) => (ring.deadlineDays === 0
        ? <span className="whitespace-nowrap text-muted-foreground">{t('patches:updateRingList.days', { count: 0 })}</span>
        : days(ring.deadlineDays)),
    },
    { id: 'autoApprove', label: t('patches:updateRingList.table.autoApprove'), cell: (ring) => <AutoApproveBadges ring={ring} t={t} /> },
    {
      id: 'heldIndefinitely', label: t('patches:updateRingList.table.heldIndefinitely'), sortKey: 'heldIndefinitely',
      exportValue: (ring) => ring.heldIndefinitely?.patchCount ?? null,
      cell: (ring) => <span className="text-muted-foreground" title={t('patches:updateRingList.heldIndefinitelyHint')}><HeldIndefinitelyCell ring={ring} t={t} /></span>,
    },
    {
      id: 'devices', label: t('patches:updateRingList.table.devices'), sortKey: 'devices', exportValue: (ring) => ring.deviceCount ?? null,
      cell: (ring) => (ring.deviceCount === undefined
        ? <MissingValue reason="notReported" />
        : <span className="text-muted-foreground">{formatNumber(ring.deviceCount)}</span>),
    },
    {
      id: 'updated', label: t('patches:updateRingList.table.updated'), sortKey: 'updated', exportValue: (ring) => ring.updatedAt ?? null,
      cell: (ring) => (ring.updatedAt
        ? <span className="whitespace-nowrap text-muted-foreground">{formatDate(ring.updatedAt)}</span>
        : <MissingValue reason="notReported" />),
    },
  ];
}
