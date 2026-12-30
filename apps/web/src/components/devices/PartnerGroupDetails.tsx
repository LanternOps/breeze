import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { groupApiErrorMessage } from './partnerGroups';
import { GroupEvaluationStatus, type GroupEvaluation } from './GroupEvaluationStatus';
import { HostedDeviceList } from './DevicesPage';
import { useDeviceListPreview } from './list/useDeviceListPreview';

export type PartnerGroupEvaluation = GroupEvaluation;

export { AllOrgsBadge } from './AllOrgsBadge';

/** A partner group's evaluation, in the per-organization wording. */
export function PartnerGroupEvaluationStatus({ groupId, evaluation }: { groupId: string; evaluation: PartnerGroupEvaluation }) {
  return <GroupEvaluationStatus groupId={groupId} evaluation={evaluation} ownerScope="partner" />;
}

interface GroupMember { deviceId: string; orgId: string; hostname: string; displayName: string | null; status: string }

/** Preference key of every partner group's member list (columns, page size, sort). */
export const PARTNER_GROUP_MEMBERS_LIST_ID = 'groups.partner-members';

/** Columns drawn until the account chooses its own: the old member table's three. */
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
 * actions of the Devices page. The table below is
 * unreachable now and goes in W3b (#13852).
 */
export function PartnerGroupMembers({ groupId, onDevicesChanged }: { groupId: string; onDevicesChanged?: () => void }) {
  const { t } = useTranslation('devices');
  const [expanded, setExpanded] = useState(false);
  const preview = useDeviceListPreview();
  const panelId = `partner-group-members-${groupId}`;

  return (
    <div className="space-y-2">
      <button type="button" data-testid={`partner-group-members-toggle-${groupId}`} aria-expanded={expanded} aria-controls={panelId} onClick={() => setExpanded(!expanded)} className="text-sm text-primary hover:underline">
        {expanded ? t('partnerGroups.hideMembers') : t('partnerGroups.showMembers')}
      </button>
      {expanded && <div id={panelId}>
        {!preview.settled ? (
          <p role="status" className="text-sm text-muted-foreground">{t('partnerGroups.loading')}</p>
        ) : preview.available ? (
          <PartnerGroupMemberList groupId={groupId} onDevicesChanged={onDevicesChanged} />
        ) : (
          <LegacyPartnerGroupMembers groupId={groupId} />
        )}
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

/** The old member table; unreachable now, goes in W3b (#13852). */
function LegacyPartnerGroupMembers({ groupId }: { groupId: string }) {
  const { t } = useTranslation('devices');
  const organizations = useOrgStore((s) => s.organizations);
  const [members, setMembers] = useState<GroupMember[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const response = await fetchWithAuth(`/device-groups/${groupId}/devices`);
        const body = await response.json().catch(() => null);
        if (!response.ok) throw new Error(groupApiErrorMessage(body, t('partnerGroups.membersError')));
        if (active) setMembers(body?.data ?? []);
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : t('partnerGroups.membersError'));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [groupId, attempt, t]);

  return (
    <>
      {loading ? <p role="status" className="text-sm text-muted-foreground">{t('partnerGroups.loading')}</p> : error ? <div role="alert" className="text-sm text-destructive"><p>{error}</p><button type="button" onClick={() => setAttempt(attempt + 1)} className="mt-1 underline">{t('partnerGroups.retry')}</button></div> : members?.length === 0 ? <p className="text-sm text-muted-foreground">{t('partnerGroups.emptyMembers')}</p> : <div className="overflow-x-auto"><table data-testid={`partner-group-members-${groupId}`} className="w-full text-left text-sm">
        <thead><tr className="border-b"><th scope="col" className="py-2 pr-3 font-medium">{t('partnerGroups.device')}</th><th scope="col" className="py-2 pr-3 font-medium">{t('partnerGroups.organizationColumn')}</th><th scope="col" className="py-2 font-medium">{t('partnerGroups.status')}</th></tr></thead>
        <tbody>{members?.map((member) => <tr key={member.deviceId} className="border-b last:border-0"><td className="py-2 pr-3">{member.displayName ?? member.hostname}</td><td className="py-2 pr-3">{organizations.find((org) => org.id === member.orgId)?.name ?? '—'}</td><td className="py-2">{member.status}</td></tr>)}</tbody>
      </table></div>}
    </>
  );
}
