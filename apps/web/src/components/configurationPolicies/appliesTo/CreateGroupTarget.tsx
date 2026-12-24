import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { FilterConditionGroup } from '@breeze/shared';
import { usePermissions } from '@/lib/permissions';
import { DeviceGroupFormDialog } from '../../devices/DeviceGroupFormDialog';
import { usePartnerGroupCapabilities } from '../../devices/partnerGroups';
import type { PickerOwner } from './TargetPicker';

// Create a dynamic device group from the policy picker (#14666 W2, spec §5.1),
// the #13453 "Save as group" pattern. Shown on the Device Groups page gate:
// `devices:write`, plus the partner-wide policy permission for a partner-wide
// group. The owner follows the picker, never the org switcher: a partner-wide
// group on an MSP policy with no organization chosen, otherwise a group in the
// picker's organization. The dialog saves through `runAction`, so a refused
// create shows the server's message there.

/** The dialog's own empty rule (`DeviceGroupFormDialog` EMPTY_FILTER): with it the dialog opens dynamic. */
export const NEW_GROUP_RULE: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'hostname', operator: 'contains', value: '' }],
};

type CreateGroupTargetProps = {
  owner: PickerOwner;
  /** The picker's chosen organization on an MSP policy; ignored for an org policy. */
  chosenOrg: { id: string; name: string } | null;
  onCreated(group: { id: string; name: string }): void;
  disabled?: boolean;
};

export default function CreateGroupTarget({ owner, chosenOrg, onCreated, disabled = false }: CreateGroupTargetProps) {
  const { t } = useTranslation('policies');
  const { can } = usePermissions();
  const { canCreatePartnerGroup } = usePartnerGroupCapabilities();
  const [open, setOpen] = useState(false);

  const org = owner.kind === 'org' ? { id: owner.orgId, name: owner.orgName ?? owner.orgId } : chosenOrg;
  const partnerWide = org === null;
  if (!can('devices', 'write') || (partnerWide && !canCreatePartnerGroup)) return null;

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <button
        type="button"
        data-testid="target-picker-create-group"
        onClick={() => setOpen(true)}
        disabled={disabled}
        className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-background px-3 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Plus className="h-4 w-4" aria-hidden="true" />
        {partnerWide
          ? t('configurationPolicies.targetPicker.createPartnerGroup')
          : t('configurationPolicies.targetPicker.createGroupInOrganization', { organization: org.name })}
      </button>
      <p data-testid="target-picker-create-group-note" className="text-xs text-muted-foreground">
        {t('configurationPolicies.targetPicker.createGroupSavedNote')}
      </p>
      {open && (
        <DeviceGroupFormDialog
          open
          mode="create"
          initialFilter={NEW_GROUP_RULE}
          {...(partnerWide ? { partnerOnly: true as const } : { organizationOnly: true, ownerOrgId: org.id })}
          onClose={() => setOpen(false)}
          onSaved={(group) => {
            setOpen(false);
            onCreated({ id: group.id, name: group.name });
          }}
        />
      )}
    </div>
  );
}
