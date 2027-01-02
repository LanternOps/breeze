import { type ChangeEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Image, Palette, Save } from 'lucide-react';
import { sanitizeImageSrc } from '../../lib/safeImageSrc';
import { MAX_LOGO_BYTES, LOGO_ACCEPT, resizeToDataUrl } from '@/lib/logoDataUrl';
import { useLowResLogo } from '@/lib/useLowResLogo';
import { sanitizeHexColor } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { runAction, ActionError } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import { PORTAL_PRIMARY_COLOR_PATTERN, isPortalLogoUrl } from '@breeze/shared';
import { ErrorState } from '../shared/states/ErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import InheritedField from '../shared/InheritedField';
import { useReportDirty } from './useReportDirty';
import PermissionFieldset from './PermissionFieldset';

// Everything on this tab lives in portal_branding and is saved through
// PATCH /orgs/organizations/:id/portal-settings (orgPortalSettings.ts): customCss
// since #5952, primaryColor since #9962, the logo and secondaryColor since #9673.
// That row is what the portal and every customer document read
// (resolveDocumentBrand), with the partner's Branding as the fallback.
//
// organizations.settings.branding is retired: nothing reads it. The tab's theme
// and portal subdomain fields, which only ever saved there, are gone (custom
// domains are #3282).
type OrgBrandingEditorProps = {
  organizationName: string;
  /** Required to load/save through portal-settings. Absent only in isolated
   *  tests that don't exercise that round-trip. */
  orgId?: string;
  /** A logo in the retired organizations.settings.branding. Offered for the org
   *  to apply, because it is a real upload (the colours there are the editor's
   *  old hard-coded defaults, so they are not carried over). */
  legacyLogoUrl?: string;
  onDirty?: (dirty?: boolean) => void;
  /** Fired as a save starts: an edit made after it is not part of that save. */
  onSaving?: () => void;
  /** Called, with no data, after portal-settings saved. Return false if the
   *  page could not finish the save, so no success is reported. */
  onSave?: () => boolean | void | Promise<boolean | void>;
  locked?: string[];
  /** False for a person who may only look: the fields are locked, Retry is not. */
  allowed?: boolean;
  /** When set, Save is refused with this message before anything is written
   *  (an archived org). */
  saveBlockedMessage?: string;
};

// The accent quote/invoice renderers use when neither the org nor the partner
// has a colour (quotePdf/invoicePdf `hexToColor(..., '#2563eb')`).
const DEFAULT_PRIMARY_COLOR = '#2563eb';
// Only what a colour picker shows when neither level has a secondary colour: a
// picker cannot be empty. Nothing is saved unless the admin picks a value.
const DEFAULT_SECONDARY_COLOR = '#14b8a6';

const CUSTOM_CSS_PLACEHOLDER = '/* Add custom portal styling here */\n.portal-header {\n  letter-spacing: 0.04em;\n}';

