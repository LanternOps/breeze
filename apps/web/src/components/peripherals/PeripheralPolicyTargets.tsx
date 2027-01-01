import { useMemo } from 'react';
import { X } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import AssignmentPreview from '../configurationPolicies/appliesTo/AssignmentPreview';
import TargetPicker, { type PickerOwner } from '../configurationPolicies/appliesTo/TargetPicker';
import type { DraftRow } from '../configurationPolicies/appliesTo/appliesToDraft';
import { useAssignmentPreview } from '../configurationPolicies/appliesTo/useAssignmentPreview';
import { targetNameKey, useTargetNames } from '../configurationPolicies/appliesTo/useTargetNames';
import type { PeripheralPolicy } from './peripheralView';

/** The kinds of target that the server takes: one kind for each policy. */
export const TARGET_TYPES = ['organization', 'site', 'group', 'device'] as const;
export type TargetType = (typeof TARGET_TYPES)[number];
type PickedType = Exclude<TargetType, 'organization'>;
const LEVELS = { site: 'site', group: 'device_group', device: 'device' } as const;
const ID_KEYS = { site: 'siteIds', group: 'groupIds', device: 'deviceIds' } as const;
/** The targets listed at once: a stored policy can hold thousands, and each name is a read of its own. */
const SHOWN = 50;

export interface PickedTarget { id: string; name: string | null }

/** Where a policy is aimed. Each kind keeps its own choice, so looking at another kind loses nothing. */
export interface PolicyTargets extends Record<PickedType, PickedTarget[]> {
  type: TargetType;
}

export const NO_TARGETS: PolicyTargets = { type: 'organization', site: [], group: [], device: [] };

export function storedTargets(policy: Pick<PeripheralPolicy, 'targetType' | 'targetIds'>): PolicyTargets {
  const type = TARGET_TYPES.find((one) => one === policy.targetType) ?? 'organization';
  // Ids of another kind can be stored as well. They count for nothing today, and must not come into force unseen.
  return type === 'organization' ? NO_TARGETS
    : { ...NO_TARGETS, type, [type]: (policy.targetIds?.[ID_KEYS[type]] ?? []).map((id) => ({ id, name: null })) };
}

/** What the server is sent: the chosen kind, and the ids of that kind alone. */
export const targetBody = ({ type, ...picked }: PolicyTargets) => ({
  targetType: type,
  targetIds: type === 'organization' ? {} : { [ID_KEYS[type]]: picked[type].map(({ id }) => id).sort() },
});

/** The targets of a stored policy in a few words, or null for a kind that this page does not know. */
export function targetSummary(policy: PeripheralPolicy, t: TFunction<'peripherals'>): string | null {
  const ids = policy.targetIds ?? {};
  switch (policy.targetType) {
    case 'organization':
      return policy.orgId === null ? t('peripheralPolicyForm.targets.everyOrganization') : t('peripheralPolicyForm.targets.organization');
    case 'site':
      return t('peripheralPolicyForm.targets.site', { total: ids.siteIds?.length ?? 0 });
    case 'group':
      return t('peripheralPolicyForm.targets.group', { total: ids.groupIds?.length ?? 0 });
    case 'device':
      return t('peripheralPolicyForm.targets.device', { total: ids.deviceIds?.length ?? 0 });
    default:
      return null;
  }
}

/** Aims a policy of one organization: at all its devices, or at sites, device groups or devices in it. */
export default function PeripheralPolicyTargets({ orgId, orgName, targets, onChange, disabled }: {
  orgId: string;
  orgName: string | null;
  targets: PolicyTargets;
  onChange: (targets: PolicyTargets) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation('peripherals');
  const { type } = targets;
  const owner = useMemo<PickerOwner>(() => ({ kind: 'org', orgId, orgName }), [orgId, orgName]);
  const picked = type === 'organization' ? null : targets[type];
  const rows = useMemo<DraftRow[]>(() => {
    const row = (level: 'organization' | 'site' | 'device_group' | 'device', targetId: string, name: string | null): DraftRow =>
      ({ kind: 'added', key: targetId, level, targetId, name, priority: 0, roleFilter: null, osFilter: null });
    return type === 'organization' ? [row('organization', orgId, orgName)] : targets[type].slice(0, SHOWN).map(({ id, name }) => row(LEVELS[type], id, name));
  }, [type, targets, orgId, orgName]);
  const names = useTargetNames(rows, owner, null);
  const previews = useAssignmentPreview(rows, owner, null);
  const set = (kind: PickedType, next: PickedTarget[]) => onChange({ ...targets, [kind]: next });

  return (
    <div data-testid="peripheral-policy-targets">
      <label className="text-sm font-medium" htmlFor="peripheral-policy-target-type">{t('peripheralPolicyForm.appliesTo')}</label>
      <select
        id="peripheral-policy-target-type"
        value={type}
        disabled={disabled}
        onChange={(e) => onChange({ ...targets, type: e.target.value as TargetType })}
        className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
      >
        {TARGET_TYPES.map((one) => (
          <option key={one} value={one}>{t(/* i18n-dynamic */ `peripheralPolicyForm.targetTypes.${one}`)}</option>
        ))}
      </select>
      {type === 'organization' && <AssignmentPreview preview={previews[orgId]} rowKey={orgId} />}
      {type !== 'organization' && picked && (
        <div className="mt-2 space-y-3 rounded-md border p-3">
          {picked.length > 0 && (
            <ul className="divide-y rounded-md border">
              {picked.slice(0, SHOWN).map(({ id, name }) => {
                const label = name ?? names[targetNameKey(LEVELS[type], id)] ?? id.slice(0, 8);
                return (
                  <li key={id} className="flex items-center gap-3 px-3 py-2 text-sm">
                    <div className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{label}</span>
                      <AssignmentPreview preview={previews[id]} rowKey={id} />
                    </div>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => set(type, picked.filter((one) => one.id !== id))}
                      aria-label={t('peripheralPolicyForm.removeTarget', { name: label })}
                      className="rounded-md p-1 text-muted-foreground hover:bg-muted"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {picked.length > SHOWN && (
            <p className="text-xs text-muted-foreground">{t('peripheralPolicyForm.moreTargets', { shown: formatNumber(SHOWN), total: formatNumber(picked.length) })}</p>
          )}
          {/* Enter in the search belongs to the search: without this it would save the policy. */}
          <div onKeyDown={(e) => { if (e.key === 'Enter' && e.target instanceof HTMLInputElement && e.currentTarget.contains(e.target)) e.preventDefault(); }}>
            <TargetPicker
              key={type}
              owner={owner}
              onlyLevel={LEVELS[type]}
              onPick={({ targetId, name }) => set(type, [...picked, { id: targetId, name }])}
              isListed={(_level, id) => picked.some((one) => one.id === id)}
              disabled={disabled}
            />
          </div>
        </div>
      )}
      <p className="mt-1 text-xs text-muted-foreground">{t('peripheralPolicyForm.targetLinkHint')}</p>
    </div>
  );
}
