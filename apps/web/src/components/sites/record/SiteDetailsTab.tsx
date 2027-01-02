import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '@/stores/auth';
import { runAction, ActionError } from '@/lib/runAction';
import { showToast } from '@/components/shared/Toast';
import { formatTime as formatUserTime } from '@/lib/dateTimeFormat';
import TimezoneSelect from '@/components/shared/TimezoneSelect';
import ContactResponsibilitiesCard from '@/components/shared/ContactResponsibilitiesCard';
import type { SiteRecordSite } from './SiteDevicesTab';
import type { SiteDraft } from './useSiteDraft';

// The API stores `address` and `contact` as nested JSONB objects (see the
// `sites` table + `siteContactSchema` in apps/api/src/routes/orgs.ts). The
// form fields below are flat, so handleSaveDetails maps between
// the two shapes. Sending flat keys would have them silently stripped by the
// route's Zod validation — the bug that made saves appear to reset.

const formatTime = (date: Date) =>
  formatUserTime(date, { hour: 'numeric', minute: '2-digit' });

export interface SiteDetailsTabProps {
  site: SiteRecordSite;
  /** `sites:write`: without it the form is read-only and Save is absent. */
  canWrite: boolean;
  /** "All contacts" leads to the organization record, which organization users cannot open. */
  isPartnerScope: boolean;
  /** The page owns the draft and save status so they survive a tab switch (rule 14). */
  draft: SiteDraft;
  onFieldChange: <K extends keyof SiteDraft>(key: K, value: SiteDraft[K]) => void;
  /** Called with the PATCH answer merged over the site, and the saved-at label. */
  onSaved: (site: SiteRecordSite, savedAt: string) => void;
}

