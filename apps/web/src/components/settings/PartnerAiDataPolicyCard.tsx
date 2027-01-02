import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { ShieldCheck } from 'lucide-react';
import {
  RETENTION_FIELD_ID, TRANSCRIPT_FIELD_ID, defaultDays, defaultTranscriptDays, retentionDaysValid, transcriptDaysValid,
  useAiDataPolicyDraft, type AiDataPolicyValue, type Level,
} from './partnerSettings/units/aiDataPolicyUnit';
import TranscriptRetentionPreview, { previewDays } from '../ai/TranscriptRetentionPreview';
import { ReadOnlyNote, useMayChange } from './PermissionFieldset';
import { useFormLocked } from './partnerSettings/formLock';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import type { LoadError } from '../shared/states/loadError';

/**
 * Partner-wide AI data policy defaults (device file reads, tool output
 * retention, technician AI transcript retention — #4342 W4). A form card: edits are drafts the partner settings header Save
 * sends (aiDataPolicyUnit.ts). Blank = Breeze default. Organizations may
 * tighten these on their own AI tab (OrgAiDataPolicyCard) but never loosen
 * them. Read-only when the caller cannot manage partner-wide policies.
 */
/** The loader says only that the read failed, not why: reading again may help. */
const READ_FAILED: LoadError = { kind: 'error', retryable: true };

const LEVELS: Level[] = ['off', 'no_user_profiles', 'any_with_approval'];

function levelText(t: TFunction): Record<Level, { label: string; help: string }> {
  return {
    off: { label: t('aiDataPolicy.levels.off.label'), help: t('aiDataPolicy.levels.off.help') },
    no_user_profiles: { label: t('aiDataPolicy.levels.no_user_profiles.label'), help: t('aiDataPolicy.levels.no_user_profiles.help') },
    any_with_approval: { label: t('aiDataPolicy.levels.any_with_approval.label'), help: t('aiDataPolicy.levels.any_with_approval.help') },
  };
}

