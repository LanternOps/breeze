import { useCallback, useEffect, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { MlFeatureSettings } from '@breeze/shared';
import { fetchWithAuth } from '@/stores/auth';
import type { SettingsPatch } from './useSettingsDraft';
import type { MlFeatureFlagName, MlFeatureFlagResolution } from '@/hooks/useMlFeatureFlags';

/**
 * Org-level override for the ML feature switches. Blank ("Inherit") means the
 * partner default applies; the control always shows what that inherited value
 * is and where it comes from (settings rule 4). A choice saves at once, through
 * the page's shared section save: it names only the switch that changed, and
 * "Inherit" removes the key, so the org settings JSON never carries a stale
 * explicit copy of the partner value. The kill switch is reported
 * per flag, so each section (anomalies, suggested fixes) gets its own notice
 * and only its own rows lock.
 */
type Choice = 'inherit' | 'on' | 'off';
type Section = 'anomalies' | 'remediation_suggestions';
type SectionBlock = Record<string, boolean | undefined>;

type RowDef = { key: string; flag: MlFeatureFlagName; testId: string; label: string; description: string };
type SectionDef = { section: Section; title: string; description: string; killSwitch: string; killSwitchTestId: string; rows: RowDef[] };

// Built from literal t() calls (not stored keys) so the i18n key-usage guard
// can verify every key resolves.
function buildSections(t: TFunction): SectionDef[] {
  return [
    {
      section: 'anomalies',
      title: t('orgSettingsPage.ai.mlFeatures.title'),
      description: t('orgSettingsPage.ai.mlFeatures.description'),
      killSwitch: t('orgSettingsPage.ai.mlFeatures.killSwitch'),
      killSwitchTestId: 'org-ml-kill-switch-notice',
      rows: [
        { key: 'enabled', flag: 'ml.anomalies.enabled', testId: 'org-ml-anomalies-enabled',
          label: t('orgSettingsPage.ai.mlFeatures.anomaliesEnabled'), description: t('orgSettingsPage.ai.mlFeatures.anomaliesEnabledDescription') },
        { key: 'create_alerts', flag: 'ml.anomalies.create_alerts', testId: 'org-ml-anomalies-create-alerts',
          label: t('orgSettingsPage.ai.mlFeatures.createAlerts'), description: t('orgSettingsPage.ai.mlFeatures.createAlertsDescription') },
      ],
    },
    {
      section: 'remediation_suggestions',
      title: t('orgSettingsPage.ai.mlFeatures.remediation.title'),
      description: t('orgSettingsPage.ai.mlFeatures.remediation.description'),
      killSwitch: t('orgSettingsPage.ai.mlFeatures.remediation.killSwitch'),
      killSwitchTestId: 'org-ml-remediation-kill-switch-notice',
      rows: [
        { key: 'enabled', flag: 'ml.remediation_suggestions.enabled', testId: 'org-ml-remediation-suggestions-enabled',
          label: t('orgSettingsPage.ai.mlFeatures.remediation.enabled'), description: t('orgSettingsPage.ai.mlFeatures.remediation.enabledDescription') },
      ],
    },
  ];
}

type MlSwitches = Record<Section, Record<string, boolean>>;
type OrgSettingsShape = Record<string, unknown> & { ml?: MlFeatureSettings };
type MlBlocks = Record<Section, SectionBlock>;

function blocksFrom(settings: OrgSettingsShape): MlBlocks {
  return {
    anomalies: { ...(settings.ml?.anomalies ?? {}) },
    remediation_suggestions: { ...(settings.ml?.remediation_suggestions ?? {}) },
  };
}

function choiceFor(value: boolean | undefined): Choice {
  return value === undefined ? 'inherit' : value ? 'on' : 'off';
}

export default function OrgMlFeaturesCard({
  orgId,
  settings,
  onSave,
}: {
  orgId: string;
  settings: OrgSettingsShape;
  /** Saves the change; `false` when it was not stored. The outcome is reported by the page. */
  onSave: (changes: SettingsPatch<MlSwitches>) => Promise<boolean>;
}) {
  const { t } = useTranslation('settings');
  const [resolved, setResolved] = useState<Partial<Record<MlFeatureFlagName, MlFeatureFlagResolution>>>({});
  // The choice that is being saved, shown until the stored one is known again.
  const [pending, setPending] = useState<{ section: Section; key: string; choice: Choice } | null>(null);
  const busy = pending !== null;
  const blocks = blocksFrom(settings);
  const shownChoice = (section: Section, key: string): Choice =>
    pending?.section === section && pending.key === key ? pending.choice : choiceFor(blocks[section][key]);

  const loadResolved = useCallback(async () => {
    try {
      const res = await fetchWithAuth(`/config/ml-feature-flags?orgId=${encodeURIComponent(orgId)}`);
      if (!res.ok) return;
      const body = (await res.json()) as { mlFeatureFlags?: typeof resolved; data?: typeof resolved };
      setResolved(body.mlFeatureFlags ?? body.data ?? {});
    } catch {
      // The inherited hint is informational; the selects still work without it.
    }
  }, [orgId]);

  useEffect(() => {
    void loadResolved();
  }, [loadResolved]);

  // Scoped per section: ML_DISABLED_FLAGS is per flag, so an operator
  // disabling e.g. RCA (or only suggested fixes) must not lock the anomaly rows.
  const killSwitched = (def: SectionDef) =>
    def.rows.some((row) => resolved[row.flag]?.source === 'global_kill_switch');

  const change = async (section: Section, key: string, choice: Choice) => {
    if (busy) return;
    setPending({ section, key, choice });
    try {
      const saved = await onSave({ [section]: { [key]: choice === 'inherit' ? null : choice === 'on' } });
      if (saved) void loadResolved();
    } finally {
      setPending(null);
    }
  };

  const inheritLabel = (flag: MlFeatureFlagName) => {
    const r = resolved[flag];
    if (!r) return t('orgSettingsPage.ai.mlFeatures.inherit');
    const from = r.inheritedSource === 'partner_settings'
      ? t('orgSettingsPage.ai.mlFeatures.fromPartner')
      : t('orgSettingsPage.ai.mlFeatures.fromDefault');
    return r.inheritedEnabled
      ? t('orgSettingsPage.ai.mlFeatures.inheritOn', { from })
      : t('orgSettingsPage.ai.mlFeatures.inheritOff', { from });
  };

  return (
    <div className="mt-6 space-y-3" data-testid="org-ml-features-card">
      {buildSections(t).map((def, index) => {
        const locked = killSwitched(def);
        return (
          <div key={def.section} className={index > 0 ? 'space-y-3 pt-3' : 'space-y-3'}>
            <div>
              <h3 className="text-base font-semibold">{def.title}</h3>
              <p className="text-sm text-muted-foreground">{def.description}</p>
            </div>
            {locked && (
              <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200" data-testid={def.killSwitchTestId}>
                {def.killSwitch}
              </p>
            )}
            {def.rows.map((row) => (
              <div key={row.key} className="flex items-start justify-between gap-4 rounded-md border bg-muted/30 p-3">
                <span>
                  <label htmlFor={row.testId} className="block text-sm font-medium">{row.label}</label>
                  <span id={`${row.testId}-help`} className="block text-xs text-muted-foreground">{row.description}</span>
                </span>
                <select
                  id={row.testId}
                  aria-describedby={`${row.testId}-help`}
                  data-testid={row.testId}
                  className="rounded-md border bg-background px-2 py-1 text-sm aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                  value={shownChoice(def.section, row.key)}
                  disabled={locked}
                  // While a choice is saved the list keeps the focus; `change` takes no second one.
                  aria-disabled={busy || undefined}
                  onChange={(e) => void change(def.section, row.key, e.target.value as Choice)}
                >
                  <option value="inherit">{inheritLabel(row.flag)}</option>
                  <option value="on">{t('orgSettingsPage.ai.mlFeatures.on')}</option>
                  <option value="off">{t('orgSettingsPage.ai.mlFeatures.off')}</option>
                </select>
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}
