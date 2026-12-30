import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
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
  if (!orgAccess) return null;
  if (orgAccess === 'all') return <>{t('userInviteForm.orgAccess.all')}</>;
  if (orgAccess === 'none' || orgIds.length === 0) return <>{t('userInviteForm.orgAccess.none')}</>;

  const names = organizations.filter(org => orgIds.includes(org.id)).map(org => org.name);
  // An archived organization is not in the list of the page.
  const unnamed = orgIds.length - names.length;
  if (unnamed === 0 && names.length <= NAMES_IN_ROW) return <>{names.join(', ')}</>;
  return (
    <details>
      <summary className="cursor-pointer whitespace-nowrap">{t('userList.orgAccess.count', { count: orgIds.length })}</summary>
      <ul className="mt-1 text-xs text-muted-foreground">
        {names.map((name, index) => <li key={`${index}-${name}`}>{name}</li>)}
        {unnamed > 0 && <li>{t('userList.orgAccess.unnamed', { count: unnamed })}</li>}
      </ul>
    </details>
  );
}