/** The one editor of a site's fields (spec §4.1: Sites list and org Sites tab route Edit here). */
export default function SiteDetailsTab({ site, canWrite, isPartnerScope, draft, onFieldChange, onSaved }: SiteDetailsTabProps) {
  const { t } = useTranslation('settings');
  const [error, setError] = useState<string>();

  const [saving, setSaving] = useState(false);
  const field = (key: keyof SiteDraft) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    onFieldChange(key, e.target.value);

  const handleSaveDetails = async () => {
    setSaving(true);
    setError(undefined);
    try {
      const updated = await runAction<SiteRecordSite>({
        request: () => fetchWithAuth(`/orgs/sites/${site.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            name: draft.name,
            timezone: draft.timezone,
            address: {
              line1: draft.line1,
              line2: draft.line2 || undefined,
              city: draft.city,
              state: draft.state,
              postalCode: draft.postalCode,
              country: draft.country,
            },
            contact: {
              name: draft.contactName,
              email: draft.contactEmail,
              phone: draft.contactPhone,
            },
          }),
        }),
        errorFallback: t('siteDetailPage.errors.saveSite'),
        successMessage: t('common:states.saved'),
      });
      // The PATCH answer replaces the site (the record's header and facts follow);
      // merged over the loaded site so a field the PATCH does not return (device count) survives.
      onSaved({ ...site, ...updated }, formatTime(new Date()));
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('siteDetailPage.errors.generic') });
      setError(err instanceof Error ? err.message : t('siteDetailPage.errors.generic'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}
      <ContactResponsibilitiesCard orgId={site.orgId} siteId={site.id} />
      {!canWrite && (
        <p role="note" data-testid="site-details-read-only" className="rounded-md border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
          {t('siteDetailPage.details.readOnly')}
        </p>
      )}
      <fieldset disabled={!canWrite} className="min-w-0 space-y-6 border-0 p-0">
        <section className="rounded-lg border bg-card p-6 shadow-xs">
          <h2 className="text-lg font-semibold">{t('siteDetailPage.details.title')}</h2>
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor="site-detail-name" className="text-sm font-medium">{t('siteForm.fields.name')}</label>
              <input
                id="site-detail-name"
                value={draft.name}
                onChange={field('name')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('siteForm.fields.timezone')}</label>
              <TimezoneSelect
                label={t('siteForm.fields.timezone')}
                value={draft.timezone}
                onChange={(value) => onFieldChange('timezone', value)}
                testId="site-detail-timezone"
              />
            </div>
          </div>
        </section>

        <section className="rounded-lg border bg-card p-6 shadow-xs">
          <h2 className="text-lg font-semibold">{t('siteDetailPage.address.title')}</h2>
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="space-y-2 md:col-span-2">
              <label htmlFor="site-detail-line1" className="text-sm font-medium">{t('siteForm.fields.addressLine1')}</label>
              <input
                id="site-detail-line1"
                value={draft.line1}
                onChange={field('line1')}
                placeholder={t('siteForm.placeholders.addressLine1')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2 md:col-span-2">
              <label htmlFor="site-detail-line2" className="text-sm font-medium">{t('siteForm.fields.addressLine2')}</label>
              <input
                id="site-detail-line2"
                value={draft.line2}
                onChange={field('line2')}
                placeholder={t('siteForm.placeholders.addressLine2')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="site-detail-city" className="text-sm font-medium">{t('siteForm.fields.city')}</label>
              <input
                id="site-detail-city"
                value={draft.city}
                onChange={field('city')}
                placeholder={t('siteForm.placeholders.city')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="site-detail-state" className="text-sm font-medium">{t('siteForm.fields.state')}</label>
              <input
                id="site-detail-state"
                value={draft.state}
                onChange={field('state')}
                placeholder={t('siteForm.placeholders.state')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="site-detail-postalCode" className="text-sm font-medium">{t('siteForm.fields.postalCode')}</label>
              <input
                id="site-detail-postalCode"
                value={draft.postalCode}
                onChange={field('postalCode')}
                placeholder={t('siteForm.placeholders.postalCode')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="site-detail-country" className="text-sm font-medium">{t('siteForm.fields.country')}</label>
              <input
                id="site-detail-country"
                value={draft.country}
                onChange={field('country')}
                placeholder={t('siteForm.placeholders.country')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
          </div>
        </section>

        <section className="rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-semibold">{t('siteForm.primaryContact')}</h2>
            {/* This editor still writes the site's single primary contact
                (server-side it lands through the compatibility
                projection). Everyone ELSE at this customer lives on the
                organization's Contacts tab, so point there rather than
                growing a second contact list here. */}
            {isPartnerScope && site.orgId && (
              <a
                data-testid="site-detail-all-contacts-link"
                href={`/settings/organizations/${site.orgId}#contacts`}
                className="text-sm text-primary underline hover:opacity-80"
              >
                {t('siteDetailPage.allContactsLink')}
              </a>
            )}
          </div>
          <div className="mt-4 grid gap-4 md:grid-cols-3">
            <div className="space-y-2">
              <label htmlFor="site-detail-contactName" className="text-sm font-medium">{t('common:labels.name')}</label>
              <input
                id="site-detail-contactName"
                value={draft.contactName}
                onChange={field('contactName')}
                placeholder={t('siteForm.placeholders.contactName')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="site-detail-contactEmail" className="text-sm font-medium">{t('siteForm.fields.email')}</label>
              <input
                id="site-detail-contactEmail"
                type="email"
                value={draft.contactEmail}
                onChange={field('contactEmail')}
                placeholder={t('siteForm.placeholders.contactEmail')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="site-detail-contactPhone" className="text-sm font-medium">{t('siteForm.fields.phone')}</label>
              <input
                id="site-detail-contactPhone"
                value={draft.contactPhone}
                onChange={field('contactPhone')}
                placeholder={t('siteForm.placeholders.contactPhone')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
          </div>
        </section>
      </fieldset>

      {canWrite && (
        <div className="flex justify-end">
          <button
            type="button"
            data-testid="site-details-save"
            onClick={handleSaveDetails}
            disabled={saving}
            className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
          >
            {saving ? t('common:states.saving') : t('siteDetailPage.actions.saveChanges')}
          </button>
        </div>
      )}
    </div>
  );
}
