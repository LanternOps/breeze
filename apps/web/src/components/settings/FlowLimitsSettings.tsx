import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { FLOW_LIMIT_KEYS, type FlowLimitKey, type FlowLimitsUpdate, type FlowLimitsViewDto } from '@breeze/shared';
import { ActionError } from '@/lib/runAction';
import { useHashState } from '@/lib/useHashState';
import { usePageHistory } from '@/lib/usePageHistory';
import { useFlowsGate } from '../../stores/featuresStore';
import { useOrgStore } from '../../stores/orgStore';
import { PageHeader } from '../shared/PageHeader';
import { showToast } from '../shared/Toast';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { FlowsUnavailable } from '../flows/FlowsUnavailable';
import { getFlowLimits, saveFlowLimits } from '../flows/api';
import { useUnsavedForms } from './unsavedForms';

type Drafts = Record<FlowLimitKey, string>;
type FieldErrors = Partial<Record<FlowLimitKey, string>>;

const PARTNER = '__partner__';
const inputIdOf = (key: FlowLimitKey) => `flow-limit-${key}`;
const focusLimit = (key: FlowLimitKey) => document.getElementById(inputIdOf(key))?.focus();

/** The chosen level is `#org=<id>`; no such part means the partner default. */
const levelFromHash = (hash: string): string | undefined => new URLSearchParams(hash).get('org') || undefined;

function draftsFrom(view: FlowLimitsViewDto): Drafts {
  const out = {} as Drafts;
  for (const key of FLOW_LIMIT_KEYS) out[key] = view.stored[key] === null ? '' : String(view.stored[key]);
  return out;
}

/**
 * Flow limits (Tool Catalog W05 #5220, plan Decision 15 / Task D3) — the one
 * home of the monthly run caps and the per-run AI token limit.
 *
 * Settings rule 3 exception, stated in the UI: an organization may only LOWER
 * the partner's value. Blank = inherit, and the field always shows the
 * inherited value and its source (rule 4). Form screen ⇒ page Save (rule 7).
 * The server re-checks the ceiling (`limit_above_partner_ceiling`).
 */
