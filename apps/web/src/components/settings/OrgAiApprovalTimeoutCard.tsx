import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Hourglass, Save } from 'lucide-react';
import {
  AI_APPROVAL_TIMEOUT_MAX_MINUTES,
  AI_APPROVAL_TIMEOUT_MIN_MINUTES,
  type AiApprovalSettings,
  type ResolvedAiApprovalTimeout,
} from '@breeze/shared';
import type { SettingsPatch } from './useSettingsDraft';
import { useReportDirty } from './useReportDirty';

const CANONICAL_MINUTES = [5, 10, 15, 20, 30, 45, 60];

type Props = {
  /** This org's own `settings.aiApprovals` block, straight off `orgDetails`. */
  initialData?: AiApprovalSettings;
  /**
   * The resolved value from `GET /orgs/organizations/:id/effective-settings`
   * (`aiApprovalTimeout`) — null while it hasn't loaded (or an older API
   * build doesn't send it), which hides the inherit label rather than
   * guessing at a source.
   */
  effective: ResolvedAiApprovalTimeout | null;
  /** #6475: saves through the page's shared section save; `null` removes the override. */
  onSave: (changes: SettingsPatch<AiApprovalSettings>) => void;
  onDirty?: (dirty?: boolean) => void;
};

export default function OrgAiApprovalTimeoutCard({ initialData, effective, onSave, onDirty }: Props) {
  const { t } = useTranslation('settings');
  // '' means inherit. Follows the org's own saved value (e.g. after a save
  // refreshed orgDetails) unless another choice was made since.
  const stored = initialData?.interactiveTimeoutMinutes != null ? String(initialData.interactiveTimeoutMinutes) : '';
  const [draft, setDraft] = useState<string>(stored);
  const lastStored = useRef(stored);
  useEffect(() => {
    const previous = lastStored.current;
    lastStored.current = stored;
    setDraft(current => (current === previous ? stored : current));
  }, [stored]);

  const currentMinutes = initialData?.interactiveTimeoutMinutes;
  const options = currentMinutes != null && !CANONICAL_MINUTES.includes(currentMinutes)
    ? [...CANONICAL_MINUTES, currentMinutes].sort((a, b) => a - b)
    : CANONICAL_MINUTES;

  const inheritLabel = effective
    ? t('orgAiApprovalTimeout.inheritLabel', {
        minutes: effective.inheritedMinutes,
        source: effective.inheritedSource === 'partner'
          ? t('orgAiApprovalTimeout.sourcePartner')
          : t('orgAiApprovalTimeout.sourceDefault'),
      })
    : t('orgAiApprovalTimeout.inherit');

  const isDirty = draft !== stored;
  const handleSave = () => {
    if (!isDirty) return;
    const minutes = draft === '' ? null : Number(draft);
    onSave({ interactiveTimeoutMinutes: minutes });
  };

  useReportDirty(isDirty, onDirty);

  return (
    <section
      className="mt-4 rounded-lg border bg-card p-6 shadow-xs"
      data-testid="org-ai-approval-timeout-card"
    >
      <div className="flex items-center gap-2">
        <Hourglass className="h-5 w-5" />
        <h2 className="text-lg font-semibold">{t('orgAiApprovalTimeout.title')}</h2>
      </div>
      <p className="mt-1 mb-4 text-sm text-muted-foreground">{t('orgAiApprovalTimeout.description')}</p>

      <label className="block max-w-xs">
        <span className="text-sm text-muted-foreground">{t('orgAiApprovalTimeout.fieldLabel')}</span>
        <select
          data-testid="org-ai-approval-timeout-select"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
        >
          <option value="">{inheritLabel}</option>
          {options.map((minutes) => (
            <option key={minutes} value={minutes}>
              {t('orgDefaultsEditor.enrollment.capMinutes', { minutes })}
            </option>
          ))}
        </select>
      </label>
      <p className="mt-1 text-xs text-muted-foreground">
        {t('orgAiApprovalTimeout.range', {
          min: AI_APPROVAL_TIMEOUT_MIN_MINUTES,
          max: AI_APPROVAL_TIMEOUT_MAX_MINUTES,
        })}
      </p>

      <div className="mt-4">
        <button
          type="button"
          data-testid="org-ai-approval-timeout-save"
          onClick={handleSave}
          // `disabled` would drop the focus once the choice is saved.
          aria-disabled={!isDirty || undefined}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          <Save className="h-4 w-4" />
          {t('orgAiApprovalTimeout.save')}
        </button>
      </div>
    </section>
  );
}
