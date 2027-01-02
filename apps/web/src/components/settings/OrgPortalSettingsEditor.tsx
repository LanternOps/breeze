import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import {
  PORTAL_CHROME_ACCENT_DEFAULT,
  PORTAL_CHROME_ACCENT_KEYS,
  PORTAL_CHROME_ACCENTS,
  isPortalChromeAccent,
  type PortalChromeAccent,
} from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { runAction, ActionError } from '@/lib/runAction';
import InheritedField from '../shared/InheritedField';
import OrgPortalPreviewPanel from './OrgPortalPreviewPanel';
import { useReportDirty } from './useReportDirty';
import PermissionFieldset, { useMayChange } from './PermissionFieldset';

type PortalSettings = {
  enableTickets: boolean;
  enableAssetCheckout: boolean;
  enableSelfService: boolean;
  enablePasswordReset: boolean;
  enableDevices: boolean;
  enableDashboard: boolean;
  enableSecurity: boolean;
  enableBackups: boolean;
  enableReports: boolean;
  enableSupportUsage: boolean;
  enableService: boolean;
  enableDocuments: boolean;
  enableLifecycle: boolean;
  enableHardwareHealth: boolean;
  enableHardwareInventory: boolean;
  enablePerformanceMetrics: boolean;
  enableSoftwareInventory: boolean;
  enableNetworkVisibility: boolean;
  enableEdrVisibility: boolean;
  enableNetworkAlerts: boolean;
  enableHourBlock: boolean;
  enablePatchDetail: boolean;
  enableVulnerabilityDetail: boolean;
  enablePhysicalPlacement: boolean;
  enableTrustPageEditing: boolean;
  partnerName?: string | null;
  partnerSupportEmail?: string | null;
  partnerSupportPhone?: string | null;
  supportEmail: string | null;
  supportPhone: string | null;
  welcomeMessage: string | null;
  footerText: string | null;
  chromeAccent: PortalChromeAccent;
  /** Read-only (#7510): the partner's document footer, which quotes and
   *  invoices print when `footerText` is blank. Never sent back on save. */
  partnerInvoiceFooter?: string | null;
};

type ToggleKey = 'enableTickets' | 'enableAssetCheckout' | 'enableSelfService' | 'enablePasswordReset' | 'enableTrustPageEditing';

const TOGGLES: Array<{ key: ToggleKey; labelKey: string; descriptionKey: string }> = [
  {
    key: 'enableTickets',
    labelKey: 'orgPortalSettingsEditor.features.toggles.enableTickets.label',
    descriptionKey: 'orgPortalSettingsEditor.features.toggles.enableTickets.description',
  },
  {
    key: 'enableAssetCheckout',
    labelKey: 'orgPortalSettingsEditor.features.toggles.enableAssetCheckout.label',
    descriptionKey: 'orgPortalSettingsEditor.features.toggles.enableAssetCheckout.description',
  },
  {
    key: 'enableSelfService',
    labelKey: 'orgPortalSettingsEditor.features.toggles.enableSelfService.label',
    descriptionKey: 'orgPortalSettingsEditor.features.toggles.enableSelfService.description',
  },
  {
    key: 'enablePasswordReset',
    labelKey: 'orgPortalSettingsEditor.features.toggles.enablePasswordReset.label',
    descriptionKey: 'orgPortalSettingsEditor.features.toggles.enablePasswordReset.description',
  },
  // Trust Center W3d: a permission flag (PORTAL_PERMISSION_FLAG_KEYS), not a
  // visibility tier, so it lives with the features and "Enable all" never sets it.
  {
    key: 'enableTrustPageEditing',
    labelKey: 'orgPortalSettingsEditor.features.toggles.enableTrustPageEditing.label',
    descriptionKey: 'orgPortalSettingsEditor.features.toggles.enableTrustPageEditing.description',
  },
];

type VisibilityToggleKey =
  | 'enableDevices'
  | 'enableDashboard'
  | 'enableSecurity'
  | 'enableBackups'
  | 'enableReports'
  | 'enableSupportUsage'
  | 'enableService'
  | 'enableDocuments'
  | 'enableLifecycle'
  | 'enableHardwareHealth'
  | 'enableHardwareInventory'
  | 'enablePerformanceMetrics'
  | 'enableSoftwareInventory'
  | 'enableNetworkVisibility'
  | 'enableEdrVisibility'
  | 'enableNetworkAlerts'
  | 'enableHourBlock'
  | 'enablePatchDetail'
  | 'enableVulnerabilityDetail'
  | 'enablePhysicalPlacement';