export default function FlowLimitsSettings() {
  usePageHistory();
  const { t, i18n } = useTranslation('flows');
  const { enabled } = useFlowsGate();
  const orgs = useOrgStore((s) => s.organizations) as Array<{ id: string; name: string }>;
  const [partnerLevel, setPartnerLevel] = useState<boolean | null>(null);
  const [chosen, setChosen] = useHashState<string>(PARTNER, levelFromHash);
  // An organization that is not (or no longer) in the list cannot be shown in
  // the picker, so an old link falls back to the partner default.
  const selected = chosen === PARTNER || !orgs?.length || orgs.some((o) => o.id === chosen) ? chosen : PARTNER;
  const [view, setView] = useState<FlowLimitsViewDto | null>(null);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [drafts, setDrafts] = useState<Drafts | null>(null);
  const [serverErrors, setServerErrors] = useState<FieldErrors>({});
  const [saving, setSaving] = useState(false);
  // The level the operator is looking at right now; a save result for another level is stale.
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const saveRef = useRef<HTMLButtonElement>(null);

  const fmt = useCallback((n: number) => n.toLocaleString(i18n.language || undefined), [i18n.language]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setLoadError(null);
    setView(null);
    getFlowLimits(selected === PARTNER ? undefined : selected)
      .then((v) => {
        // The server decides the caller's level: a read that names no org gives
        // a partner caller the partner default, and an org caller its own org.
        // True of a superseded read too: with an org in the hash, the first
        // read is the only one that names none.
        if (selected === PARTNER) setPartnerLevel(v.level === 'partner');
        if (cancelled) return;
        setView(v);
        setDrafts(draftsFrom(v));
        setServerErrors({});
      })
      .catch((err: unknown) => {
        console.error('[FlowLimitsSettings] could not load flow limits', err);
        if (!cancelled) setLoadError(loadErrorFromThrown(err));
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, selected, attempt]);

  const clientErrors = useMemo<FieldErrors>(() => {
    if (!view || !drafts) return {};
    const out: FieldErrors = {};
    for (const key of FLOW_LIMIT_KEYS) {
      const raw = drafts[key].trim();
      if (raw === '') continue;
      const n = Number(raw);
      // Only an edited field is checked: a stored value above a since-lowered
      // ceiling is shown as "does not apply", not as an error blocking Save.
      if (n === view.stored[key]) continue;
      const max = view.level === 'org' && view.limits.partnerCeiling ? view.limits.partnerCeiling[key] : view.ceilings[key];
      if (!Number.isInteger(n) || n < 1 || n > view.ceilings[key]) out[key] = t('limits.range', { max: fmt(view.ceilings[key]) });
      else if (n > max) out[key] = t('limits.aboveCeilingError', { value: fmt(max) });
    }
    return out;
  }, [view, drafts, t, fmt]);

  const changes = (): FlowLimitsUpdate['limits'] => {
    const out: FlowLimitsUpdate['limits'] = {};
    if (!view || !drafts) return out;
    for (const key of FLOW_LIMIT_KEYS) {
      const raw = drafts[key].trim();
      const next = raw === '' ? null : Number(raw);
      if (next !== view.stored[key]) out[key] = next;
    }
    return out;
  };
  const dirty = Object.keys(changes()).length > 0;
  // Another level replaces this form, so its edits belong to the view the hash shows.
  const { register, leaveView, leaveViewDialog } = useUnsavedForms({
    view: chosen,
    viewOf: (hash) => levelFromHash(hash) ?? PARTNER,
  });
  useEffect(() => register('limits', dirty), [register, dirty]);

  if (!enabled) {
    return <StateRegion label={t('limits.title')}><FlowsUnavailable offText={t('runDetail.error.flows_disabled')} /></StateRegion>;
  }

  const errors: FieldErrors = { ...clientErrors, ...serverErrors };

  const save = async () => {
    if (!view || saving) return;
    const limits = changes();
    if (Object.keys(limits).length === 0) return;
    const wrong = FLOW_LIMIT_KEYS.find((key) => errors[key]);
    if (wrong) {
      focusLimit(wrong);
      return;
    }
    const origin = document.activeElement;
    const savedLevel = selected;
    setSaving(true);
    setServerErrors({});
    try {
      const body: FlowLimitsUpdate = view.level === 'org' && view.orgId ? { orgId: view.orgId, limits } : { limits };
      const next = await saveFlowLimits(body);
      if (selectedRef.current !== savedLevel) return; // the operator moved on: do not overwrite the other level's form
      setView(next);
      setDrafts(draftsFrom(next));
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (selectedRef.current !== savedLevel) return;
      if (err instanceof ActionError) {
        // limit_above_partner_ceiling is not toasted: show it on its field.
        const b = err.body as { error?: string; field?: FlowLimitKey; ceiling?: number } | undefined;
        if (b?.error === 'limit_above_partner_ceiling' && b.field && typeof b.ceiling === 'number') {
          setServerErrors({ [b.field]: t('limits.aboveCeilingError', { value: fmt(b.ceiling) }) });
          // Not away from a control that the person went on to meanwhile.
          const active = document.activeElement;
          if (!active || [document.body, origin, saveRef.current].includes(active as HTMLElement)) focusLimit(b.field);
        } else if (b?.error === 'limit_above_partner_ceiling') {
          // The API client suppressed the toast for this code, so a malformed body would otherwise fail silently.
          showToast({ type: 'error', message: t('limits.saveFailed') });
        }
      } else {
        showToast({ type: 'error', message: t('limits.saveFailed') }); // ActionError already toasted
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-3xl space-y-6 p-4" data-testid="flow-limits">
      <PageHeader title={t('limits.title')} description={t('limits.subtitle')} />

      {(partnerLevel ?? selected !== PARTNER) && (
        <label className="flex flex-col gap-1 text-sm sm:max-w-xs">
          <span className="font-medium">{t('limits.level.label')}</span>
          <select
            className="rounded border bg-background px-2 py-1.5"
            value={selected}
            disabled={saving}
            onChange={(e) => {
              const level = e.target.value;
              leaveView(() => {
                // Drop the previous level's form at once, so nothing is typed into it.
                setView(null);
                setDrafts(null);
                setChosen(level);
                window.location.hash = level === PARTNER ? '' : `org=${encodeURIComponent(level)}`;
              });
            }}
            data-testid="flow-limits-level"
          >
            <option value={PARTNER}>{t('limits.level.partner')}</option>
            {(orgs ?? []).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </label>
      )}

      <StateRegion label={t('limits.title')}>
      {loadError && (
        <LoadErrorState error={loadError} onRetry={() => setAttempt((n) => n + 1)} title={t('limits.loadFailed')} testId="flow-limits-error" />
      )}
      {!view && !loadError && <LoadingState layout="block" testId="flow-limits-loading" />}
      {view && drafts && (
        <form
          className="space-y-5"
          // Validation is ours: a stored value above a since-lowered ceiling
          // would otherwise make the browser refuse to submit the whole form.
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {!view.canManage && (
            <p className="text-sm text-muted-foreground" data-testid="flow-limits-readonly">
              {view.level === 'org' && partnerLevel === false ? t('limits.orgScopeReadOnly') : t('limits.readOnly')}
            </p>
          )}
          {FLOW_LIMIT_KEYS.map((key) => {
            const stored = view.stored[key];
            const ceiling = view.limits.partnerCeiling?.[key];
            const inheritedValue = view.level === 'org' ? (ceiling ?? view.defaults[key]) : view.defaults[key];
            // An org inherits the partner's effective value; the org view does not
            // carry the partner's stored value, so a partner value equal to the
            // platform default reads as the default (same number either way).
            const inheritedSource = view.level === 'org' && inheritedValue !== view.defaults[key] ? 'partner' : 'default';
            const aboveCeiling = view.level === 'org' && stored !== null && ceiling !== undefined && stored > ceiling;
            const inputId = inputIdOf(key);
            const inherits = drafts[key].trim() === '';
            const describedBy = [
              'help',
              inherits && 'inherited',
              view.level === 'org' && ceiling !== undefined && 'ceiling',
              aboveCeiling && 'above',
              errors[key] && 'error',
            ].filter(Boolean).map((part) => `${inputId}-${part}`).join(' ');
            return (
              <div key={key} className="space-y-1">
                <label htmlFor={inputId} className="text-sm font-medium">{t(/* i18n-dynamic */ `limits.fields.${key}.label`)}</label>
                <p id={`${inputId}-help`} className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ `limits.fields.${key}.help`)}</p>
                <input
                  id={inputId}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={view.level === 'org' && ceiling !== undefined ? ceiling : view.ceilings[key]}
                  className="w-48 rounded border bg-background px-2 py-1.5 text-sm"
                  placeholder={t('limits.placeholder')}
                  disabled={!view.canManage}
                  // Not `disabled` while it is saved: Enter in the field would drop the focus.
                  readOnly={saving}
                  value={drafts[key]}
                  onChange={(e) => {
                    setDrafts({ ...drafts, [key]: e.target.value });
                    setServerErrors((prev) => {
                      const { [key]: _dropped, ...rest } = prev;
                      return rest;
                    });
                  }}
                  aria-invalid={errors[key] ? true : undefined}
                  aria-describedby={describedBy}
                  data-testid={`flow-limit-input-${key}`}
                />
                {inherits && (
                  <p id={`${inputId}-inherited`} className="text-xs text-muted-foreground" data-testid={`flow-limit-inherited-${key}`}>
                    {t('limits.inherited', {
                      value: fmt(inheritedValue),
                      source: t(/* i18n-dynamic */ `limits.source.${inheritedSource}`),
                    })}
                  </p>
                )}
                {view.level === 'org' && ceiling !== undefined && (
                  <p id={`${inputId}-ceiling`} className="text-xs text-muted-foreground" data-testid={`flow-limit-ceiling-${key}`}>
                    {t('limits.ceilingNote', { value: fmt(ceiling) })}
                  </p>
                )}
                {aboveCeiling && (
                  <p id={`${inputId}-above`} className="text-xs text-amber-700 dark:text-amber-400" data-testid={`flow-limit-above-${key}`}>
                    {t('limits.aboveCeiling', { value: fmt(stored) })}
                  </p>
                )}
                {errors[key] && (
                  <p id={`${inputId}-error`} role="alert" className="text-xs text-destructive" data-testid={`flow-limit-error-${key}`}>{errors[key]}</p>
                )}
              </div>
            );
          })}
          {view.canManage && (
            <button
              ref={saveRef}
              type="submit"
              className="rounded bg-primary px-4 py-1.5 text-sm text-primary-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              // Stays on with a wrong limit: a press leads to it.
              aria-disabled={saving || !dirty || undefined}
              data-testid="flow-limits-save"
            >
              {saving ? t('limits.saving') : t('limits.save')}
            </button>
          )}
        </form>
      )}
      </StateRegion>
      {leaveViewDialog}
    </div>
  );
}
