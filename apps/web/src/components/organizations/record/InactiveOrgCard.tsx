import { useLayoutEffect, useState } from 'react';
import { Building2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '@/components/shared/EmptyState';
import { STATE_BUTTON } from '@/components/shared/states/stateButton';
import { formatDate } from '@/lib/dateTimeFormat';
import { statusLabelKeys } from '@/lib/orgStatus';
import { useOrgStore, type Organization } from '@/stores/orgStore';
import OrgReportHistory from './OrgReportHistory';
import type { OrgFetch } from './orgRecordFetch';

/** The organization's row in the store while it is suspended or churned: the only place its name is known then. */
export const inactiveOrgRow = (organizations: Organization[], orgId: string): Organization | null =>
  organizations.find((o) => o.id === orgId && (o.status === 'suspended' || o.status === 'churned')) ?? null;

/**
 * In place of "not found" for a suspended or churned organization: a partner
 * token cannot reach it through the record read, but it is still their customer.
 * It is named from the list's cached row; without one (a fresh load) the card
 * says what is known, and its report history can be read either way (#6771, #6850).
 *
 * Its title is the page's first-level heading while it is on screen, which
 * `onShown` tells the page.
 */
export default function InactiveOrgCard({
  orgId,
  orgFetch,
  onShown,
}: {
  orgId: string;
  orgFetch: OrgFetch;
  onShown(shown: boolean): void;
}) {
  const { t } = useTranslation('organizations');
  const { t: tSettings } = useTranslation('settings');
  const row = useOrgStore((s) => inactiveOrgRow(s.organizations, orgId));
  // The list can be read again without the row: the name does not go with it.
  const [first] = useState(row);
  // Before the paint: there is never a frame with two such headings.
  useLayoutEffect(() => {
    onShown(true);
    return () => onShown(false);
  }, [onShown]);
  const org = row ?? first;
  const status = org && tSettings(/* i18n-dynamic */ statusLabelKeys[org.status]);
  return (
    <div className="space-y-4">
      <EmptyState
        testId="org-record-lifecycle"
        icon={<Building2 className="h-7 w-7" />}
        headingLevel={1}
        title={org ? org.name : t('orgRecord.lifecycle.unknownTitle')}
        description={status ? t('orgRecord.lifecycle.inaccessible', { status }) : t('orgRecord.lifecycle.inaccessibleHistoryOnly')}
        intro={
          org?.createdAt ? (
            <p className="text-xs text-muted-foreground">{t('orgRecord.header.created', { date: formatDate(org.createdAt) })}</p>
          ) : undefined
        }
        action={
          <a href="/organizations" className={STATE_BUTTON}>
            {t('orgRecord.lifecycle.backToList')}
          </a>
        }
      />
      <OrgReportHistory orgId={orgId} orgFetch={orgFetch} statusLabel={status || t('orgRecord.lifecycle.genericStatusLabel')} />
    </div>
  );
}
