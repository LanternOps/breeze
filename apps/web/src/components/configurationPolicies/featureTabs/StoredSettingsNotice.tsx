import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';

type Schema = { safeParse: (value: unknown) => { success: boolean } };

/** Shown when a feature has stored settings the form cannot read, and so shows its defaults. */
export default function StoredSettingsNotice({ stored, schema }: { stored: unknown; schema: Schema }) {
  const { t } = useTranslation('policies');
  if (stored === null || stored === undefined || schema.safeParse(stored).success) return null;
  return (
    <div
      role="alert"
      data-testid="stored-settings-unreadable"
      className="mb-4 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning-ink"
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <p>{t('configurationPolicies.featureTabs.featureTabShell.storedUnreadable')}</p>
    </div>
  );
}
