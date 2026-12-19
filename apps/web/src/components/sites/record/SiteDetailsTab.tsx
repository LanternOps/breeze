import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { fetchWithAuth } from '@/stores/auth';
import { runAction, ActionError } from '@/lib/runAction';
import { showToast } from '@/components/shared/Toast';
import { formatTime as formatUserTime } from '@/lib/dateTimeFormat';
import TimezoneSelect from '@/components/shared/TimezoneSelect';
import ContactResponsibilitiesCard from '@/components/shared/ContactResponsibilitiesCard';
import type { SiteRecordSite } from './SiteDevicesTab';

// The API stores `address` and `contact` as nested JSONB objects (see the
// `sites` table + `siteContactSchema` in apps/api/src/routes/orgs.ts). The
// form fields below are flat, so populateForm/handleSaveDetails map between
// the two shapes. Sending flat keys would have them silently stripped by the
// route's Zod validation — the bug that made saves appear to reset.

const formatTime = (date: Date) =>
  formatUserTime(date, { locale: 'en-US', hour: 'numeric', minute: '2-digit' });

export interface SiteDetailsTabProps {
  site: SiteRecordSite;
  /** `sites:write`: without it the form is read-only and Save is absent. */
  canWrite: boolean;
  /** "All contacts" leads to the organization record, which organization users cannot open. */
  isPartnerScope: boolean;
  onSaved: (site: SiteRecordSite) => void;
}

