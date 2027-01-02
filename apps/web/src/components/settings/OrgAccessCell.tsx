import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useOpensRecords } from '@/hooks/useOpensRecords';
import { EntityLink } from '../shared/EntityLink';
import type { AccessOption } from './AccessPicker';
import type { OrgAccessLevel } from './OrgAccessFields';

/** More names than this fold behind their count. */
const NAMES_IN_ROW = 2;

/** Which organizations a member of the partner team can reach, in one table cell. */
export default function OrgAccessCell({
  orgAccess,
  orgIds,
  organizations,
}: {
  orgAccess?: OrgAccessLevel;
  orgIds: string[];
  organizations: AccessOption[];
}) {
  const { t } = useTranslation('settings');
  const opens = useOpensRecords();
  if (!orgAccess) return null;
  if (orgAccess === 'all') return <>{t('userInviteForm.orgAccess.all')}</>;
  if (orgAccess === 'none' || orgIds.length === 0) return <>{t('userInviteForm.orgAccess.none')}</>;

  const named = organizations.filter(org => orgIds.includes(org.id));
  const link = (org: AccessOption) => <EntityLink kind="org" id={opens.org ? org.id : ''} name={org.name} />;
  // An archived organization is not in the list of the page.
  const unnamed = orgIds.length - named.length;
  if (unnamed === 0 && named.length <= NAMES_IN_ROW) {
    return <>{named.map((org, index) => <Fragment key={org.id}>{index > 0 && ', '}{link(org)}</Fragment>)}</>;
  }
  return (
    <details>
      <summary className="cursor-pointer whitespace-nowrap">{t('userList.orgAccess.count', { count: orgIds.length })}</summary>
      <ul className="mt-1 text-xs text-muted-foreground">
        {named.map(org => <li key={org.id}>{link(org)}</li>)}
        {unnamed > 0 && <li>{t('userList.orgAccess.unnamed', { count: unnamed })}</li>}
      </ul>
    </details>
  );
}
