import { type SyntheticEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { ShieldCheck } from 'lucide-react';
import { ActionError, runAction } from '@/lib/runAction';
import { useCloseWhenSiteLimited, useSiteLimit } from '@/lib/siteLimit';
import { fetchWithAuth, handleSessionExpired } from '@/stores/auth';
import SiteLimitNotice from '../shared/SiteLimitNotice';
import { showToast } from '../shared/Toast';
import TranscriptRetentionPreview, { previewDays } from '../ai/TranscriptRetentionPreview';
import { useMayChange } from './PermissionFieldset';
import { useReportDirty } from './useReportDirty';

/**
 * Org-level AI data policy (device file reads, tool output retention, and the
 * technician AI transcript window, #4342 W4).
 * Edits are a draft that this card's own Save sends, so that looking through the
 * choices changes nothing. Blank = inherit the partner default; an org can only tighten, so options above the partner ceiling are
 * disabled. The partner default lives on Partner settings → AI Features.
 */
type Level = 'off' | 'no_user_profiles' | 'any_with_approval';
const LEVELS: Level[] = ['off', 'no_user_profiles', 'any_with_approval'];
const RANK: Record<Level, number> = { off: 0, no_user_profiles: 1, any_with_approval: 2 };
type Source = 'org' | 'partner' | 'default';
type Effective = {
  deviceFileReadLevel: Level;
  toolOutputRetentionDays: number | null;
  transcriptRetentionDays: number | null;
  source: { deviceFileReadLevel: Source; toolOutputRetentionDays: Source; transcriptRetentionDays: Source };
};
type Dto = {
  deviceFileReadLevel: Level | null;
  toolOutputRetentionDays: number | null;
  transcriptRetentionDays?: number | null;
} | null;
type Patch = { deviceFileReadLevel?: Level | null; toolOutputRetentionDays?: number | null; transcriptRetentionDays?: number | null };
type RetentionField = 'toolOutputRetentionDays' | 'transcriptRetentionDays';

function levelText(t: TFunction): Record<Level, { label: string; help: string }> {
  return {
    off: { label: t('aiDataPolicy.levels.off.label'), help: t('aiDataPolicy.levels.off.help') },
    no_user_profiles: { label: t('aiDataPolicy.levels.no_user_profiles.label'), help: t('aiDataPolicy.levels.no_user_profiles.help') },
    any_with_approval: { label: t('aiDataPolicy.levels.any_with_approval.label'), help: t('aiDataPolicy.levels.any_with_approval.help') },
  };
}

/** What the fields show; `''` means inherit. */
type Draft = { deviceFileReadLevel: Level | '' } & Record<RetentionField, string>;
const DAY_FIELDS: RetentionField[] = ['toolOutputRetentionDays', 'transcriptRetentionDays'];

const draftOf = (policy: Dto): Draft => ({
  deviceFileReadLevel: policy?.deviceFileReadLevel ?? '',
  toolOutputRetentionDays: String(policy?.toolOutputRetentionDays ?? ''),
  transcriptRetentionDays: String(policy?.transcriptRetentionDays ?? ''),
});

export default function OrgAiDataPolicyCard({ orgId, onDirty }: {
  orgId: string;
  /** Told when the card starts and stops holding unsaved values. */
  onDirty?: (dirty?: boolean) => void;
}) {
  const { t } = useTranslation('settings');
  const levelTexts = levelText(t);
  const [policy, setPolicy] = useState<Dto>(null);
  const [effective, setEffective] = useState<Effective | null>(null);
  const [ceiling, setCeiling] = useState<Effective | null>(null);
  /** Only what was edited; the rest follows the saved policy. */
  const [edits, setEdits] = useState<Partial<Draft>>({});
  // A number field reports text that is no number ("1e") as empty, which would mean inherit.
  const [unreadable, setUnreadable] = useState<Partial<Record<RetentionField, boolean>>>({});
  const [errors, setErrors] = useState<Partial<Record<RetentionField, string>>>({});
  const [refusals, setRefusals] = useState(0);
  const [saving, setSaving] = useState(false);
  // A new number draws the day fields anew: such text stays in them otherwise.
  const [resets, setResets] = useState(0);
  const id = useId();
  const dayInputs = useRef<Partial<Record<RetentionField, HTMLInputElement | null>>>({});
  // The policy holds for the whole organization, so a limit to some sites locks it. The page locks it for a missing permission.
  const siteLimited = useSiteLimit() === 'limited';
  const mayChange = useMayChange('ai_agents', 'write');
  const locked = saving || siteLimited;
  const reset = useCallback(() => {
    setEdits({});
    setUnreadable({});
    setErrors({});
    setResets((n) => n + 1);
  }, []);
  // What was edited before the limit was known: the saved values come back.
  useCloseWhenSiteLimited(siteLimited, effective !== null, reset);

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const res = await fetchWithAuth(`/ai/data-policy?orgId=${orgId}`);
      if (!res.ok) return;
      const data = await res.json();
      if (seq !== loadSeq.current) return;
      setPolicy(data.policy);
      setEffective(data.effective);
      setCeiling(data.ceiling);
    } catch {
      // Informational card: stays hidden if the policy cannot be loaded.
    }
  }, [orgId]);
  useEffect(() => {
    void load();
    return () => {
      // Another organization: nothing of this one stays, and its late answers are dropped.
      loadSeq.current++;
      setEffective(null);
      reset();
    };
  }, [load, reset]);

  const stored = draftOf(policy);
  const shown: Draft = { ...stored, ...edits };
  const changed = (field: keyof Draft) => shown[field] !== stored[field] || (field !== 'deviceFileReadLevel' && unreadable[field] === true);
  const dirty = effective !== null && (changed('deviceFileReadLevel') || DAY_FIELDS.some(changed));
  useReportDirty(dirty, onDirty);

  const latestErrors = useRef(errors);
  latestErrors.current = errors;
  useEffect(() => {
    const first = DAY_FIELDS.find((field) => latestErrors.current[field]);
    if (refusals > 0 && first) dayInputs.current[first]?.focus();
  }, [refusals]);

  const save = async (patch: Patch) => {
    setSaving(true);
    const seq = loadSeq.current;
    try {
      await runAction({
        request: () => fetchWithAuth(`/ai/data-policy?orgId=${orgId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        }),
        errorFallback: t('aiDataPolicy.failedToSave'),
        // The API answers a tighten-only violation with a bare machine token.
        friendly: (code, _message, body) => {
          if (code !== 'above_partner_ceiling') return undefined;
          const field = (body as { field?: string } | undefined)?.field;
          if (field === 'deviceFileReadLevel') return t('aiDataPolicy.aboveCeilingLevel');
          if (field === 'transcriptRetentionDays') {
            return t('aiDataPolicy.transcriptAboveCeiling', { days: ceiling?.transcriptRetentionDays ?? '' });
          }
          return t('aiDataPolicy.retentionAboveCeiling', { days: ceiling?.toolOutputRetentionDays ?? '' });
        },
        successMessage: t('aiDataPolicy.saved'),
        onUnauthorized: handleSessionExpired,
      });
      // Another organization is in the card by now.
      if (seq !== loadSeq.current) return;
      // Saved, also when it cannot be read again.
      setPolicy((prev) => ({ deviceFileReadLevel: null, toolOutputRetentionDays: null, ...prev, ...patch }));
      setEdits({});
      await load();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('aiDataPolicy.failedToSave') });
      // The draft stays, to change or to send again; the limits may be others now.
      if (seq === loadSeq.current) await load();
    } finally {
      setSaving(false);
    }
  };

  if (!effective || !ceiling) return null;
  const sourceLabel = (s: Source) =>
    s === 'org' ? t('aiDataPolicy.sourceOrg') : s === 'partner' ? t('aiDataPolicy.sourcePartner') : t('aiDataPolicy.sourceDefault');
  const current = shown.deviceFileReadLevel;

  const dayError = (field: RetentionField): string | null => {
    const text = shown[field].trim();
    if (text === '' && !unreadable[field]) return null;
    if (unreadable[field] || previewDays(text) === null) return t('aiDataPolicy.invalidDays');
    // `max` does not block typing: refused here instead of sending a doomed value.
    const max = ceiling[field];
    if (max === null || Number(text) <= max) return null;
    return field === 'transcriptRetentionDays'
      ? t('aiDataPolicy.transcriptAboveCeiling', { days: max })
      : t('aiDataPolicy.retentionAboveCeiling', { days: max });
  };

  const handleSave = () => {
    if (!dirty || locked) return;
    const patch: Patch = {};
    if (changed('deviceFileReadLevel')) patch.deviceFileReadLevel = shown.deviceFileReadLevel || null;
    const found: typeof errors = {};
    for (const field of DAY_FIELDS) {
      if (!changed(field)) continue;
      const error = dayError(field);
      if (error) found[field] = error;
      else patch[field] = shown[field].trim() === '' ? null : Number(shown[field]);
    }
    setErrors(found);
    if (Object.keys(found).length > 0) setRefusals((n) => n + 1);
    else void save(patch);
  };

  const setLevel = (level: Level | '') => setEdits((prev) => ({ ...prev, deviceFileReadLevel: level }));
  const editDays = (field: RetentionField) => (e: SyntheticEvent<HTMLInputElement>) => {
    const { value, validity } = e.currentTarget;
    setEdits((prev) => ({ ...prev, [field]: value }));
    setUnreadable((prev) => ({ ...prev, [field]: validity.badInput }));
    setErrors(({ [field]: answered, ...rest }) => rest);
  };
  const dayField = (field: RetentionField) => ({
    id: `${id}-${field}`,
    ref: (input: HTMLInputElement | null) => { dayInputs.current[field] = input; },
    type: 'number',
    min: 1,
    max: ceiling[field] ?? 3650,
    disabled: locked,
    value: shown[field],
    'aria-invalid': errors[field] ? true : undefined,
    'aria-describedby': `${errors[field] ? `${id}-${field}-error ` : ''}${id}-${field}-help`,
    onChange: editDays(field),
    // React leaves `onChange` out while the value stays '': "e" typed in an empty field, or "1e" removed.
    onInput: editDays(field),
    className: `mt-1 w-full max-w-xs rounded-md border bg-background px-3 py-2 text-sm ${errors[field] ? 'border-destructive' : ''}`,
  });
  const dayReason = (field: RetentionField) =>
    errors[field] && <p id={`${id}-${field}-error`} role="alert" className="mt-1 text-xs text-destructive">{errors[field]}</p>;

  // Untouched: the window in force. Typed blank: the ceiling it inherits (the
  // partner value, or the Breeze default when the partner has no row).
  // Typed days: that window, unless it is above the ceiling (the save refuses it).
  // Keep forever previews nothing.
  const transcriptPreviewDays = (() => {
    if (unreadable.transcriptRetentionDays) return null;
    if (!changed('transcriptRetentionDays')) return previewDays(effective.transcriptRetentionDays);
    if (shown.transcriptRetentionDays.trim() === '') return previewDays(ceiling.transcriptRetentionDays);
    const typed = previewDays(shown.transcriptRetentionDays);
    return typed !== null && ceiling.transcriptRetentionDays !== null && typed > ceiling.transcriptRetentionDays ? null : typed;
  })();

  return (
    <section className="mt-4 rounded-lg border bg-card p-6 shadow-xs" data-testid="org-ai-data-policy-card">
      <div className="flex items-center gap-2">
        <ShieldCheck className="h-5 w-5" />
        <h2 className="text-lg font-semibold">{t('aiDataPolicy.title')}</h2>
      </div>
      <p className="mt-1 mb-4 text-sm text-muted-foreground">{t('aiDataPolicy.orgDescription')}</p>
      {siteLimited && mayChange && <div className="mb-4"><SiteLimitNotice about="aiDataPolicy" /></div>}

      <fieldset disabled={locked}>
        <legend className="text-sm font-medium">{t('aiDataPolicy.levelLabel')}</legend>
        <label className="mt-2 flex items-center gap-2 text-sm">
          <input type="radio" name="org-ai-data-policy-level" value="" checked={current === ''} onChange={() => setLevel('')} />
          <span data-testid="org-ai-data-policy-level-inherit">
            {t('aiDataPolicy.inherit', {
              // Inherit means "clear the org override", so it resolves to the
              // partner ceiling, not to the current effective value (which an
              // org-stored tighter level would otherwise misreport).
              value: levelTexts[ceiling.deviceFileReadLevel].label,
              source: sourceLabel(ceiling.source.deviceFileReadLevel),
            })}
          </span>
        </label>
        {LEVELS.map((lvl) => {
          const above = RANK[lvl] > RANK[ceiling.deviceFileReadLevel];
          return (
            <label key={lvl} className="mt-2 flex items-start gap-2 text-sm">
              <input type="radio" name="org-ai-data-policy-level" value={lvl} checked={current === lvl} disabled={above}
                data-testid={`org-ai-data-policy-level-${lvl}`} onChange={() => setLevel(lvl)} />
              <span>
                <span className="font-medium">{levelTexts[lvl].label}</span>
                <span className="block text-muted-foreground">{levelTexts[lvl].help}</span>
                {above && <span className="block text-xs text-muted-foreground">{t('aiDataPolicy.abovePartnerCeiling')}</span>}
              </span>
            </label>
          );
        })}
      </fieldset>

      <div className="mt-6 max-w-md">
        <label htmlFor={`${id}-toolOutputRetentionDays`} className="block text-sm font-medium">{t('aiDataPolicy.retentionLabel')}</label>
        <input {...dayField('toolOutputRetentionDays')}
          key={resets}
          data-testid="org-ai-data-policy-retention"
          placeholder={t('aiDataPolicy.retentionInherit', {
            // Blank clears the org override, so it resolves to the ceiling (partner value or Breeze default).
            value: ceiling.toolOutputRetentionDays ?? t('aiDataPolicy.keepForever'),
            source: sourceLabel(ceiling.source.toolOutputRetentionDays),
          })} />
        {dayReason('toolOutputRetentionDays')}
        <p id={`${id}-toolOutputRetentionDays-help`} className="mt-1 text-xs text-muted-foreground">{t('aiDataPolicy.retentionHelp')}</p>
      </div>

      <div className="mt-6 max-w-md">
        <label htmlFor={`${id}-transcriptRetentionDays`} className="block text-sm font-medium">{t('aiDataPolicy.transcriptLabel')}</label>
        <input {...dayField('transcriptRetentionDays')}
          key={resets}
          data-testid="org-ai-data-policy-transcript-retention"
          placeholder={t('aiDataPolicy.retentionInherit', {
            value: ceiling.transcriptRetentionDays ?? t('aiDataPolicy.keepForever'),
            source: sourceLabel(ceiling.source.transcriptRetentionDays),
          })} />
        {dayReason('transcriptRetentionDays')}
        <TranscriptRetentionPreview
          url={transcriptPreviewDays === null
            ? null
            : `/ai/data-policy/transcript-retention-preview?orgId=${encodeURIComponent(orgId)}&days=${transcriptPreviewDays}`}
          scope="org"
          testId="org-ai-data-policy-transcript-preview" />
        <span id={`${id}-transcriptRetentionDays-help`} className="mt-1 block text-xs text-muted-foreground">{t('aiDataPolicy.transcriptHelp')}</span>
        <span className="mt-1 block text-xs text-muted-foreground" data-testid="org-ai-data-policy-transcript-audit-note">
          {t('aiDataPolicy.transcriptAuditNote')}
        </span>
        <span className="mt-1 block text-xs text-muted-foreground">
          {t('aiDataPolicy.transcriptClientNote')}{' '}
          <a href={`/ai-for-office#policy/${orgId}`} className="font-medium text-primary hover:underline"
            data-testid="org-ai-data-policy-transcript-client-link">
            {t('aiDataPolicy.transcriptClientLink')}
          </a>
        </span>
      </div>

      {/* `disabled` would drop the focus while it saves and once nothing is left to save. */}
      <div className="mt-6 flex flex-wrap gap-2">
        <button type="button" data-testid="org-ai-data-policy-save" onClick={handleSave}
          disabled={siteLimited} aria-disabled={!dirty || saving || undefined}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50">
          {saving ? t('common:states.saving') : t('aiDataPolicy.save')}
        </button>
        <button type="button" data-testid="org-ai-data-policy-discard" onClick={() => { if (dirty && !saving) reset(); }}
          disabled={siteLimited} aria-disabled={!dirty || saving || undefined}
          className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50">
          {t('aiDataPolicy.discard')}
        </button>
      </div>
    </section>
  );
}
