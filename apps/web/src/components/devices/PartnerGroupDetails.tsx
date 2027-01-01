import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GroupEvaluationStatus, type GroupEvaluation } from './GroupEvaluationStatus';
import { HostedDeviceList } from './DevicesPage';

export type PartnerGroupEvaluation = GroupEvaluation;

export { AllOrgsBadge } from './AllOrgsBadge';

/** A partner group's evaluation, in the per-organization wording. */
export function PartnerGroupEvaluationStatus({ groupId, evaluation }: { groupId: string; evaluation: PartnerGroupEvaluation }) {
  return <GroupEvaluationStatus groupId={groupId} evaluation={evaluation} ownerScope="partner" />;
}

/** Preference key of every partner group's member list (columns, page size, sort). */
export const PARTNER_GROUP_MEMBERS_LIST_ID = 'groups.partner-members';

/** Columns drawn until the account chooses its own. */
const MEMBER_DEFAULT_COLUMNS = ['hostname', 'organization', 'status'] as const;

/** A partner group spans its partner's organizations: the list reads every one the caller may reach. */
const ALL_ORGANIZATIONS = { scope: 'all' } as const;

/** Hash key prefix of one group's member list; the Device Groups page can show several. */
export function partnerGroupMembersHashPrefix(groupId: string): string {
  return `members-${groupId}`;
}

/**
 * A partner group's members, behind a Show members toggle on its Device Groups
 * card. Nothing is read until the toggle opens it. The members are the shared
 * device list fixed to the group (`scope.groupIds`, so they are limited to the
 * caller's organizations and sites like any list read), with the row and bulk
 * actions of the Devices page.
 */
export function PartnerGroupMembers({ groupId, onDevicesChanged }: { groupId: string; onDevicesChanged?: () => void }) {
  const { t } = useTranslation('devices');
  const [expanded, setExpanded] = useState(false);
  const panelId = `partner-group-members-${groupId}`;

  return (
    <div className="space-y-2">
      <button type="button" data-testid={`partner-group-members-toggle-${groupId}`} aria-expanded={expanded} aria-controls={panelId} onClick={() => setExpanded(!expanded)} className="text-sm text-primary hover:underline">
        {expanded ? t('partnerGroups.hideMembers') : t('partnerGroups.showMembers')}
      </button>
      {expanded && <div id={panelId}>
        <PartnerGroupMemberList groupId={groupId} onDevicesChanged={onDevicesChanged} />
      </div>}
    </div>
  );
}

function PartnerGroupMemberList({ groupId, onDevicesChanged }: { groupId: string; onDevicesChanged?: () => void }) {
  const { t } = useTranslation('devices');
  const scopeGroupIds = useMemo(() => [groupId], [groupId]);
  return (
    <HostedDeviceList
      context={ALL_ORGANIZATIONS}
      onDevicesChanged={onDevicesChanged}
      list={{
        listId: PARTNER_GROUP_MEMBERS_LIST_ID,
        hashPrefix: partnerGroupMembersHashPrefix(groupId),
        label: t('partnerGroups.membersLabel'),
        scopeGroupIds,
        defaultColumns: MEMBER_DEFAULT_COLUMNS,
        emptyState: <p className="p-6 text-sm text-muted-foreground">{t('partnerGroups.emptyMembers')}</p>,
        testId: `partner-group-members-${groupId}`,
      }}
    />
  );
}