const VISIBILITY_TOGGLES: Array<{
  key: VisibilityToggleKey;
  labelKey: string;
  descriptionKey: string;
  /** The server answers this one only while the other is on too (portalSensitiveParents.ts, portal/lifecycle.ts). */
  requires?: VisibilityToggleKey;
  /** The portal API answers it, but no page of apps/portal shows it yet: remove when one does. */
  noPage?: true;
}> = [
  {
    key: 'enableDevices',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableDevices.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableDevices.description',
  },
  {
    key: 'enableDashboard',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableDashboard.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableDashboard.description',
  },
  {
    key: 'enableSecurity',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableSecurity.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableSecurity.description',
  },
  {
    key: 'enableBackups',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableBackups.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableBackups.description',
  },
  {
    key: 'enableReports',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableReports.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableReports.description',
  },
  {
    key: 'enableSupportUsage',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableSupportUsage.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableSupportUsage.description',
  },
  {
    key: 'enableService',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableService.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableService.description',
  },
  {
    key: 'enableDocuments',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableDocuments.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableDocuments.description',
  },
  {
    key: 'enableLifecycle',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableLifecycle.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableLifecycle.description',
    requires: 'enableReports',
  },
  {
    key: 'enableHardwareHealth',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableHardwareHealth.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableHardwareHealth.description',
    noPage: true,
  },
  {
    key: 'enableHardwareInventory',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableHardwareInventory.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableHardwareInventory.description',
    noPage: true,
  },
  {
    key: 'enablePerformanceMetrics',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enablePerformanceMetrics.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enablePerformanceMetrics.description',
    noPage: true,
  },
  {
    key: 'enableSoftwareInventory',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableSoftwareInventory.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableSoftwareInventory.description',
    noPage: true,
  },
  {
    key: 'enableNetworkVisibility',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableNetworkVisibility.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableNetworkVisibility.description',
  },
  {
    key: 'enableEdrVisibility',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableEdrVisibility.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableEdrVisibility.description',
  },
  // Distinct sensitivity tier from asset inventory (enableNetworkVisibility
  // above), gated by its own flag -- listed here so an org admin can toggle
  // it individually, but deliberately left out of enableAllVisibility()
  // below (same reasoning as the enable_network_alerts migration comment).
  {
    key: 'enableNetworkAlerts',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableNetworkAlerts.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableNetworkAlerts.description',
    requires: 'enableNetworkVisibility',
    noPage: true,
  },
  // Billing-sensitive (a prepaid-hours balance) and only meaningful inside the
  // Support usage section, so it has its own fail-closed flag and is
  // deliberately left out of enableAllVisibility() below (block hours W04,
  // #8179; same pattern as enableNetworkAlerts above).
  {
    key: 'enableHourBlock',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableHourBlock.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableHourBlock.description',
    requires: 'enableSupportUsage',
  },
  // Sensitive (visibility W05, #7735): shows every portal login of the org which
  // devices are missing patches. Deliberately left out of enableAllVisibility()
  // below; listed in PORTAL_SENSITIVE_FLAG_KEYS so the Enable-all test guards it.
  {
    key: 'enablePatchDetail',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enablePatchDetail.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enablePatchDetail.description',
    noPage: true,
  },
  // Sensitive (visibility W06, #7736): shows every portal login of the org which
  // devices have which CVEs. Deliberately left out of enableAllVisibility(); listed
  // in PORTAL_SENSITIVE_FLAG_KEYS so the Enable-all test guards it.
  {
    key: 'enableVulnerabilityDetail',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enableVulnerabilityDetail.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enableVulnerabilityDetail.description',
    noPage: true,
  },
  // Sensitive (environment visibility W1, #8775): shows every portal login of the org
  // where devices are physically placed (rack and room). Deliberately left out of
  // enableAllVisibility(); listed in PORTAL_SENSITIVE_FLAG_KEYS so the Enable-all test guards it.
  {
    key: 'enablePhysicalPlacement',
    labelKey: 'orgPortalSettingsEditor.visibility.toggles.enablePhysicalPlacement.label',
    descriptionKey: 'orgPortalSettingsEditor.visibility.toggles.enablePhysicalPlacement.description',
    requires: 'enableNetworkVisibility',
  },
];

