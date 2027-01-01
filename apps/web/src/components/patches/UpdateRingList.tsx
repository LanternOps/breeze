import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '../shared/EmptyState';
import { SearchBox } from '../shared/filter/SearchBox';
import { ObjectList, type ListQueryState, type ListSource, type ObjectAction } from '../shared/list';
import { RING_LIST_HASH_PREFIX } from './patchesHash';
import type { RingAppRule } from './RingAppRulesSection';
import { RING_COLUMNS, updateRingColumns } from './updateRingColumns';

export type UpdateRingStatus = 'active' | 'disabled';

export type CategoryRule = {
  category: string;
  autoApprove: boolean;
  autoApproveSeverities?: Array<'critical' | 'important' | 'moderate' | 'low'>;
  /** Opt-in: also auto-approve patches with no severity rating in this
   *  category override (#3758). Absent on rules saved before the opt-in
   *  existed. */
  autoApproveUnrated?: boolean;
  deferralDaysOverride?: number | null;
};

// Ring-owned auto-approval gate (#1317): the WHAT-installs settings live on the
// ring, not the config policy.
export type RingAutoApprove = {
  enabled: boolean;
  severities: Array<'critical' | 'important' | 'moderate' | 'low'>;
  deferralDays: number;
  /** Third-party app updates auto-approve independently of severity. Absent on
   *  rings saved before the gate existed. */
  thirdPartyApps?: boolean;
  /** null = inherit the ring's hold. */
  thirdPartyDeferralDays?: number | null;
  /** Opt-in: also auto-approve patches with no severity rating (#3758).
   *  Absent on rings saved before the opt-in existed. */
  autoApproveUnrated?: boolean;
};

/** The ring's Windows feature-release policy (`patch_policies.feature_updates`). */
export type RingFeatureUpdates =
  | { mode: 'block' }
  | { mode: 'allow' }
  | { mode: 'pin'; product: 'windows-11' | 'windows-10'; targetVersion: string };

/** Distinct patches a ring holds with no end date, and the devices waiting for them. */
export type RingHeldCount = { patchCount: number; deviceCount: number };

export type UpdateRingItem = {
  id: string;
  name: string;
  description?: string | null;
  enabled: boolean;
  ringOrder: number;
  deferralDays: number;
  deadlineDays?: number | null;
  gracePeriodHours: number;
  autoApprove?: RingAutoApprove;
  categoryRules?: CategoryRule[];
  /** Per-app block / pin rules the ring enforces (#8187). */
  appRules?: RingAppRule[];
  /** Windows feature releases: block (default) | allow | pin. */
  featureUpdates?: RingFeatureUpdates;
  /** Hold a version that keeps failing (#14129). Absent on rings read before the switch existed: on. */
  holdFailingVersions?: boolean;
  /** Put the previous version back when an update removes the app (#14129). Absent: on. */
  restorePreviousOnMissing?: boolean;
  deviceCount?: number;
  /** Whether a configuration policy uses the ring. Absent: not known to this viewer. */
  usedByPolicy?: boolean;
  /** Patches the ring holds with no end date (#13079). Absent: not read, or the read failed. */
  heldIndefinitely?: RingHeldCount;
  updatedAt?: string;
};

type UpdateRingListProps = {
  rings: UpdateRingItem[];
  /** The page passes these two only to a viewer with the permission that the server asks for. */
  onEdit?: (ring: UpdateRingItem) => void;
  onDelete?: (ring: UpdateRingItem) => void;
  onSelect?: (ring: UpdateRingItem) => void;
  /** Set when the viewer may read rings but not change them (#14047): edit and
   *  delete are shown disabled, with this as the reason. */
  manageDisabledReason?: string;
};

const matches = (ring: UpdateRingItem, { search }: ListQueryState): boolean => {
  const wanted = search.trim().toLowerCase();
  return ring.name.toLowerCase().includes(wanted) || Boolean(ring.description?.toLowerCase().includes(wanted));
};

export default function UpdateRingList({ rings, onEdit, onDelete, onSelect, manageDisabledReason }: UpdateRingListProps) {
  const { t } = useTranslation('patches');
  const columns = useMemo(() => updateRingColumns(t, onSelect), [t, onSelect]);
  const source: ListSource<UpdateRingItem, never> = { kind: 'static', rows: rings, whole: true, matches };

  const action = (
    id: string, label: string, name: 'editRing' | 'deleteRing', act: (ring: UpdateRingItem) => void, more: Partial<ObjectAction<UpdateRingItem, never>>,
  ): ObjectAction<UpdateRingItem, never> => ({
    id,
    label,
    accessibleName: (ring) => t(/* i18n-dynamic */ `updateRingList.${name}`, { name: ring.name }),
    appliesTo: () => true,
    blockedReason: manageDisabledReason,
    surfaces: ['row'],
    run: async (targets) => {
      const ring = targets.mode === 'ids' ? rings.find((one) => one.id === targets.ids[0]) : undefined;
      if (ring) act(ring);
    },
    ...more,
  });
  const actions = [
    ...(onEdit ? [action('edit', t('common:actions.edit'), 'editRing', onEdit, { primary: true })] : []),
    ...(onDelete ? [action('delete', t('common:actions.delete'), 'deleteRing', onDelete, { confirm: 'destructive' })] : []),
  ];

  return (
    <ObjectList<UpdateRingItem, never>
      listId="update-rings"
      hashPrefix={RING_LIST_HASH_PREFIX}
      label={t('updateRingList.title')}
      object={t('common:stateParts.objects.updateRings')}
      columns={columns}
      defaultColumns={RING_COLUMNS}
      // The order in which the rings get an update.
      defaultSort={{ key: 'order', dir: 'asc' }}
      source={source}
      getRowId={(ring) => ring.id}
      getRowLabel={(ring) => ring.name}
      rowSelection={false}
      actions={actions}
      toolbar={(list) => (
        <div className="flex h-10 w-full items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring sm:w-96">
          <SearchBox value={list.search} onChange={list.setSearch} scope={t('updateRingList.searchPlaceholder')} wait={false} testId="update-rings-search" />
        </div>
      )}
      states={{
        empty: <EmptyState title={t('updateRingList.empty')} variant="plain" testId="update-rings-empty" />,
      }}
      testId="update-rings"
    />
  );
}