/** The one editor of a site's fields (spec §4.1: Sites list and org Sites tab route Edit here). */
export default function SiteDetailsTab({ site, canWrite, isPartnerScope, onSaved }: SiteDetailsTabProps) {
  const { t } = useTranslation('settings');
  const [error, setError] = useState<string>();

  const [formName, setFormName] = useState('');
  const [formTimezone, setFormTimezone] = useState('UTC');
  const [formAddressLine1, setFormAddressLine1] = useState('');
  const [formAddressLine2, setFormAddressLine2] = useState('');
  const [formCity, setFormCity] = useState('');
  const [formState, setFormState] = useState('');
  const [formPostalCode, setFormPostalCode] = useState('');
  const [formCountry, setFormCountry] = useState('');
  const [formContactName, setFormContactName] = useState('');
  const [formContactEmail, setFormContactEmail] = useState('');
  const [formContactPhone, setFormContactPhone] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveState, setSaveState] = useState<{ hasUnsavedChanges: boolean; lastSavedAt: string | null }>({
    hasUnsavedChanges: false,
    lastSavedAt: null,
  });

  const populateForm = useCallback((s: SiteRecordSite) => {
    setFormName(s.name ?? '');
    // `||` not `??`: an empty-string timezone must land on UTC too, or the
    // picker renders a blank control with no value to save.
    setFormTimezone(s.timezone || 'UTC');
    setFormAddressLine1(s.address?.line1 ?? '');
    setFormAddressLine2(s.address?.line2 ?? '');
    setFormCity(s.address?.city ?? '');
    setFormState(s.address?.state ?? '');
    setFormPostalCode(s.address?.postalCode ?? '');
    setFormCountry(s.address?.country ?? '');
    setFormContactName(s.contact?.name ?? '');
    setFormContactEmail(s.contact?.email ?? '');
    setFormContactPhone(s.contact?.phone ?? '');
  }, []);

  useEffect(() => {
    populateForm(site);
  }, [site, populateForm]);

  // Value-based counterpart of handleFieldChange, for controls that report a
  // value rather than a DOM change event (TimezoneSelect).
  const handleValueChange = (setter: (v: string) => void) => (value: string) => {
    setter(value);
    setSaveState((prev) => ({ ...prev, hasUnsavedChanges: true }));
  };

  const handleFieldChange = (setter: (v: string) => void) => (
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>
  ) => {
    handleValueChange(setter)(e.target.value);
  };

  const handleSaveDetails = async () => {
    setSaving(true);
    setError(undefined);
    try {
      const updated = await runAction<SiteRecordSite>({
        request: () => fetchWithAuth(`/orgs/sites/${site.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            name: formName,
            timezone: formTimezone,
            address: {
              line1: formAddressLine1,
              line2: formAddressLine2 || undefined,
              city: formCity,
              state: formState,
              postalCode: formPostalCode,
              country: formCountry,
            },
            contact: {
              name: formContactName,
              email: formContactEmail,
              phone: formContactPhone,
            },
          }),
        }),
        errorFallback: t('siteDetailPage.errors.saveSite'),
        successMessage: t('common:states.saved'),
      });
      // The PATCH answer replaces the site (the record's header and facts follow);
      // merged over the loaded site so a field the PATCH does not return (device count) survives.
      onSaved({ ...site, ...updated });
      setSaveState({ hasUnsavedChanges: false, lastSavedAt: formatTime(new Date()) });
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('siteDetailPage.errors.generic') });
      setError(err instanceof Error ? err.message : t('siteDetailPage.errors.generic'));
    } finally {
      setSaving(false);
    }
  };

  const statusLabel = saveState.hasUnsavedChanges
    ? t('siteDetailPage.saveStatus.unsaved')
    : t('siteDetailPage.saveStatus.savedAt', { time: saveState.lastSavedAt });

  return (
    <div className="space-y-6">
      {(saveState.hasUnsavedChanges || saveState.lastSavedAt) && (
        <div className="flex w-fit items-center gap-2 rounded-full border bg-card px-4 py-2 text-sm">
          {saveState.hasUnsavedChanges ? (
            <AlertTriangle className="h-4 w-4 text-amber-500" />
          ) : (
            <CheckCircle2 className="h-4 w-4 text-emerald-500" />
          )}
          <span className="text-xs font-medium">{statusLabel}</span>
        </div>
      )}
      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}
      <ContactResponsibilitiesCard orgId={site.orgId} siteId={site.id} />
      <fieldset disabled={!canWrite} className="space-y-6 border-0 p-0">
        <section className="rounded-lg border bg-card p-6 shadow-xs">
          <h2 className="text-lg font-semibold">{t('siteDetailPage.details.title')}</h2>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor="site-detail-name" className="text-sm font-medium">{t('siteForm.fields.name')}</label>
              <input
                id="site-detail-name"
                value={formName}
                onChange={handleFieldChange(setFormName)}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('siteForm.fields.timezone')}</label>
              <TimezoneSelect
                label={t('siteForm.fields.timezone')}
                value={formTimezone}
                onChange={handleValueChange(setFormTimezone)}
                testId="site-detail-timezone"
              />
            </div>
          </div>
        </section>

        <section className="rounded-lg border bg-card p-6 shadow-xs">
          <h2 className="text-lg font-semibold">{t('siteDetailPage.address.title')}</h2>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <div className="space-y-2 md:col-span-2">
              <label className="text-sm font-medium">{t('siteForm.fields.addressLine1')}</label>
              <input
                value={formAddressLine1}
                onChange={handleFieldChange(setFormAddressLine1)}
                placeholder={t('siteForm.placeholders.addressLine1')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2 md:col-span-2">
              <label className="text-sm font-medium">{t('siteForm.fields.addressLine2')}</label>
              <input
                value={formAddressLine2}
                onChange={handleFieldChange(setFormAddressLine2)}
                placeholder={t('siteForm.placeholders.addressLine2')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('siteForm.fields.city')}</label>
              <input
                value={formCity}
                onChange={handleFieldChange(setFormCity)}
                placeholder={t('siteForm.placeholders.city')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('siteForm.fields.state')}</label>
              <input
                value={formState}
                onChange={handleFieldChange(setFormState)}
                placeholder={t('siteForm.placeholders.state')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('siteForm.fields.postalCode')}</label>
              <input
                value={formPostalCode}
                onChange={handleFieldChange(setFormPostalCode)}
                placeholder={t('siteForm.placeholders.postalCode')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('siteForm.fields.country')}</label>
              <input
                value={formCountry}
                onChange={handleFieldChange(setFormCountry)}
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
              <label className="text-sm font-medium">{t('common:labels.name')}</label>
              <input
                value={formContactName}
                onChange={handleFieldChange(setFormContactName)}
                placeholder={t('siteForm.placeholders.contactName')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('siteForm.fields.email')}</label>
              <input
                type="email"
                value={formContactEmail}
                onChange={handleFieldChange(setFormContactEmail)}
                placeholder={t('siteForm.placeholders.contactEmail')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('siteForm.fields.phone')}</label>
              <input
                value={formContactPhone}
                onChange={handleFieldChange(setFormContactPhone)}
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