const dependentsOf = (key: VisibilityToggleKey) => VISIBILITY_TOGGLES.filter((x) => x.requires === key);

type OrgPortalSettingsEditorProps = {
  orgId: string;
  onDirty: (dirty?: boolean) => void;
  /** Fired as a save starts: an edit made after it is not part of that save. */
  onSaving?: () => void;
  onSave: () => void;
};

/** The values as the route takes them. */
function toPayload(settings: PortalSettings) {
  return {
    enableTickets: settings.enableTickets,
    enableAssetCheckout: settings.enableAssetCheckout,
    enableSelfService: settings.enableSelfService,
    enablePasswordReset: settings.enablePasswordReset,
    enableDevices: settings.enableDevices,
    enableDashboard: settings.enableDashboard,
    enableSecurity: settings.enableSecurity,
    enableBackups: settings.enableBackups,
    enableReports: settings.enableReports,
    enableSupportUsage: settings.enableSupportUsage,
    enableService: settings.enableService,
    enableDocuments: settings.enableDocuments,
    enableLifecycle: settings.enableLifecycle,
    enableHardwareHealth: settings.enableHardwareHealth,
    enableHardwareInventory: settings.enableHardwareInventory,
    enablePerformanceMetrics: settings.enablePerformanceMetrics,
    enableSoftwareInventory: settings.enableSoftwareInventory,
    enableNetworkVisibility: settings.enableNetworkVisibility,
    enableEdrVisibility: settings.enableEdrVisibility,
    enableNetworkAlerts: settings.enableNetworkAlerts,
    enableHourBlock: settings.enableHourBlock && settings.enableSupportUsage,
    enablePatchDetail: settings.enablePatchDetail,
    enableVulnerabilityDetail: settings.enableVulnerabilityDetail,
    enablePhysicalPlacement: settings.enablePhysicalPlacement,
    enableTrustPageEditing: settings.enableTrustPageEditing,
    supportEmail: settings.supportEmail?.trim() || null,
    supportPhone: settings.supportPhone?.trim() || null,
    welcomeMessage: settings.welcomeMessage?.trim() || null,
    footerText: settings.footerText?.trim() || null,
    chromeAccent:
      settings.chromeAccent === PORTAL_CHROME_ACCENT_DEFAULT ? null : settings.chromeAccent
  };
}

/** The fields of `draft` that differ from what is stored. */
function changedFields(draft: PortalSettings, stored: PortalSettings) {
  // The raw flag: toPayload switches Support hours off with Support usage.
  const before: Record<string, unknown> = { ...toPayload(stored), enableHourBlock: stored.enableHourBlock };
  return Object.fromEntries(Object.entries(toPayload(draft)).filter(([field, value]) => value !== before[field]));
}

