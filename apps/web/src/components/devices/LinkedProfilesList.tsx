/**
 * The Linked Profiles tab's members on the shared device list (feature #13852
 * W5, #13866): a static list of at most `MAX_LINK_GROUP_SIZE` rows, from the
 * tab's own read of the link group. The group's actions stay in the tab's
 * header; each row links to its device.
 */
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ENABLE_ENDPOINT_MESSAGING } from '../../lib/featureFlags';
import type { ListColumn } from '../shared/list/types';
import type { DeviceRow } from '../../lib/deviceList/types';
import { DeviceListView } from './list/DeviceListView';

/** Preference key of the tab's list. */
export const LINKED_PROFILES_LIST_ID = 'device-linked-profiles';
/** The member's place in the group: its role (vm_host), and which row is the device shown. */
export const LINK_MEMBER_COLUMN_ID = 'linkGroup.member';

/** The old table's columns; the only ones the group read fills. */
const LINKED_PROFILES_COLUMNS = ['hostname', LINK_MEMBER_COLUMN_ID, 'os', 'osVersion', 'status', 'agentVersion', 'lastSeen'] as const;

export function LinkedProfilesList({ rows, deviceId, isVmHost }: { rows: DeviceRow[]; deviceId: string; isVmHost: boolean }) {
  const { t } = useTranslation('devices');
  const extraColumns = useMemo<ListColumn<DeviceRow>[]>(() => {
    const roleLabel = (role: string | null) =>
      role === 'host'
        ? t('deviceLinkedProfilesTab.roleHost')
        : role === 'guest'
          ? t('deviceLinkedProfilesTab.roleGuest')
          : null;
    return [
      {
        id: LINK_MEMBER_COLUMN_ID,
        label: isVmHost ? t('deviceLinkedProfilesTab.role') : t('deviceLinkedProfilesTab.profile'),
        defaultVisible: true,
        card: 'subtitle',
        testId: 'device-col-link-member',
        cell: (row) => {
          const current = row.id === deviceId;
          // Only a role the data carries; a null or unknown role is a dash, never "Guest".
          const role = isVmHost ? roleLabel(row.linkGroupRole) : null;
          return (
            <span className="inline-flex items-center gap-2" data-testid={`linked-profile-member-${row.id}`}>
              {isVmHost && (
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${
                    row.linkGroupRole === 'host' ? 'border-primary/40 text-primary' : 'text-muted-foreground'
                  }`}
                >
                  {role ?? '—'}
                </span>
              )}
              {current && <span className="text-xs text-muted-foreground">{t('deviceLinkedProfilesTab.thisDevice')}</span>}
              {!isVmHost && !current && <span className="text-muted-foreground">—</span>}
            </span>
          );
        },
        exportValue: (row) => (isVmHost ? roleLabel(row.linkGroupRole) : row.id === deviceId ? t('deviceLinkedProfilesTab.thisDevice') : null),
      },
    ];
  }, [t, deviceId, isVmHost]);

  return (
    <DeviceListView
      listId={LINKED_PROFILES_LIST_ID}
      hashPrefix="linked"
      label={isVmHost ? t('deviceLinkedProfilesTab.vmHostTitle') : t('deviceLinkedProfilesTab.multibootTitle')}
      context={{ scope: 'all' }}
      staticRows={rows}
      extraColumns={extraColumns}
      defaultColumns={LINKED_PROFILES_COLUMNS}
      handlers={{}}
      rowSelection={false}
      // The list is the one group: every profile is a plain row, none folded.
      multibootGroups={false}
      messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
      testId="linked-profiles-list"
    />
  );
}
