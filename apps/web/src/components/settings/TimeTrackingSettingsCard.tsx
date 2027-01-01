import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import PermissionFieldset, { useMayChange } from './PermissionFieldset';
import { runAction, handleActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { useUnsavedForm } from './unsavedForms';

/**
 * W06 (#3900) — Settings → Ticketing → Time Tracking.
 *
 * Partner-wide and OFF by default: with the flag off the API returns
 * `{ enabled:false, suggestions: [] }` and the whole feature is invisible.
 *
 * Bounds mirror the API schema (`partnerSettingsSchema.timeTracking`) exactly —
 * minSessionSeconds 30–3600, mergeGapMinutes 0–120. They are checked here so a
 * typo is a message next to the field rather than a round-trip 400, but the
 * server remains authoritative.
 */
const MIN_SESSION_MIN = 30;
const MIN_SESSION_MAX = 3600;
const MERGE_GAP_MIN = 0;
const MERGE_GAP_MAX = 120;

const DEFAULTS = { enabled: false, minSessionSeconds: 120, mergeGapMinutes: 10 };

// #4186 — arrival suggestions. Bounds mirror SITE_RADIUS_MIN_M / SITE_RADIUS_MAX_M /
// LOCATION_DEFAULT_RADIUS_M in @breeze/shared (the server stays authoritative).
const RADIUS_MIN = 50;
const RADIUS_MAX = 1000;
const LOCATION_DEFAULTS = { enabled: false, defaultRadiusM: 150 };

// Customer work approval policy (#8196). Bounds mirror the API schema.
const TTL_MIN = 1;
const TTL_MAX = 720;
type ApprovalSource = 'org' | 'partner' | 'default';
type ApprovalDraft = {
  enabled: boolean;
  budgetTrigger: boolean;
  afterHoursTrigger: boolean;
  enforcement: 'soft' | 'hard';
  requestTtlHours: string;
};
type ApprovalSources = Record<keyof ApprovalDraft, ApprovalSource>;
const APPROVAL_DEFAULTS: ApprovalDraft = {
  enabled: false,
  budgetTrigger: true,
  afterHoursTrigger: true,
  enforcement: 'soft',
  requestTtlHours: '72',
};
const APPROVAL_DEFAULT_SOURCES: ApprovalSources = {
  enabled: 'default',
  budgetTrigger: 'default',
  afterHoursTrigger: 'default',
  enforcement: 'default',
  requestTtlHours: 'default',
};

function readApproval(data: unknown): { draft: ApprovalDraft; sources: ApprovalSources } {
  const rec = data && typeof data === 'object' ? (data as Record<string, { value?: unknown; source?: unknown } | undefined>) : {};
  const draft: ApprovalDraft = { ...APPROVAL_DEFAULTS };
  const sources: ApprovalSources = { ...APPROVAL_DEFAULT_SOURCES };
  (Object.keys(draft) as (keyof ApprovalDraft)[]).forEach((key) => {
    const field = rec[key];
    if (!field || field.value === undefined || field.value === null) return;
    (draft as Record<string, unknown>)[key] = key === 'requestTtlHours' ? String(field.value) : field.value;
    if (field.source === 'org' || field.source === 'partner' || field.source === 'default') {
      sources[key] = field.source;
    }
  });
  return { draft, sources };
}

/** A whole number from `min` to `max`. */
const inRange = (text: string, min: number, max: number) => {
  const value = Number(text);
  return Number.isInteger(value) && value >= min && value <= max;
};

/** Why a field was refused, under it. The field itself points here with `aria-describedby`. */
function FieldProblem({ field, problem }: { field: string; problem: string | undefined }) {
  if (!problem) return null;
  return <p id={`${field}-error`} role="alert" className="mt-1 max-w-xs text-sm text-destructive" data-testid={`${field}-error`}>{problem}</p>;
}

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

function readBlock(settings: unknown): typeof DEFAULTS {
  const rec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const block = rec(rec(rec(settings).timeTracking).sessionSuggestions);
  const int = (v: unknown, fallback: number) =>
    typeof v === 'number' && Number.isInteger(v) ? v : fallback;
  return {
    // #3608: only an explicit `true` is on — and a stored `false` is a decision,
    // so it renders as off rather than as "unset". Same rule the API's
    // parseSessionSuggestionSettings applies.
    enabled: block.enabled === true,
    minSessionSeconds: int(block.minSessionSeconds, DEFAULTS.minSessionSeconds),
    mergeGapMinutes: int(block.mergeGapMinutes, DEFAULTS.mergeGapMinutes),
  };
}

function readLocationBlock(settings: unknown): typeof LOCATION_DEFAULTS {
  const rec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const block = rec(rec(rec(settings).timeTracking).locationSuggestions);
  const radius = block.defaultRadiusM;
  return {
    // Same rule as the API parser: only an explicit `true` is on.
    enabled: block.enabled === true,
    defaultRadiusM:
      typeof radius === 'number' && Number.isInteger(radius) && radius >= RADIUS_MIN && radius <= RADIUS_MAX
        ? radius
        : LOCATION_DEFAULTS.defaultRadiusM,
  };
}

export default function TimeTrackingSettingsCard() {
  const { t } = useTranslation('settings');
  const [enabled, setEnabled] = useState(DEFAULTS.enabled);
  const [minSession, setMinSession] = useState(String(DEFAULTS.minSessionSeconds));
  const [mergeGap, setMergeGap] = useState(String(DEFAULTS.mergeGapMinutes));
  const [locationEnabled, setLocationEnabled] = useState(LOCATION_DEFAULTS.enabled);
  const [radius, setRadius] = useState(String(LOCATION_DEFAULTS.defaultRadiusM));
  const [loading, setLoading] = useState(true);
  // A failed initial read leaves defaults in the form; Save would then PATCH
  // those defaults over the stored settings, so Save stays disabled instead.
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  // Customer approval policy: PATCHing it needs partner-wide rights, so without
  // them the section renders read-only instead of letting Save 403.
  const mayChange = useMayChange('organizations', 'write', { partnerWide: true });
  const [approval, setApproval] = useState<ApprovalDraft>(APPROVAL_DEFAULTS);
  const [approvalBase, setApprovalBase] = useState<ApprovalDraft>(APPROVAL_DEFAULTS);
  const [approvalSources, setApprovalSources] = useState<ApprovalSources>(APPROVAL_DEFAULT_SOURCES);
  const [approvalLoaded, setApprovalLoaded] = useState(false);
  const [approvalLoadFailed, setApprovalLoadFailed] = useState(false);
  // Set by a refused Save; each field then clears its own reason as it is corrected.
  const [showInvalid, setShowInvalid] = useState(false);
  const form = JSON.stringify([enabled, minSession, mergeGap, locationEnabled, radius]);
  const [savedForm, setSavedForm] = useState(form);
  useUnsavedForm(form !== savedForm || JSON.stringify(approval) !== JSON.stringify(approvalBase));

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetchWithAuth('/orgs/partners/me');
        if (res.ok) {
          // The endpoint returns the partner row itself, with no { data } envelope.
          const body = (await res.json()) as { settings?: unknown };
          const block = readBlock(body.settings);
          if (!cancelled) {
            setEnabled(block.enabled);
            setMinSession(String(block.minSessionSeconds));
            setMergeGap(String(block.mergeGapMinutes));
            const loc = readLocationBlock(body.settings);
            setLocationEnabled(loc.enabled);
            setRadius(String(loc.defaultRadiusM));
            setSavedForm(JSON.stringify([
              block.enabled, String(block.minSessionSeconds), String(block.mergeGapMinutes),
              loc.enabled, String(loc.defaultRadiusM),
            ]));
          }
        } else if (!cancelled) {
          setLoadFailed(true);
        }
      } catch {
        if (!cancelled) setLoadFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    void (async () => {
      try {
        const res = await fetchWithAuth('/ticketing/approval-settings');
        if (!res.ok) throw new Error(`approval settings load failed: ${res.status}`);
        const body = (await res.json()) as { data?: unknown };
        if (cancelled) return;
        const { draft, sources } = readApproval(body.data);
        setApproval(draft);
        setApprovalBase(draft);
        setApprovalSources(sources);
        setApprovalLoaded(true);
      } catch (err) {
        console.warn('[TimeTrackingSettingsCard] approval settings load failed', err);
        if (!cancelled) setApprovalLoadFailed(true);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const radiusValid = inRange(radius, RADIUS_MIN, RADIUS_MAX);
  /** What keeps the form from being saved, in the order of the fields. The key is the id of the field. */
  const problems: Record<string, string> = {
    ...(!inRange(minSession, MIN_SESSION_MIN, MIN_SESSION_MAX) && { 'time-suggestions-min-session': t('timeTrackingSettingsCard.minSessionRange', { min: MIN_SESSION_MIN, max: MIN_SESSION_MAX }) }),
    ...(!inRange(mergeGap, MERGE_GAP_MIN, MERGE_GAP_MAX) && { 'time-suggestions-merge-gap': t('timeTrackingSettingsCard.mergeGapRange', { min: MERGE_GAP_MIN, max: MERGE_GAP_MAX }) }),
    // The radius is only editable (and only validated) while the feature is on;
    // when off we still send the stored/default value so it is never lost.
    ...(locationEnabled && !radiusValid && { 'location-suggestions-radius': t('timeTrackingSettingsCard.radiusRange', { min: RADIUS_MIN, max: RADIUS_MAX }) }),
    // Only a changed value is sent, so only that is looked at.
    ...(approvalLoaded && mayChange && approval.requestTtlHours !== approvalBase.requestTtlHours && !inRange(approval.requestTtlHours, TTL_MIN, TTL_MAX)
      && { 'approval-ttl': t('timeTrackingSettingsCard.approval.ttlRange', { min: TTL_MIN, max: TTL_MAX }) }),
  };
  const shown = (field: string): string | undefined => (showInvalid ? problems[field] : undefined);
  const invalidProps = (field: string) => (shown(field) ? { 'aria-invalid': true, 'aria-describedby': `${field}-error` } : {});
  const firstProblem = Object.keys(problems)[0];

  const save = useCallback(async () => {
    if (loadFailed || saving) return;
    if (firstProblem) {
      setShowInvalid(true);
      document.getElementById(firstProblem)?.focus();
      return;
    }
    setShowInvalid(false);
    const minSessionSeconds = Number(minSession);
    const mergeGapMinutes = Number(mergeGap);
    const locationRadius = radiusValid ? Number(radius) : LOCATION_DEFAULTS.defaultRadiusM;
    // Only fields that actually changed go to the approval endpoint.
    const approvalPatch: Record<string, unknown> = {};
    if (approvalLoaded && mayChange) {
      if (approval.enabled !== approvalBase.enabled) approvalPatch.enabled = approval.enabled;
      if (approval.budgetTrigger !== approvalBase.budgetTrigger) approvalPatch.budgetTrigger = approval.budgetTrigger;
      if (approval.afterHoursTrigger !== approvalBase.afterHoursTrigger) approvalPatch.afterHoursTrigger = approval.afterHoursTrigger;
      if (approval.enforcement !== approvalBase.enforcement) approvalPatch.enforcement = approval.enforcement;
      if (approval.requestTtlHours !== approvalBase.requestTtlHours) {
        approvalPatch.requestTtlHours = Number(approval.requestTtlHours);
      }
    }
    const hasApprovalPatch = Object.keys(approvalPatch).length > 0;
    setSaving(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth('/orgs/partners/me', {
            method: 'PATCH',
            // The COMPLETE sessionSuggestions and locationSuggestions objects
            // (one page Save for the card). PATCH deep-merges `timeTracking`
            // one level but replaces each block wholesale, so an omitted
            // field would be destroyed.
            body: JSON.stringify({
              settings: {
                timeTracking: {
                  sessionSuggestions: { enabled, minSessionSeconds, mergeGapMinutes },
                  locationSuggestions: { enabled: locationEnabled, defaultRadiusM: locationRadius },
                },
              },
            }),
          }),
        errorFallback: t('timeTrackingSettingsCard.saveFailed'),
        // With an approval patch pending, toast once after BOTH succeed.
        successMessage: hasApprovalPatch ? undefined : t('timeTrackingSettingsCard.saved'),
        onUnauthorized: UNAUTHORIZED,
      });
      setSavedForm(form);
      if (hasApprovalPatch) {
        const res = await runAction<{ data?: unknown }>({
          request: () =>
            fetchWithAuth('/ticketing/approval-settings', {
              method: 'PATCH',
              body: JSON.stringify(approvalPatch),
            }),
          errorFallback: t('timeTrackingSettingsCard.savedApprovalFailed'),
          successMessage: t('timeTrackingSettingsCard.saved'),
          onUnauthorized: UNAUTHORIZED,
        });
        const { draft, sources } = readApproval(res?.data);
        // What was changed while it was sent stays, and stays unsaved.
        setApproval((now) => Object.fromEntries((Object.keys(draft) as (keyof ApprovalDraft)[])
          .map((key) => [key, now[key] === approval[key] ? draft[key] : now[key]])) as ApprovalDraft);
        setApprovalBase(draft);
        setApprovalSources(sources);
      }
    } catch (err) {
      handleActionError(err, t('timeTrackingSettingsCard.saveFailed'));
    } finally {
      setSaving(false);
    }
  }, [form, enabled, minSession, mergeGap, locationEnabled, radius, radiusValid, firstProblem, loadFailed, saving, approval, approvalBase, approvalLoaded, mayChange, t]);

  const approvalDisabled = !approvalLoaded || !mayChange;
  const sourceBadge = (field: keyof ApprovalDraft, testId: string) => (
    <span
      className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground"
      data-testid={`${testId}-source`}
    >
      {approvalSources[field] === 'org'
        ? t('timeTrackingSettingsCard.approval.source.org')
        : approvalSources[field] === 'partner'
          ? t('timeTrackingSettingsCard.approval.source.partner')
          : t('timeTrackingSettingsCard.approval.source.default')}
    </span>
  );

  return (
    <div className="rounded-lg border p-4" data-testid="time-tracking-settings-card">
      <h3 className="text-sm font-medium">{t('timeTrackingSettingsCard.heading')}</h3>
      <p className="mt-1 text-sm text-muted-foreground">{t('timeTrackingSettingsCard.subheading')}</p>

      {loadFailed && (
        <p className="mt-3 text-sm text-destructive" role="alert" data-testid="time-suggestions-load-error">
          {t('timeTrackingSettingsCard.loadFailed')}
        </p>
      )}

      <PermissionFieldset allowed={mayChange} className="mt-4">
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          data-testid="time-suggestions-enabled"
          checked={enabled}
          disabled={loading}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        {t('timeTrackingSettingsCard.enabledLabel')}
      </label>

      <div className="mt-3 flex flex-wrap gap-4">
        <div>
        <label className="flex flex-col gap-1 text-sm">
          {t('timeTrackingSettingsCard.minSessionLabel')}
          <input
            type="number"
            id="time-suggestions-min-session"
            data-testid="time-suggestions-min-session"
            {...invalidProps('time-suggestions-min-session')}
            className="w-32 rounded-md border px-2 py-1"
            value={minSession}
            min={MIN_SESSION_MIN}
            max={MIN_SESSION_MAX}
            disabled={loading}
            onChange={(e) => setMinSession(e.target.value)}
          />
        </label>
        <FieldProblem field="time-suggestions-min-session" problem={shown('time-suggestions-min-session')} />
        </div>
        <div>
        <label className="flex flex-col gap-1 text-sm">
          {t('timeTrackingSettingsCard.mergeGapLabel')}
          <input
            type="number"
            id="time-suggestions-merge-gap"
            data-testid="time-suggestions-merge-gap"
            {...invalidProps('time-suggestions-merge-gap')}
            className="w-32 rounded-md border px-2 py-1"
            value={mergeGap}
            min={MERGE_GAP_MIN}
            max={MERGE_GAP_MAX}
            disabled={loading}
            onChange={(e) => setMergeGap(e.target.value)}
          />
        </label>
        <FieldProblem field="time-suggestions-merge-gap" problem={shown('time-suggestions-merge-gap')} />
        </div>
      </div>

      <div className="mt-6 border-t pt-4">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            data-testid="location-suggestions-enabled"
            checked={locationEnabled}
            disabled={loading}
            onChange={(e) => setLocationEnabled(e.target.checked)}
          />
          {t('timeTrackingSettingsCard.locationEnabledLabel')}
        </label>
        <p className="mt-1 text-sm text-muted-foreground">{t('timeTrackingSettingsCard.locationHelp')}</p>
        {locationEnabled && (
          <label className="mt-3 flex flex-col gap-1 text-sm">
            {t('timeTrackingSettingsCard.radiusLabel')}
            <input
              type="number"
              id="location-suggestions-radius"
              data-testid="location-suggestions-radius"
              {...invalidProps('location-suggestions-radius')}
              className="w-32 rounded-md border px-2 py-1"
              value={radius}
              min={RADIUS_MIN}
              max={RADIUS_MAX}
              disabled={loading}
              onChange={(e) => setRadius(e.target.value)}
            />
          </label>
        )}
        <FieldProblem field="location-suggestions-radius" problem={shown('location-suggestions-radius')} />
      </div>

      <div className="mt-6 border-t pt-4" data-testid="approval-section">
        <h4 className="text-sm font-medium">{t('timeTrackingSettingsCard.approval.heading')}</h4>
        <p className="mt-1 text-sm text-muted-foreground">{t('timeTrackingSettingsCard.approval.description')}</p>
        {approvalLoadFailed && (
          <p className="mt-2 text-sm text-destructive" role="alert" data-testid="approval-load-error">
            {t('timeTrackingSettingsCard.approval.loadFailed')}
          </p>
        )}
        <div className="mt-3 space-y-2">
          {([
            ['enabled', 'approval-enabled', t('timeTrackingSettingsCard.approval.enabledLabel')],
            ['budgetTrigger', 'approval-budget-trigger', t('timeTrackingSettingsCard.approval.budgetTriggerLabel')],
            ['afterHoursTrigger', 'approval-after-hours-trigger', t('timeTrackingSettingsCard.approval.afterHoursTriggerLabel')],
          ] as const).map(([field, testId, label]) => (
            <label key={field} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                data-testid={testId}
                checked={approval[field]}
                disabled={approvalDisabled}
                onChange={(e) => setApproval((prev) => ({ ...prev, [field]: e.target.checked }))}
              />
              {label}
              {sourceBadge(field, testId)}
            </label>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap gap-4">
          <label className="flex flex-col gap-1 text-sm">
            <span className="flex items-center gap-2">
              {t('timeTrackingSettingsCard.approval.enforcementLabel')}
              {sourceBadge('enforcement', 'approval-enforcement')}
            </span>
            <select
              data-testid="approval-enforcement"
              className="w-40 rounded-md border bg-background px-2 py-1"
              value={approval.enforcement}
              disabled={approvalDisabled}
              onChange={(e) => setApproval((prev) => ({ ...prev, enforcement: e.target.value === 'hard' ? 'hard' : 'soft' }))}
            >
              <option value="soft">{t('timeTrackingSettingsCard.approval.enforcementSoft')}</option>
              <option value="hard">{t('timeTrackingSettingsCard.approval.enforcementHard')}</option>
            </select>
          </label>
          <div>
          <label className="flex flex-col gap-1 text-sm">
            <span className="flex items-center gap-2">
              {t('timeTrackingSettingsCard.approval.ttlLabel')}
              {sourceBadge('requestTtlHours', 'approval-ttl')}
            </span>
            <input
              type="number"
              id="approval-ttl"
              data-testid="approval-ttl"
              {...invalidProps('approval-ttl')}
              className="w-32 rounded-md border px-2 py-1"
              value={approval.requestTtlHours}
              min={TTL_MIN}
              max={TTL_MAX}
              disabled={approvalDisabled}
              onChange={(e) => setApproval((prev) => ({ ...prev, requestTtlHours: e.target.value }))}
            />
          </label>
          <FieldProblem field="approval-ttl" problem={shown('approval-ttl')} />
          </div>
        </div>
      </div>

      <button
        type="button"
        data-testid="time-suggestions-save"
        className="mt-4 rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        // Not `disabled` while it is sent, which would drop the focus.
        aria-disabled={saving}
        disabled={loading || loadFailed}
        onClick={() => void save()}
      >
        {t('timeTrackingSettingsCard.save')}
      </button>
      </PermissionFieldset>
    </div>
  );
}