export default function PartnerAiDataPolicyCard() {
  const { t } = useTranslation('settings');
  const levelTexts = levelText(t);
  const { slice, setDraft, retry } = useAiDataPolicyDraft();
  const mayChange = useMayChange('ai_agents', 'write');
  const formLocked = useFormLocked();
  const value = slice.draft;

  if (!value || slice.status === 'error') {
    return (
      <StateRegion key="region" label={t('aiDataPolicy.title')} className="mb-6">
        {slice.status === 'error'
          ? <LoadErrorState error={READ_FAILED} onRetry={retry} title={t('aiDataPolicy.failedToLoad')} testId="partner-ai-data-policy-error" />
          : <LoadingState layout="block" testId="partner-ai-data-policy-loading" />}
      </StateRegion>
    );
  }
  const { defaults, canManage } = value;
  const locked = formLocked || !canManage || !mayChange;
  const set = (patch: Partial<AiDataPolicyValue>) => { if (!locked) setDraft(prev => ({ ...prev, ...patch })); };
  const current = value.level ?? '';
  const keepForever = value.retentionMode === 'forever';
  const daysInvalid = !retentionDaysValid(value);
  const errorId = `${RETENTION_FIELD_ID}-error`;
  const transcriptForever = value.transcriptMode === 'forever';
  const transcriptInvalid = !transcriptDaysValid(value);
  const transcriptErrorId = `${TRANSCRIPT_FIELD_ID}-error`;
  const transcriptPreview = transcriptForever ? null : previewDays(value.transcriptDaysText);

  return (
    <StateRegion key="region" label={t('aiDataPolicy.title')} className="mb-6">
    <div data-testid="partner-ai-data-policy-card">
      <div className="flex items-center gap-2">
        <ShieldCheck className="h-5 w-5" />
        <h3 className="text-base font-semibold">{t('aiDataPolicy.title')}</h3>
      </div>
      <p className="mt-1 mb-4 text-sm text-muted-foreground">{t('aiDataPolicy.partnerDescription')}</p>
      <ReadOnlyNote allowed={mayChange || !canManage} className="mb-3" />
      {!canManage && <p className="mb-3 text-xs text-muted-foreground">{t('aiDataPolicy.readOnly')}</p>}

      <fieldset disabled={locked}>
        <legend className="text-sm font-medium">{t('aiDataPolicy.levelLabel')}</legend>
        <label className="mt-2 flex items-center gap-2 text-sm">
          <input type="radio" name="partner-ai-data-policy-level" value="" checked={current === ''} disabled={locked}
            onChange={() => set({ level: null })} />
          <span data-testid="partner-ai-data-policy-level-inherit">
            {t('aiDataPolicy.partnerInheritDefault', { value: levelTexts[defaults.deviceFileReadLevel].label })}
          </span>
        </label>
        {LEVELS.map((lvl) => (
          <label key={lvl} className="mt-2 flex items-start gap-2 text-sm">
            <input type="radio" name="partner-ai-data-policy-level" value={lvl} checked={current === lvl} disabled={locked}
              data-testid={`partner-ai-data-policy-level-${lvl}`} onChange={() => set({ level: lvl })} />
            <span>
              <span className="font-medium">{levelTexts[lvl].label}</span>
              <span className="block text-muted-foreground">{levelTexts[lvl].help}</span>
            </span>
          </label>
        ))}
      </fieldset>

      {/* On a partner row NULL retention means keep forever; the Breeze default
          (30 days) applies only while no row exists. So the mode is explicit. */}
      <fieldset className="mt-6" disabled={locked}>
        <legend className="text-sm font-medium">{t('aiDataPolicy.retentionLabel')}</legend>
        <label className="mt-2 flex items-center gap-2 text-sm">
          <input type="radio" name="partner-ai-data-policy-retention-mode" checked={!keepForever} disabled={locked}
            data-testid="partner-ai-data-policy-retention-days-mode"
            onChange={() => set({ retentionMode: 'days', daysText: value.daysText.trim() || String(defaultDays(value)) })} />
          <span>{t('aiDataPolicy.retentionKeepDays')}</span>
          <input type="number" min={1} max={3650} step={1} disabled={locked || keepForever}
            id={RETENTION_FIELD_ID}
            data-testid="partner-ai-data-policy-retention"
            value={value.daysText}
            aria-invalid={daysInvalid || undefined}
            aria-describedby={daysInvalid ? errorId : undefined}
            onChange={(e) => set({ daysText: e.target.value })}
            className={`w-24 rounded-md border bg-background px-2 py-1 text-sm ${daysInvalid ? 'border-destructive' : ''}`} />
        </label>
        {daysInvalid && (
          <p id={errorId} data-testid={errorId} className="mt-1 text-xs text-destructive">{t('partnerSettingsPage.validation.retentionDays')}</p>
        )}
        <label className="mt-2 flex items-center gap-2 text-sm">
          <input type="radio" name="partner-ai-data-policy-retention-mode" checked={keepForever} disabled={locked}
            data-testid="partner-ai-data-policy-retention-forever"
            onChange={() => set({ retentionMode: 'forever', daysText: '' })} />
          <span>{t('aiDataPolicy.retentionKeepForever')}</span>
        </label>
        {!value.hasRow && (
          <p className="mt-1 text-xs text-muted-foreground" data-testid="partner-ai-data-policy-retention-default">
            {t('aiDataPolicy.retentionBreezeDefault', { days: defaultDays(value) })}
          </p>
        )}
        <p className="mt-1 text-xs text-muted-foreground">{t('aiDataPolicy.partnerRetentionHelp')}</p>
      </fieldset>

      {/* Technician AI transcripts (#4342 W4): same NULL-means-forever rule as above. */}
      <fieldset className="mt-6" disabled={locked}>
        <legend className="text-sm font-medium">{t('aiDataPolicy.transcriptLabel')}</legend>
        <label className="mt-2 flex items-center gap-2 text-sm">
          <input type="radio" name="partner-ai-data-policy-transcript-mode" checked={!transcriptForever} disabled={locked}
            data-testid="partner-ai-data-policy-transcript-days-mode"
            onChange={() => set({ transcriptMode: 'days', transcriptDaysText: value.transcriptDaysText.trim() || String(defaultTranscriptDays(value)) })} />
          <span>{t('aiDataPolicy.retentionKeepDays')}</span>
          <input type="number" min={1} max={3650} step={1} disabled={locked || transcriptForever}
            id={TRANSCRIPT_FIELD_ID}
            data-testid="partner-ai-data-policy-transcript-retention"
            value={value.transcriptDaysText}
            aria-invalid={transcriptInvalid || undefined}
            aria-describedby={transcriptInvalid ? transcriptErrorId : undefined}
            onChange={(e) => set({ transcriptDaysText: e.target.value })}
            className={`w-24 rounded-md border bg-background px-2 py-1 text-sm ${transcriptInvalid ? 'border-destructive' : ''}`} />
        </label>
        {transcriptInvalid && (
          <p id={transcriptErrorId} data-testid={transcriptErrorId} className="mt-1 text-xs text-destructive">{t('partnerSettingsPage.validation.retentionDays')}</p>
        )}
        <label className="mt-2 flex items-center gap-2 text-sm">
          <input type="radio" name="partner-ai-data-policy-transcript-mode" checked={transcriptForever} disabled={locked}
            data-testid="partner-ai-data-policy-transcript-forever"
            onChange={() => set({ transcriptMode: 'forever', transcriptDaysText: '' })} />
          <span>{t('aiDataPolicy.retentionKeepForever')}</span>
        </label>
        {!value.hasRow && (
          <p className="mt-1 text-xs text-muted-foreground" data-testid="partner-ai-data-policy-transcript-default">
            {t('aiDataPolicy.retentionBreezeDefault', { days: defaultTranscriptDays(value) })}
          </p>
        )}
        <TranscriptRetentionPreview
          url={transcriptPreview === null ? null : `/partner/ai/data-policy/transcript-retention-preview?days=${transcriptPreview}`}
          scope="partner"
          testId="partner-ai-data-policy-transcript-preview" />
        <p className="mt-1 text-xs text-muted-foreground">{t('aiDataPolicy.partnerTranscriptHelp')}</p>
        <p className="mt-1 text-xs text-muted-foreground">{t('aiDataPolicy.transcriptAuditNote')}</p>
        <p className="mt-1 text-xs text-muted-foreground">
          {t('aiDataPolicy.transcriptClientNote')}{' '}
          <a href="/ai-for-office" className="font-medium text-primary hover:underline" data-testid="partner-ai-data-policy-transcript-client-link">
            {t('aiDataPolicy.transcriptClientLink')}
          </a>
        </p>
      </fieldset>
    </div>
    </StateRegion>
  );
}
