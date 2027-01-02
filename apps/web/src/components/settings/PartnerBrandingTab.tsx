import { useState, useEffect } from 'react';
import { PORTAL_PRIMARY_COLOR_PATTERN, isPortalLogoUrl, type InheritableBrandingSettings } from '@breeze/shared';
import { sanitizeImageSrc } from '../../lib/safeImageSrc';
import {
  MAX_LOGO_BYTES,
  LOGO_ACCEPT,
  resizeToDataUrl,
  TRAY_ICON_ACCEPT,
  readTrayIconFile,
  type TrayIconErrorCode,
} from '../../lib/logoDataUrl';
import { useTranslation } from 'react-i18next';
import { useLowResLogo } from '../../lib/useLowResLogo';
import '@/lib/i18n';
import { useFormLocked } from './partnerSettings/formLock';

type Props = {
  data: InheritableBrandingSettings;
  onChange: (data: InheritableBrandingSettings) => void;
};

export default function PartnerBrandingTab({ data, onChange }: Props) {
  const { t } = useTranslation('settings');
  const locked = useFormLocked();
  const set = (patch: Partial<InheritableBrandingSettings>) =>
    onChange({ ...data, ...patch });

  const [logoError, setLogoError] = useState<string | null>(null);
  // A refused tray icon: one of the API's codes, or 'read' when the file
  // could not be read at all.
  const [trayIconError, setTrayIconError] = useState<TrayIconErrorCode | 'read' | null>(null);

  // Separate draft state for the URL input so users can type intermediate values without
  // each keystroke being rejected by sanitizeImageSrc (which rejects partial URLs like "htt").
  const [urlDraft, setUrlDraft] = useState<string>(() =>
    data.logoUrl?.startsWith('data:') ? '' : (data.logoUrl ?? '')
  );

  // When the logo is cleared externally (Remove button) or replaced by a file upload,
  // reset the URL draft so the input reflects the new state.
  useEffect(() => {
    if (!data.logoUrl || data.logoUrl.startsWith('data:')) {
      setUrlDraft('');
    }
  }, [data.logoUrl]);

  const handleLogoFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    setLogoError(null);
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await resizeToDataUrl(file);
      if (dataUrl.length > MAX_LOGO_BYTES) {
        setLogoError(t('partnerBranding.imageTooLarge'));
        e.target.value = '';
        return;
      }
      set({ logoUrl: dataUrl });
      // The same file can be chosen again later (after Remove, for example).
      e.target.value = '';
    } catch (err) {
      console.error('[PartnerBrandingTab] Logo file processing failed:', err);
      setLogoError(t('partnerBranding.readError'));
      e.target.value = '';
    }
  };

  const handleTrayIconFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    setTrayIconError(null);
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const result = await readTrayIconFile(file);
      if (!result.ok) {
        setTrayIconError(result.code);
        input.value = '';
        return;
      }
      set({ trayIconUrl: result.dataUrl });
      // The same file can be chosen again later (after Remove, for example).
      input.value = '';
    } catch (err) {
      console.error('[PartnerBrandingTab] Tray icon file read failed:', err);
      setTrayIconError('read');
      input.value = '';
    }
  };

  const handleUrlBlur = () => {
    const val = urlDraft.trim();
    if (!val) {
      setLogoError(null);
      set({ logoUrl: undefined });
      return;
    }
    // #13443: a refused URL still reaches form state, so the page's validity
    // check (isPortalLogoUrl) blocks Save while it sits in the field.
    if (val.startsWith('blob:')) setLogoError(t('partnerBranding.blobError'));
    else if (!sanitizeImageSrc(val) || !isPortalLogoUrl(val)) setLogoError(t('partnerBranding.urlError'));
    else setLogoError(null);
    set({ logoUrl: val });
  };

  // #11823: the same rules the API enforces; an invalid colour blocks Save (usePartnersMeUnit).
  const primaryColorInvalid = !!data.primaryColor && !PORTAL_PRIMARY_COLOR_PATTERN.test(data.primaryColor);
  const secondaryColorInvalid = !!data.secondaryColor && !PORTAL_PRIMARY_COLOR_PATTERN.test(data.secondaryColor);
  const safeLogo = sanitizeImageSrc(data.logoUrl);
  const lowRes = useLowResLogo(safeLogo);
  // A data URI was saved but fails sanitization (e.g., corrupted or truncated in DB).
  const hasInvalidDataUri = !!data.logoUrl?.startsWith('data:') && !safeLogo;
  // Show the URL fallback input when there's no uploaded data URI, or when the saved one is invalid.
  const showUrlField = !data.logoUrl?.startsWith('data:') || hasInvalidDataUri;
  const safeTrayIcon = data.trayIconUrl?.startsWith('data:image/png;base64,') ? sanitizeImageSrc(data.trayIconUrl) : null;

  return (
    <div className="space-y-6">
      <div className="grid gap-6 sm:grid-cols-2">
        <div className="space-y-2">
          <label id="partner-branding-primary-color-label" htmlFor="partner-branding-primary-color" className="text-sm font-medium">{t('partnerBranding.primaryColor')}</label>
          <div className="flex gap-2">
            {/* The swatch and the hex field edit the same value; both carry the one label. */}
            <input
              disabled={locked}
              type="color"
              aria-labelledby="partner-branding-primary-color-label"
              value={data.primaryColor || '#3b82f6'}
              onChange={e => set({ primaryColor: e.target.value })}
              className="h-10 w-12 cursor-pointer rounded-md border bg-background p-1"
            />
            <input
              disabled={locked}
              id="partner-branding-primary-color"
              type="text"
              value={data.primaryColor ?? ''}
              onChange={e => set({ primaryColor: e.target.value || undefined })}
              placeholder={t('partnerBranding.notSet')}
              aria-invalid={primaryColorInvalid || undefined}
              aria-describedby={primaryColorInvalid ? 'partner-branding-primary-color-error' : undefined}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            />
          </div>
          {primaryColorInvalid && (
            <p id="partner-branding-primary-color-error" data-testid="partner-branding-primary-color-error" className="text-xs text-destructive">
              {t('partnerBranding.colorError')}
            </p>
          )}
        </div>

        <div className="space-y-2">
          <label id="partner-branding-secondary-color-label" htmlFor="partner-branding-secondary-color" className="text-sm font-medium">{t('partnerBranding.secondaryColor')}</label>
          <div className="flex gap-2">
            {/* The swatch and the hex field edit the same value; both carry the one label. */}
            <input
              disabled={locked}
              type="color"
              aria-labelledby="partner-branding-secondary-color-label"
              value={data.secondaryColor || '#64748b'}
              onChange={e => set({ secondaryColor: e.target.value })}
              className="h-10 w-12 cursor-pointer rounded-md border bg-background p-1"
            />
            <input
              disabled={locked}
              id="partner-branding-secondary-color"
              type="text"
              value={data.secondaryColor ?? ''}
              onChange={e => set({ secondaryColor: e.target.value || undefined })}
              placeholder={t('partnerBranding.notSet')}
              aria-invalid={secondaryColorInvalid || undefined}
              aria-describedby={secondaryColorInvalid ? 'partner-branding-secondary-color-error' : undefined}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            />
          </div>
          {secondaryColorInvalid && (
            <p id="partner-branding-secondary-color-error" data-testid="partner-branding-secondary-color-error" className="text-xs text-destructive">
              {t('partnerBranding.colorError')}
            </p>
          )}
        </div>

        <div className="space-y-2">
          <label htmlFor="partner-branding-theme" className="text-sm font-medium">{t('partnerBranding.theme')}</label>
          <select
            disabled={locked}
            id="partner-branding-theme"
            value={data.theme ?? ''}
            onChange={e => set({ theme: (e.target.value || undefined) as InheritableBrandingSettings['theme'] })}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm"
          >
            <option value="">{t('partnerBranding.notSet')}</option>
            <option value="light">{t('partnerBranding.themes.light')}</option>
            <option value="dark">{t('partnerBranding.themes.dark')}</option>
            <option value="system">{t('partnerBranding.themes.system')}</option>
          </select>
        </div>

        <div className="space-y-2 col-span-full">
          <label htmlFor="logo-file-input" className="text-sm font-medium">{t('partnerBranding.logo')}</label>
          <div className="space-y-3">
            <div className="flex items-center gap-4">
              <div data-preview className="flex h-14 w-14 shrink-0 items-center justify-center rounded-lg border bg-background overflow-hidden">
                {safeLogo ? (
                  <img
                    src={safeLogo}
                    alt={t('partnerBranding.logoPreview')}
                    className="h-full w-full object-contain"
                  />
                ) : (
                  <span className="text-xs text-muted-foreground text-center px-1">{t('partnerBranding.noLogo')}</span>
                )}
              </div>
              <div className="flex flex-col gap-2">
                <label className="inline-flex cursor-pointer items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-sm font-medium transition hover:bg-muted focus-within:ring-2 focus-within:ring-ring">
                  <input
                    disabled={locked}
                    id="logo-file-input"
                    type="file"
                    accept={LOGO_ACCEPT}
                    className="sr-only"
                    onChange={handleLogoFile}
                  />
                  {t('partnerBranding.uploadImage')}
                </label>
                {data.logoUrl && (
                  <button
                    disabled={locked}
                    type="button"
                    onClick={() => { set({ logoUrl: undefined }); setLogoError(null); }}
                    className="text-xs text-destructive hover:underline text-left"
                  >
                    {t('common:actions.remove')}
                  </button>
                )}
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              {t('partnerBranding.imageHelp')}
            </p>
            {lowRes && (
              <p data-testid="logo-low-res-warning" className="text-xs text-amber-700 dark:text-amber-400">
                {t('partnerBranding.logoLowRes', { width: lowRes.width, height: lowRes.height })}
              </p>
            )}
            {hasInvalidDataUri && (
              <p className="text-xs text-destructive">{t('partnerBranding.invalidSavedLogo')}</p>
            )}
            {logoError && (
              <p className="text-xs text-destructive">{logoError}</p>
            )}
            {showUrlField && (
              <div className="space-y-1">
                <label htmlFor="logo-url-input" className="text-xs text-muted-foreground">{t('partnerBranding.pasteUrl')}</label>
                <input
                  disabled={locked}
                  id="logo-url-input"
                  type="url"
                  value={urlDraft}
                  onChange={e => { setUrlDraft(e.target.value); setLogoError(null); }}
                  onBlur={handleUrlBlur}
                  placeholder={t('partnerBranding.notSet')}
                  className="h-9 w-full rounded-md border bg-background px-3 text-sm"
                />
              </div>
            )}
          </div>
        </div>

        {/* The partner's Assist tray icon (#13240): partner-level only. */}
        <div className="space-y-2 col-span-full">
          <label htmlFor="tray-icon-file-input" className="text-sm font-medium">{t('partnerBranding.trayIcon')}</label>
          <div className="space-y-3">
            <div className="flex items-center gap-4">
              <div data-preview className="flex h-14 w-14 shrink-0 items-center justify-center rounded-lg border bg-background overflow-hidden">
                {safeTrayIcon ? (
                  <img
                    src={safeTrayIcon}
                    alt={t('partnerBranding.trayIconPreview')}
                    className="h-8 w-8 object-contain"
                  />
                ) : (
                  <span className="text-xs text-muted-foreground text-center px-1">{t('partnerBranding.trayIconDefault')}</span>
                )}
              </div>
              <div className="flex flex-col gap-2">
                <label className="inline-flex cursor-pointer items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-sm font-medium transition hover:bg-muted focus-within:ring-2 focus-within:ring-ring">
                  <input
                    disabled={locked}
                    id="tray-icon-file-input"
                    type="file"
                    accept={TRAY_ICON_ACCEPT}
                    className="sr-only"
                    aria-describedby="tray-icon-rule tray-icon-help"
                    onChange={handleTrayIconFile}
                  />
                  {t('partnerBranding.uploadTrayIcon')}
                </label>
                {data.trayIconUrl && (
                  <button
                    disabled={locked}
                    type="button"
                    onClick={() => { set({ trayIconUrl: null }); setTrayIconError(null); }}
                    className="text-xs text-destructive hover:underline text-left"
                  >
                    {t('partnerBranding.removeTrayIcon')}
                  </button>
                )}
              </div>
            </div>
            <p id="tray-icon-rule" data-testid="tray-icon-rule" className="text-xs text-muted-foreground">
              {t('partnerBranding.trayIconRule')}
            </p>
            <p id="tray-icon-help" data-testid="tray-icon-help" className="text-xs text-muted-foreground">
              {t('partnerBranding.trayIconHelp')}
            </p>
            {trayIconError && (
              <p data-testid="tray-icon-error" role="alert" className="text-xs text-destructive">
                {trayIconError === 'read' ? t('partnerBranding.readError') : t(/* i18n-dynamic */ `partnerBranding.trayIconErrors.${trayIconError}`)}
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="space-y-2">
        <label htmlFor="partner-branding-custom-css" className="text-sm font-medium">{t('partnerBranding.customCss')}</label>
        <textarea
          disabled={locked}
          id="partner-branding-custom-css"
          aria-describedby="partner-branding-custom-css-help"
          value={data.customCss ?? ''}
          onChange={e => set({ customCss: e.target.value || undefined })}
          rows={5}
          className="w-full rounded-md border bg-background px-3 py-2 font-mono text-sm"
          placeholder={t('partnerBranding.customCssPlaceholder')}
        />
        <p id="partner-branding-custom-css-help" className="text-xs text-muted-foreground">
          {t('partnerBranding.customCssHelp')}
        </p>
      </div>
    </div>
  );
}