export default function OrgPortalSettingsEditor({ orgId, onDirty, onSaving, onSave }: OrgPortalSettingsEditorProps) {
  const { t, i18n } = useTranslation('settings');
  const mayChange = useMayChange('organizations', 'write');
  const [draft, setDraft] = useState<PortalSettings | null>(null);
  // The stored values the draft started from: a save sends the difference.
  const [stored, setStored] = useState<PortalSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  // Edits so far, and how many of them were saved.
  const [edits, setEdits] = useState(0);
  const [savedEdits, setSavedEdits] = useState(0);

  useReportDirty(
    !!draft && !!stored && JSON.stringify(toPayload(draft)) !== JSON.stringify(toPayload(stored)),
    onDirty,
  );

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const res = await fetchWithAuth(`/orgs/organizations/${orgId}/portal-settings`);
      if (res.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      if (!res.ok) throw new Error(`portal settings load failed: ${res.status}`);
      const data = (await res.json()).data ?? null;
      const settings = data
        ? {
            ...data,
            chromeAccent: isPortalChromeAccent(data.chromeAccent)
              ? data.chromeAccent
              : PORTAL_CHROME_ACCENT_DEFAULT,
          }
        : null;
      setDraft(settings);
      setStored(settings);
    } catch (err) {
      console.warn('[OrgPortalSettingsEditor] load failed', err);
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => { void load(); }, [load]);

  const update = (patch: Partial<PortalSettings>) => {
    setDraft((d) => (d ? { ...d, ...patch } : d));
    setEdits((n) => n + 1);
  };

  // What each switch took down with it, so that it is named, and comes back when the switch is turned on again.
  const [switchedOff, setSwitchedOff] = useState<Partial<Record<VisibilityToggleKey, VisibilityToggleKey[]>>>({});
  const setVisibility = (key: VisibilityToggleKey, on: boolean) => {
    const patch: Partial<PortalSettings> = { [key]: on };
    if (on) {
      for (const child of switchedOff[key] ?? []) patch[child] = true;
      setSwitchedOff((prev) => ({ ...prev, [key]: undefined }));
    } else {
      const children = dependentsOf(key).map((x) => x.key).filter((child) => draft?.[child]);
      for (const child of children) patch[child] = false;
      setSwitchedOff((prev) => ({ ...prev, [key]: children }));
    }
    update(patch);
  };

  const enableAllVisibility = () => {
    // It turns every needed switch on, so what those had taken down comes back; it turns no sensitive one on itself.
    const restored = Object.fromEntries(Object.values(switchedOff).flatMap((keys) => keys ?? []).map((key) => [key, true]));
    setSwitchedOff({});
    update({
      ...restored,
      enableDevices: true,
      enableDashboard: true,
      enableSecurity: true,
      enableBackups: true,
      enableReports: true,
      enableSupportUsage: true,
      enableService: true,
      enableDocuments: true,
      enableLifecycle: true,
      enableHardwareHealth: true,
      enableHardwareInventory: true,
      enablePerformanceMetrics: true,
      // Opt in individually until the customer-facing software page ships.
      enableNetworkVisibility: true,
      enableEdrVisibility: true,
    });
  };

  const [previewRefreshKey, setPreviewRefreshKey] = useState(0);

  const save = useCallback(async () => {
    if (!draft || !stored || saving) return;
    const changes = changedFields(draft, stored);
    setSaving(true);
    onSaving?.();
    try {
      // An edit that was taken back leaves nothing to send.
      if (Object.keys(changes).length > 0) await runAction({
        request: () => fetchWithAuth(`/orgs/organizations/${orgId}/portal-settings`, {
          method: 'PATCH',
          body: JSON.stringify(changes)
        }),
        errorFallback: t('orgPortalSettingsEditor.errors.save'),
        successMessage: t('orgPortalSettingsEditor.toasts.saved'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      // Support hours went out switched off with Support usage.
      setStored({ ...draft, enableHourBlock: draft.enableHourBlock && draft.enableSupportUsage });
      // The form follows, unless Support usage was turned on while the save ran.
      setDraft((d) => (d && !draft.enableSupportUsage && !d.enableSupportUsage ? { ...d, enableHourBlock: false } : d));
      setSavedEdits(edits);
      // Only what this save stored: a switch turned off meanwhile keeps its note.
      setSwitchedOff((now) => Object.fromEntries(Object.entries(now).filter(([key, keys]) => keys !== switchedOff[key as VisibilityToggleKey])));
      setPreviewRefreshKey((k) => k + 1);
      onSave();
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      setSaving(false);
    }
  }, [draft, stored, edits, saving, switchedOff, orgId, onSaving, onSave, t]);

  if (loading) {
    return <p className="text-sm text-muted-foreground">{t('orgPortalSettingsEditor.loading')}</p>;
  }

  if (loadError || !draft) {
    return (
      <div className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="org-portal-load-error">
        {t('orgPortalSettingsEditor.errors.load')}{' '}
        <button type="button" onClick={() => void load()} className="underline hover:text-foreground">
          {t('common:actions.retry')}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6" data-testid="org-portal-settings">
      <PermissionFieldset allowed={mayChange} className="space-y-6">
      <section className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('orgPortalSettingsEditor.features.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('orgPortalSettingsEditor.features.description')}
        </p>
        <div className="mt-4 space-y-3">
          {TOGGLES.map(({ key, labelKey, descriptionKey }) => (
            <label key={key} className="flex items-start gap-3 rounded-md border bg-muted/30 p-3">
              <input
                type="checkbox"
                checked={draft[key]}
                onChange={(e) => update({ [key]: e.target.checked } as Partial<PortalSettings>)}
                className="mt-0.5"
                data-testid={`org-portal-toggle-${key}`}
              />
              <span>
                <span className="block text-sm font-medium">
                  {t(/* i18n-dynamic */ labelKey)}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {t(/* i18n-dynamic */ descriptionKey)}
                </span>
              </span>
            </label>
          ))}
        </div>
      </section>

      <section className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold">{t('orgPortalSettingsEditor.visibility.title')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('orgPortalSettingsEditor.visibility.description')}
            </p>
          </div>
          <button
            type="button"
            data-testid="org-portal-enable-all-visibility"
            onClick={enableAllVisibility}
            className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
          >
            {t('orgPortalSettingsEditor.visibility.enableAll')}
          </button>
        </div>

        <div className="mt-4 space-y-3">
          {VISIBILITY_TOGGLES.map(({ key, labelKey, descriptionKey, requires, noPage }) => {
            const parent = requires && VISIBILITY_TOGGLES.find((x) => x.key === requires);
            const parentOff = requires !== undefined && !draft[requires];
            const noteId = `org-portal-note-${key}`;
            const notes = [
              noPage ? t('orgPortalSettingsEditor.visibility.notes.noPage') : null,
              parent ? t(
                /* i18n-dynamic */ `orgPortalSettingsEditor.visibility.notes.${!parentOff ? 'needs' : draft[key] ? 'noEffect' : 'needsOff'}`,
                { parent: t(/* i18n-dynamic */ parent.labelKey) },
              ) : null,
            ].filter((note): note is string => note !== null);
            const tookDown = switchedOff[key] ?? [];
            return (
              <div key={key} className="rounded-md border bg-muted/30 p-3">
                <label className="flex items-start gap-3">
                  <input
                    type="checkbox"
                    checked={draft[key]}
                    // One that is stored on without the switch it needs can still be turned off.
                    disabled={parentOff && !draft[key]}
                    onChange={(e) => setVisibility(key, e.target.checked)}
                    aria-describedby={notes.length > 0 ? noteId : undefined}
                    className="mt-0.5"
                    data-testid={`org-portal-toggle-${key}`}
                  />
                  <span>
                    <span className="block text-sm font-medium">
                      {t(/* i18n-dynamic */ labelKey)}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {t(/* i18n-dynamic */ descriptionKey)}
                    </span>
                  </span>
                </label>
                {notes.length > 0 && (
                  <div id={noteId} className="mt-1 space-y-1 pl-6 text-xs font-medium text-muted-foreground">
                    {notes.map((note) => <p key={note}>{note}</p>)}
                  </div>
                )}
                {dependentsOf(key).length > 0 && (
                  <p
                    aria-live="polite"
                    className={tookDown.length > 0 ? 'mt-2 rounded-md border border-warning/40 bg-warning/10 p-2 text-sm' : 'sr-only'}
                    data-testid={`org-portal-dependents-${key}`}
                  >
                    {tookDown.length > 0 && t('orgPortalSettingsEditor.visibility.notes.alsoOff', {
                      names: new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(
                        VISIBILITY_TOGGLES.filter((x) => tookDown.includes(x.key)).map((x) => t(/* i18n-dynamic */ x.labelKey)),
                      ),
                    })}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <section className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('orgPortalSettingsEditor.accent.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('orgPortalSettingsEditor.accent.description')}
        </p>
        <div
          role="radiogroup"
          aria-label={t('orgPortalSettingsEditor.accent.title')}
          className="mt-4 flex flex-wrap gap-4"
          data-testid="org-portal-accent-group"
        >
          {PORTAL_CHROME_ACCENT_KEYS.map((key) => {
            const spec = PORTAL_CHROME_ACCENTS[key];
            const selected = draft.chromeAccent === key;
            return (
              <button
                key={key}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={t(/* i18n-dynamic */ `orgPortalSettingsEditor.accent.options.${key}`)}
                onClick={() => update({ chromeAccent: key })}
                className={`flex flex-col items-center gap-1.5 rounded-md p-1.5 text-center focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring ${
                  selected ? 'ring-2 ring-primary' : ''
                }`}
                data-testid={`org-portal-accent-${key}`}
              >
                <span
                  aria-hidden="true"
                  className="h-8 w-8 rounded-full border"
                  style={{ backgroundColor: `hsl(${spec.light.primary})` }}
                />
                <span className="text-xs text-muted-foreground">
                  {t(/* i18n-dynamic */ `orgPortalSettingsEditor.accent.options.${key}`)}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('orgPortalSettingsEditor.support.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('orgPortalSettingsEditor.support.description')}</p>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div>
            <label className="text-sm font-medium" htmlFor="portal-support-email">{t('orgPortalSettingsEditor.support.email')}</label>
            <input
              id="portal-support-email"
              type="email"
              placeholder={draft.partnerSupportEmail ?? undefined}
              aria-describedby="portal-device-contact"
              value={draft.supportEmail ?? ''}
              onChange={(e) => update({ supportEmail: e.target.value })}
              className="mt-1 w-full rounded-md border bg-background px-3 py-1.5 text-sm"
              data-testid="org-portal-support-email"
            />
          </div>
          <div>
            <label className="text-sm font-medium" htmlFor="portal-support-phone">{t('orgPortalSettingsEditor.support.phone')}</label>
            <input
              id="portal-support-phone"
              type="tel"
              placeholder={draft.partnerSupportPhone ?? undefined}
              aria-describedby="portal-device-contact"
              value={draft.supportPhone ?? ''}
              onChange={(e) => update({ supportPhone: e.target.value })}
              className="mt-1 w-full rounded-md border bg-background px-3 py-1.5 text-sm"
              data-testid="org-portal-support-phone"
            />
          </div>
          <p id="portal-device-contact" className="text-sm text-muted-foreground sm:col-span-2">
            {draft.partnerName
              ? t('orgPortalSettingsEditor.support.deviceContact', { partnerName: draft.partnerName })
              : t('orgPortalSettingsEditor.support.deviceContactGeneric')}
          </p>
          <div className="sm:col-span-2">
            <label className="text-sm font-medium" htmlFor="portal-welcome">{t('orgPortalSettingsEditor.support.welcomeMessage')}</label>
            <textarea
              id="portal-welcome"
              rows={3}
              value={draft.welcomeMessage ?? ''}
              onChange={(e) => update({ welcomeMessage: e.target.value })}
              className="mt-1 w-full rounded-md border bg-background px-3 py-1.5 text-sm"
              aria-describedby="portal-welcome-help"
              data-testid="org-portal-welcome"
            />
            <p id="portal-welcome-help" data-testid="org-portal-welcome-help" className="mt-1 text-xs text-muted-foreground">
              {t('orgPortalSettingsEditor.support.welcomeMessageHelp')}
            </p>
          </div>
          {/* #7510 (settings rules 3 + 4): this is the ORG level of the one
              document-footer chain (resolveDocumentFooter) — it overrides the
              partner document footer on this org's quotes and invoices, and
              while blank shows the inherited partner value and its source. */}
          <div className="sm:col-span-2">
            <InheritedField
              id="portal-footer"
              label={t('orgPortalSettingsEditor.support.footerText')}
              value={draft.footerText ?? ''}
              onChange={(value) => update({ footerText: value })}
              inheritedValue={draft.partnerInvoiceFooter ?? null}
              inheritedSource={t('orgPortalSettingsEditor.support.footerTextInheritedSource')}
              ariaDescribedBy="portal-footer-help"
              data-testid="org-portal-footer"
            />
            <p id="portal-footer-help" data-testid="org-portal-footer-help" className="mt-1 text-xs text-muted-foreground">
              {t('orgPortalSettingsEditor.support.footerTextHelp')}
            </p>
          </div>
        </div>
      </section>

      </PermissionFieldset>

      <OrgPortalPreviewPanel orgId={orgId} refreshKey={previewRefreshKey} />

      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => void save()}
          disabled={!mayChange || saving || !stored || (edits === savedEdits && Object.keys(changedFields(draft, stored)).length === 0)}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          data-testid="org-portal-save"
        >
          {saving ? t('common:states.saving') : t('orgPortalSettingsEditor.save')}
        </button>
      </div>
    </div>
  );
}
