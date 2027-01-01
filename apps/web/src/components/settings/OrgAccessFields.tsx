import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import AccessPicker, { type AccessOption } from './AccessPicker';

export type OrgAccessLevel = 'all' | 'selected' | 'none';

type OrgAccessFieldsProps = {
  /** Prefix for element ids so the invite and edit modals never collide. */
  idPrefix: string;
  orgAccess: OrgAccessLevel;
  orgIds: string[];
  organizations: AccessOption[];
  onChange: (orgAccess: OrgAccessLevel, orgIds: string[]) => void;
  /** Validation message for the organization list, if any. */
  orgIdsError?: string;
  /** How often the choice was refused: another number has the same message read out again. */
  refusals?: number;
};

/**
 * A partner membership's organization reach (all / specific / none) plus the
 * organization picker. Shared by the invite form and the Edit User modal
 * (#7034) so both set `partner_users.org_access` / `org_ids` the same way.
 */
export default function OrgAccessFields({
  idPrefix,
  orgAccess,
  orgIds,
  organizations,
  onChange,
  orgIdsError,
  refusals
}: OrgAccessFieldsProps) {
  const { t } = useTranslation('settings');

  return (
    <div className="space-y-3 rounded-md border bg-muted/30 p-4">
      <div>
        <h3 className="text-sm font-semibold">{t('userInviteForm.orgAccess.title')}</h3>
        <p className="text-xs text-muted-foreground">
          {t('userInviteForm.orgAccess.description')}
        </p>
      </div>
      <div className="space-y-2">
        <label htmlFor={`${idPrefix}-access`} className="text-sm font-medium">
          {t('userInviteForm.orgAccess.level')}
        </label>
        <select
          id={`${idPrefix}-access`}
          value={orgAccess}
          onChange={e => onChange(e.target.value as OrgAccessLevel, orgIds)}
          className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        >
          <option value="all">{t('userInviteForm.orgAccess.all')}</option>
          <option value="selected">{t('userInviteForm.orgAccess.selected')}</option>
          <option value="none">{t('userInviteForm.orgAccess.none')}</option>
        </select>
      </div>
      {orgAccess === 'selected' && (
        <div
          role="group"
          aria-labelledby={`${idPrefix}-org-label`}
          className="space-y-2"
        >
          <label id={`${idPrefix}-org-label`} htmlFor={`${idPrefix}-org-search`} className="text-sm font-medium">
            {t('userInviteForm.orgAccess.organizations')}
          </label>
          <AccessPicker
            idPrefix={`${idPrefix}-org`}
            options={organizations}
            selectedIds={orgIds}
            onChange={ids => onChange(orgAccess, ids)}
            searchPlaceholder={t('userInviteForm.orgAccess.searchPlaceholder')}
            emptyLabel={t('userInviteForm.orgAccess.noOrganizations')}
            noMatchLabel={t('userInviteForm.orgAccess.noMatches')}
            removeLabel={name => t('userInviteForm.orgAccess.removeOrg', { name })}
            errorId={orgIdsError ? `${idPrefix}-org-error` : undefined}
          />
          {/* In the page before the text comes, or it would not be read out; empty, it takes no room. */}
          <p id={`${idPrefix}-org-error`} role="alert" className="text-sm text-destructive empty:-mt-2">
            {orgIdsError && <span key={refusals}>{orgIdsError}</span>}
          </p>
        </div>
      )}
    </div>
  );
}
