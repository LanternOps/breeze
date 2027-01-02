import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import AccessPicker, { type AccessOption } from './AccessPicker';

export type SiteAccessLevel = 'all' | 'selected';

type SiteAccessFieldsProps = {
  /** Prefix for element ids. */
  idPrefix: string;
  siteAccess: SiteAccessLevel;
  siteIds: string[];
  /** Null while the sites are not known. */
  sites: AccessOption[] | null;
  failed?: boolean;
  onRetry?: () => void;
  onChange: (siteAccess: SiteAccessLevel, siteIds: string[]) => void;
  /** Validation message for the site list, if any. */
  siteIdsError?: string;
  /** As in `OrgAccessFields`. */
  refusals?: number;
};

/**
 * An organization membership's site reach (`organization_users.site_ids`): all
 * sites, or only the ones picked. The organization-side sibling of
 * `OrgAccessFields`.
 */
export default function SiteAccessFields({
  idPrefix,
  siteAccess,
  siteIds,
  sites,
  failed = false,
  onRetry,
  onChange,
  siteIdsError,
  refusals
}: SiteAccessFieldsProps) {
  const { t } = useTranslation('settings');

  return (
    <div className="space-y-3 rounded-md border bg-muted/30 p-4">
      <div className="space-y-2">
        <label htmlFor={`${idPrefix}-site-access`} className="text-sm font-medium">
          {t('userInviteForm.siteAccess.title')}
        </label>
        <select
          id={`${idPrefix}-site-access`}
          data-testid={`${idPrefix}-site-access`}
          value={siteAccess}
          onChange={e => onChange(e.target.value as SiteAccessLevel, siteIds)}
          className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        >
          <option value="all">{t('userInviteForm.siteAccess.all')}</option>
          <option value="selected">{t('userInviteForm.siteAccess.selected')}</option>
        </select>
      </div>
      {siteAccess === 'selected' && (
        <div className="space-y-2">
          <label htmlFor={`${idPrefix}-site-search`} className="text-sm font-medium">
            {t('userInviteForm.siteAccess.sites')}
          </label>
          {failed ? (
            <p role="alert" data-testid={`${idPrefix}-site-error`} className="text-sm text-destructive">
              {t('userInviteForm.siteAccess.loadError')}{' '}
              <button
                type="button"
                data-testid={`${idPrefix}-site-retry`}
                onClick={onRetry}
                className="underline hover:text-foreground"
              >
                {t('common:actions.retry')}
              </button>
            </p>
          ) : (
            <AccessPicker
              idPrefix={`${idPrefix}-site`}
              options={sites ?? []}
              selectedIds={siteIds}
              onChange={ids => onChange(siteAccess, ids)}
              searchPlaceholder={t('userInviteForm.siteAccess.searchPlaceholder')}
              emptyLabel={sites === null ? t('common:states.loading') : t('userInviteForm.siteAccess.noSites')}
              noMatchLabel={t('userInviteForm.siteAccess.noMatches')}
              removeLabel={name => t('userInviteForm.siteAccess.removeSite', { name })}
              errorId={siteIdsError ? `${idPrefix}-site-error` : undefined}
            />
          )}
          {/* In the page before the text comes, or it would not be read out; empty, it takes no room. */}
          <p id={`${idPrefix}-site-error`} role="alert" className="text-sm text-destructive empty:-mt-2">
            {siteIdsError && <span key={refusals}>{siteIdsError}</span>}
          </p>
        </div>
      )}
    </div>
  );
}
