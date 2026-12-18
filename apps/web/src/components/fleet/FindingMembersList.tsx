import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import type { DeviceListContext } from '../../lib/deviceList/deviceListClient';
import { DeviceListView } from '../devices/list/DeviceListView';
import {
  FINDING_MEMBERS_DEFAULT_COLUMNS,
  FINDING_MEMBERS_DEFAULT_SORT,
  FINDING_MEMBERS_HASH_PREFIX,
  FINDING_MEMBERS_LIST_ID,
  findingMemberColumns,
  findingMembersInclude,
  findingMembersPreset,
} from './findingMembers';

export interface FindingMembersListProps {
  findingId: string;
  /** The finding's organization: its members are that organization's devices. */
  orgId: string;
}

const LIST_TEST_ID = 'finding-members-list';

/**
 * A fleet finding's member devices on the shared device list (#13868): the
 * `fleetFinding` projection of the finding, locked to its members, in the
 * finding's organization. The drawer acts on the finding (remediate,
 * acknowledge, dismiss, reopen), so the list adds no device action; the host
 * name opens the device. A finding the caller cannot read reads as no members.
 */
export function FindingMembersList({ findingId, orgId }: FindingMembersListProps) {
  const { t } = useTranslation('common');
  // The finding is one organization's, also in "All organizations" mode.
  const context = useMemo<DeviceListContext>(() => ({ scope: 'org', orgId }), [orgId]);
  const include = useMemo(() => findingMembersInclude(findingId), [findingId]);
  const preset = useMemo(() => findingMembersPreset(t), [t]);
  const columns = useMemo(() => findingMemberColumns(t), [t]);

  return (
    <DeviceListView
      listId={FINDING_MEMBERS_LIST_ID}
      hashPrefix={FINDING_MEMBERS_HASH_PREFIX}
      label={preset.label}
      context={context}
      preset={preset}
      include={include}
      defaultSort={FINDING_MEMBERS_DEFAULT_SORT}
      extraColumns={columns}
      defaultColumns={FINDING_MEMBERS_DEFAULT_COLUMNS}
      handlers={{}}
      rowSelection={false}
      messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
      emptyState={
        <p className="px-6 py-8 text-center text-sm text-muted-foreground" data-testid="finding-members-empty">
          {t('longTail.fleet.FindingDrawer.membersEmpty')}
        </p>
      }
      testId={LIST_TEST_ID}
    />
  );
}