export default function OrgBrandingEditor({ organizationName, orgId, legacyLogoUrl, onDirty, onSaving, onSave, locked, saveBlockedMessage, allowed = true }: OrgBrandingEditorProps) {
  const { t } = useTranslation('settings');
  const isLocked = (field: string) => locked?.includes(`branding.${field}`) ?? false;
  const [customCss, setCustomCss] = useState('');
  const [savingCustomCss, setSavingCustomCss] = useState(false);
  // The three text values as last loaded or saved. Only one that differs is
  // written: a legacy value the strict schema would reject cannot block an
  // unrelated Save.
  const [stored, setStored] = useState({ customCss: '', primaryColor: '', secondaryColor: '' });
  // #9962: the org's own document accent (portal_branding.primary_color);
  // '' = inherit the partner's Branding colour (partnerPrimaryColor).
  const [primaryColor, setPrimaryColor] = useState('');
  const [partnerPrimaryColor, setPartnerPrimaryColor] = useState<string | null>(null);
  // #9673: the same chain for portal_branding.secondary_color.
  const [secondaryColor, setSecondaryColor] = useState('');
  const [partnerSecondaryColor, setPartnerSecondaryColor] = useState<string | null>(null);
  // #9673: portal_branding.logo_url as last loaded or saved. logoEdit is the
  // admin's unsaved change: null = untouched, '' = removed (inherit the partner).
  const [storedLogoUrl, setStoredLogoUrl] = useState('');
  const [partnerLogoUrl, setPartnerLogoUrl] = useState<string | null>(null);
  const [logoEdit, setLogoEdit] = useState<string | null>(null);
  const [logoName, setLogoName] = useState('');
  // A saved logo choice settles the legacy logo: it is not offered again.
  const [legacyLogoSettled, setLegacyLogoSettled] = useState(false);
  // The values are written but the page's own step (onSave) is not: Save stays
  // available, to run that step again.
  const [pageStepPending, setPageStepPending] = useState(false);
  // The form, and with it Save, exists only over values that were read: before
  // that its empty fields would be written over the stored ones. Without an
  // orgId (isolated tests) there is nothing to load.
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>(orgId ? 'loading' : 'ready');
  const loadSeq = useRef(0);
  const logoInput = useRef<HTMLInputElement>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const trimmedPrimaryColor = primaryColor.trim();
  const primaryColorInvalid = trimmedPrimaryColor !== '' && !PORTAL_PRIMARY_COLOR_PATTERN.test(trimmedPrimaryColor);
  const trimmedSecondaryColor = secondaryColor.trim();
  const customCssTouched = customCss !== stored.customCss;
  const primaryColorTouched = trimmedPrimaryColor !== stored.primaryColor.trim();
  const secondaryColorTouched = trimmedSecondaryColor !== stored.secondaryColor.trim();
  const secondaryColorInvalid = trimmedSecondaryColor !== '' && !PORTAL_PRIMARY_COLOR_PATTERN.test(trimmedSecondaryColor);
  // What the org's documents print: its own colour, else the partner's, else
  // the app default the renderers fall back to.
  const resolvedPrimaryColor = sanitizeHexColor(
    trimmedPrimaryColor,
    sanitizeHexColor(partnerPrimaryColor ?? '', DEFAULT_PRIMARY_COLOR),
  );
  const resolvedSecondaryColor = sanitizeHexColor(
    trimmedSecondaryColor,
    sanitizeHexColor(partnerSecondaryColor ?? '', DEFAULT_SECONDARY_COLOR),
  );
  // Offered only once portal-settings has confirmed the org has no logo of its
  // own, and only if the write schema would accept it (old rows can hold a
  // session-local blob: URL, #8017). Save applies it, Remove discards it.
  const legacyLogoOffered = loadState === 'ready'
    && !storedLogoUrl
    && logoEdit === null
    && !legacyLogoSettled
    && Boolean(legacyLogoUrl && isPortalLogoUrl(legacyLogoUrl));
  // An offered legacy logo counts as a change: Save is what applies it.
  const hasChanges = customCssTouched || primaryColorTouched || secondaryColorTouched || logoEdit !== null || legacyLogoOffered || pageStepPending;
  // The offered logo is not the admin's edit; settling it either way is.
  const logoChanged = logoEdit !== null
    && (logoEdit !== storedLogoUrl || (!legacyLogoSettled && Boolean(legacyLogoUrl && isPortalLogoUrl(legacyLogoUrl))));
  useReportDirty(
    loadState === 'ready' && (customCssTouched || primaryColorTouched || secondaryColorTouched || logoChanged || pageStepPending),
    onDirty,
  );
  const orgLogoUrl = logoEdit ?? (legacyLogoOffered ? legacyLogoUrl! : storedLogoUrl);
  const safeLogoPreview = sanitizeImageSrc(orgLogoUrl || partnerLogoUrl);
  // Only the org's own override is this tab's to fix; the inherited partner logo is warned about on the partner tab.
  const lowRes = useLowResLogo(orgLogoUrl ? sanitizeImageSrc(orgLogoUrl) : null);
  const logoInheritanceKey = orgLogoUrl
    ? 'common:inheritedField.overriding'
    : partnerLogoUrl
      ? 'common:inheritedField.inheritsFrom'
      : 'common:inheritedField.noneConfigured';

  // Load the portal_branding values this tab edits (see the note at the top).
  // A null value leaves its field empty (the sample CSS is only a placeholder,
  // never a saved value). Any other answer than the values is a failed read.
  const load = useCallback(async () => {
    if (!orgId) return;
    const seq = ++loadSeq.current;
    setLoadState('loading');
    try {
      const res = await fetchWithAuth(`/orgs/organizations/${orgId}/portal-settings`);
      if (seq !== loadSeq.current) return;
      if (res.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      if (!res.ok) throw new Error(`portal-settings load failed: ${res.status}`);
      const data = (await res.json())?.data;
      if (seq !== loadSeq.current) return;
      if (!data) throw new Error('portal-settings response held no values');
      const asString = (value: unknown) => (typeof value === 'string' ? value : null);
      const values = {
        customCss: asString(data.customCss) ?? '',
        primaryColor: asString(data.primaryColor) ?? '',
        secondaryColor: asString(data.secondaryColor) ?? '',
      };
      setStored(values);
      setCustomCss(values.customCss);
      setPrimaryColor(values.primaryColor);
      setPartnerPrimaryColor(asString(data.partnerPrimaryColor));
      setSecondaryColor(values.secondaryColor);
      setPartnerSecondaryColor(asString(data.partnerSecondaryColor));
      setStoredLogoUrl(asString(data.logoUrl) ?? '');
      setPartnerLogoUrl(asString(data.partnerLogoUrl));
      setLogoEdit(null);
      setLogoName('');
      setLegacyLogoSettled(false);
      setPageStepPending(false);
      setLoadState('ready');
    } catch (err) {
      if (seq !== loadSeq.current) return;
      console.warn('[OrgBrandingEditor] failed to load portal settings', err);
      setLoadState('error');
    }
  }, [orgId]);

  useEffect(() => {
    void load();
    return () => { loadSeq.current++; };
  }, [load]);

  // The logo is persisted inline (portal_branding.logo_url, 400 KB cap) — there
  // is no upload endpoint. Encode the file to a data URI; a blob: URL only
  // resolves in this tab and breaks on reload (#8017).
  const handleLogoChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.target;
    const file = input.files?.[0];
    if (!file) {
      return;
    }

    try {
      const dataUrl = await resizeToDataUrl(file);
      if (dataUrl.length > MAX_LOGO_BYTES) {
        showToast({ message: t('partnerBranding.imageTooLarge'), type: 'error' });
        input.value = '';
        return;
      }
      setLogoEdit(dataUrl);
      setLogoName(file.name);
      // Without this, picking the same file again after Remove fires no change.
      input.value = '';
    } catch (err) {
      console.error('[OrgBrandingEditor] Logo file processing failed:', err);
      showToast({ message: t('partnerBranding.readError'), type: 'error' });
      input.value = '';
    }
  };

  const handleLogoRemove = () => {
    setLogoEdit('');
    setLogoName('');
    // The button that was pressed goes away with the logo.
    logoInput.current?.focus();
  };

  const handleSave = async () => {
    if (savingCustomCss || !hasChanges) return;
    setStatusMessage(null);

    if (saveBlockedMessage) {
      showToast({ message: saveBlockedMessage, type: 'error' });
      return;
    }

    // An untouched value is not sent (see primaryColorTouched), so only an
    // edited one can block the save.
    if (primaryColorTouched && primaryColorInvalid) {
      showToast({ message: t('orgBrandingEditor.colors.primaryInvalid'), type: 'error' });
      return;
    }

    if (secondaryColorTouched && secondaryColorInvalid) {
      showToast({ message: t('orgBrandingEditor.colors.primaryInvalid'), type: 'error' });
      return;
    }

    setSavingCustomCss(true);
    onSaving?.();
    try {
      // portal-settings first, then the page's own step (onSave). Neither
      // should announce success for a partial save.
      if (orgId) {
        // An offered legacy logo counts as an edit: Save is what applies it.
        const logoToSend = logoEdit ?? (legacyLogoOffered ? legacyLogoUrl! : null);
        const changes = {
          ...(customCssTouched ? { customCss: customCss.trim() ? customCss : null } : {}),
          ...(primaryColorTouched ? { primaryColor: trimmedPrimaryColor || null } : {}),
          ...(secondaryColorTouched ? { secondaryColor: trimmedSecondaryColor || null } : {}),
          ...(logoToSend !== null ? { logoUrl: logoToSend || null } : {})
        };
        // The route refuses an empty change set.
        if (Object.keys(changes).length > 0) {
          await runAction({
            request: () => fetchWithAuth(`/orgs/organizations/${orgId}/portal-settings`, {
              method: 'PATCH',
              body: JSON.stringify(changes)
            }),
            errorFallback: t('orgBrandingEditor.saveError'),
            onUnauthorized: () => void navigateTo('/login', { replace: true })
          });
        }
        // Saved: the next Save must not re-send it. A value edited while the
        // save ran stays an edit.
        setStored({ customCss, primaryColor, secondaryColor });
        if (logoToSend !== null) {
          setStoredLogoUrl(logoToSend);
          setLegacyLogoSettled(true);
          setLogoEdit(edit => (edit === logoEdit ? null : edit));
        }
      }
      setPageStepPending(true);
      if (await onSave?.() === false) return;
      setPageStepPending(false);
      showToast({ message: t('orgBrandingEditor.saved'), type: 'success' });
      setStatusMessage(t('orgBrandingEditor.saved'));
    } catch (err) {
      if (!(err instanceof ActionError)) {
        showToast({ message: t('orgBrandingEditor.saveError'), type: 'error' });
      }
    } finally {
      setSavingCustomCss(false);
    }
  };

  if (loadState !== 'ready') {
    return (
      <StateRegion key="region" label={t('orgBrandingEditor.title')}>
        {loadState === 'loading' ? (
          <p className="py-6 text-sm text-muted-foreground" data-state-loading="">{t('common:states.loading')}</p>
        ) : (
          <ErrorState title={t('orgBrandingEditor.loadError')} onRetry={() => void load()} testId="branding-load-error" />
        )}
      </StateRegion>
    );
  }

  return (
    <StateRegion key="region" label={t('orgBrandingEditor.title')}>
    <PermissionFieldset allowed={allowed} className="space-y-6">
    <section className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">{t('orgBrandingEditor.title')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('orgBrandingEditor.description', { organization: organizationName })}
          </p>
        </div>
        <button
          type="button"
          data-testid="branding-save"
          onClick={() => void handleSave()}
          // `disabled` would drop the focus while it saves and once nothing is left to save.
          aria-disabled={savingCustomCss || !hasChanges || undefined}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          <Save className="h-4 w-4" />
          {t('orgBrandingEditor.save')}
        </button>
      </div>

      {statusMessage ? (
        <div data-testid="branding-save-status" className="rounded-md border bg-muted/50 px-4 py-2 text-sm text-muted-foreground">
          {statusMessage}
        </div>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[1.1fr_1fr]">
        <div className="space-y-6">
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-sm font-medium">
              <Image className="h-4 w-4" />
              {t('orgBrandingEditor.logo.title')}
            </div>
            {/* #9673 (settings rules 3 + 4): the ORG level of the logo chain
                (resolveDocumentBrand). Shows the inherited partner logo and its
                source while the org has none. Not partner-locked: the `locked`
                list describes the retired organizations.settings.branding keys. */}
            <div className="space-y-3 rounded-lg border bg-muted/40 p-4">
              <div className="flex flex-wrap items-center gap-4">
                <div className="flex h-16 w-16 items-center justify-center rounded-full border bg-background text-xs text-muted-foreground">
                  {safeLogoPreview ? (
                    <img
                      data-testid="branding-logo-preview"
                      src={safeLogoPreview}
                      alt={t('orgBrandingEditor.logo.previewAlt')}
                      className="h-16 w-16 rounded-full object-cover"
                    />
                  ) : (
                    organizationName.slice(0, 2).toUpperCase()
                  )}
                </div>
                <div className="space-y-1">
                  <p id="org-branding-logo-upload-title" className="text-sm font-medium">{t('orgBrandingEditor.logo.uploadNew')}</p>
                  <p id="org-branding-logo-upload-help" className="text-xs text-muted-foreground">
                    {t('partnerBranding.imageHelp')}
                  </p>
                  {lowRes ? (
                    <p data-testid="logo-low-res-warning" className="text-xs text-amber-700 dark:text-amber-400">
                      {t('partnerBranding.logoLowRes', { width: lowRes.width, height: lowRes.height })}
                    </p>
                  ) : null}
                  {logoName ? (
                    <p id="org-branding-logo-upload-name" className="text-xs text-muted-foreground">{t('orgBrandingEditor.logo.selected', { name: logoName })}</p>
                  ) : null}
                  <p id="org-branding-logo-upload-source" className="text-xs text-muted-foreground">
                    {t(/* i18n-dynamic */ logoInheritanceKey, { source: t('orgBrandingEditor.logo.inheritedSource') })}
                  </p>
                </div>
                <div className="ml-auto flex items-center gap-2">
                  {orgLogoUrl ? (
                    <button
                      type="button"
                      data-testid="branding-logo-remove"
                      onClick={handleLogoRemove}
                      className="inline-flex items-center rounded-md border bg-background px-3 py-2 text-sm font-medium transition hover:bg-muted"
                    >
                      {t('orgBrandingEditor.logo.remove')}
                    </button>
                  ) : null}
                  <label className="inline-flex cursor-pointer items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm font-medium transition hover:bg-muted focus-within:ring-2 focus-within:ring-ring">
                    <input
                      ref={logoInput}
                      type="file"
                      accept={LOGO_ACCEPT}
                      className="sr-only"
                      aria-describedby={`org-branding-logo-upload-title org-branding-logo-upload-help${logoName ? ' org-branding-logo-upload-name' : ''} org-branding-logo-upload-source`}
                      data-testid="branding-logo-upload"
                      onChange={handleLogoChange}
                    />
                    {t('common:actions.upload')}
                  </label>
                </div>
              </div>
              {legacyLogoOffered && (
                <p data-testid="branding-logo-legacy-notice" className="text-xs text-amber-600 dark:text-amber-400">
                  {t('orgBrandingEditor.logo.legacyNotice')}
                </p>
              )}
              <p className="text-xs text-muted-foreground">{t('orgBrandingEditor.logo.help')}</p>
            </div>
          </div>

          <div className="grid grid-cols-[repeat(auto-fit,minmax(13rem,1fr))] gap-4">
            {/* #9962 (settings rules 3 + 4): the ORG level of the one document
                accent chain (resolveDocumentBrand) — it overrides the partner's
                Branding colour on this org's quotes and invoices, and while
                blank shows the inherited partner value and its source. Not
                partner-locked: the `locked` list describes the retired
                organizations.settings.branding.primaryColor key, which no
                document ever read. */}
            <div className="space-y-2 rounded-lg border bg-muted/40 p-4">
              <div className="flex items-center gap-2 text-sm font-medium">
                <Palette className="h-4 w-4" />
                {t('orgBrandingEditor.colors.primary')}
              </div>
              <div className="flex items-start gap-3">
                <input
                  type="color"
                  value={resolvedPrimaryColor}
                  aria-label={t('orgBrandingEditor.colors.primary')}
                  data-testid="branding-primary-color-picker"
                  onChange={event => {
                    setPrimaryColor(event.target.value);
                  }}
                  className="mt-1 h-10 w-12 shrink-0 cursor-pointer rounded-md border bg-background disabled:opacity-60"
                />
                <div className="min-w-0 flex-1">
                  <InheritedField
                    id="org-branding-primary-color"
                    label={t('orgBrandingEditor.colors.primary')}
                    hideLabel
                    value={primaryColor}
                    onChange={(value) => {
                      setPrimaryColor(value);
                    }}
                    inheritedValue={partnerPrimaryColor}
                    inheritedSource={t('orgBrandingEditor.colors.primaryInheritedSource')}
                    ariaInvalid={primaryColorInvalid}
                    ariaDescribedBy="org-branding-primary-color-help"
                    data-testid="branding-primary-color"
                  />
                </div>
              </div>
              {primaryColorInvalid && (
                <p className="text-xs text-destructive">{t('orgBrandingEditor.colors.primaryInvalid')}</p>
              )}
              <p id="org-branding-primary-color-help" className="text-xs text-muted-foreground">
                {t('orgBrandingEditor.colors.primaryHelp')}
              </p>
            </div>

            {/* #9673: the ORG level of the secondary colour, same rules as above. */}
            <div className="space-y-2 rounded-lg border bg-muted/40 p-4">
              <div className="flex items-center gap-2 text-sm font-medium">
                <Palette className="h-4 w-4" />
                {t('orgBrandingEditor.colors.secondary')}
              </div>
              <div className="flex items-start gap-3">
                <input
                  type="color"
                  value={resolvedSecondaryColor}
                  aria-label={t('orgBrandingEditor.colors.secondary')}
                  data-testid="branding-secondary-color-picker"
                  onChange={event => {
                    setSecondaryColor(event.target.value);
                  }}
                  className="mt-1 h-10 w-12 shrink-0 cursor-pointer rounded-md border bg-background disabled:opacity-60"
                />
                <div className="min-w-0 flex-1">
                  <InheritedField
                    id="org-branding-secondary-color"
                    label={t('orgBrandingEditor.colors.secondary')}
                    hideLabel
                    value={secondaryColor}
                    onChange={(value) => {
                      setSecondaryColor(value);
                    }}
                    inheritedValue={partnerSecondaryColor}
                    inheritedSource={t('orgBrandingEditor.colors.secondaryInheritedSource')}
                    ariaInvalid={secondaryColorInvalid}
                    ariaDescribedBy="org-branding-secondary-color-help"
                    data-testid="branding-secondary-color"
                  />
                </div>
              </div>
              {secondaryColorInvalid && (
                <p className="text-xs text-destructive">{t('orgBrandingEditor.colors.primaryInvalid')}</p>
              )}
              <p id="org-branding-secondary-color-help" className="text-xs text-muted-foreground">
                {t('orgBrandingEditor.colors.secondaryHelp')}
              </p>
            </div>
          </div>
        </div>

        <div className="space-y-6">
          <div className="space-y-2 rounded-lg border bg-muted/40 p-4">
            <div className="text-sm font-medium">{t('orgBrandingEditor.customCss.title')}</div>
            <textarea
              data-testid="branding-custom-css"
              value={customCss}
              placeholder={CUSTOM_CSS_PLACEHOLDER}
              disabled={isLocked('customCss')}
              onChange={event => {
                setCustomCss(event.target.value);
              }}
              rows={7}
              className={`w-full rounded-md border bg-background px-3 py-2 text-xs ${isLocked('customCss') ? 'opacity-60' : ''}`}
            />
            <p className="text-xs text-muted-foreground">
              {t('orgBrandingEditor.customCss.description')}
            </p>
            {isLocked('customCss') && (
              <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgBrandingEditor.managedByPartner')}</span>
            )}
          </div>
        </div>
      </div>
    </section>
    </PermissionFieldset>
    </StateRegion>
  );
}
