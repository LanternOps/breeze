import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  FRAMEWORK_META,
  TRUST_CONTROL_CATEGORY_ORDER,
  type TelemetryControlId,
  type TrustPageUpdateInput,
  type TrustSettingValues,
} from '@breeze/shared';
import StatusPill from '@/components/billing/shared/StatusPill';
import ReadFailed from '@/components/shared/ReadFailed';
import { StateRegion } from '@/components/shared/states/StateRegion';
import { showToast } from '@/components/shared/Toast';
import type { OrgFetch } from '@/components/organizations/record/orgRecordFetch';
import { getTrustPage, updateTrustPage, type TrustControlsState, type TrustPageDraft, type TrustPageState } from '@/lib/api/trustPage';
import { handleActionError, runAction } from '@/lib/runAction';
import { controlStatusPill } from './trustCenterPill';
import { useTrustControlCopy } from './trustControlCopy';
import { isStaleRevision, quietWhenStale } from './trustDraft';
import { InheritanceBadge, ResetToInheritedButton, resetToInherited, sourceAfterLocalEdit } from './trustInheritance';

type ControlValues = Pick<TrustSettingValues, 'showPercentages' | 'showDeviceCount' | 'showManagedBy' | 'searchIndexable' | 'hiddenControlIds'>;

type ToggleKey = 'showPercentages' | 'showDeviceCount' | 'showManagedBy' | 'searchIndexable';
const TOGGLES: ToggleKey[] = ['showPercentages', 'showDeviceCount', 'showManagedBy', 'searchIndexable'];

interface Props {
  orgId: string;
  orgFetch: OrgFetch;
  state: TrustPageState;
  /** Null: they could not be read. Undefined: nothing to say, the session ended. */
  controls: TrustControlsState | null | undefined;
  canWrite: boolean;
  onReload: () => Promise<void>;
  /** Reads the controls alone. */
  onReloadControls: () => Promise<void>;
}

function Switch({ checked, disabled, labelledBy, testId, onClick }: {
  checked: boolean; disabled: boolean; labelledBy: string; testId: string; onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      disabled={disabled}
      onClick={onClick}
      data-testid={testId}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition disabled:cursor-not-allowed disabled:opacity-50 ${checked ? 'bg-emerald-500/80' : 'bg-muted'}`}
    >
      <span
        aria-hidden="true"
        className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${checked ? 'translate-x-6' : 'translate-x-1'}`}
      />
    </button>
  );
}

export default function TrustControlsSection({ orgId, orgFetch, state, controls, canWrite, onReload, onReloadControls }: Props) {
  const { t, i18n } = useTranslation('organizations');
  const tr = useCallback(
    (key: string, vars?: Record<string, unknown>) => t(/* i18n-dynamic */ `orgRecord.trust.${key}`, vars ?? {}),
    [t],
  );
  const copy = useTrustControlCopy();
  const { t: tc } = useTranslation('trustCenter');
  // Optimistic overlay on top of the EFFECTIVE values (page → template → default: what publish would freeze).
  // Saves write explicit page values; "Reset to inherited" sends null so the value inherits again (W02g).
  const [pending, setPending] = useState<Partial<ControlValues>>({});
  // Our own saves the page props do not show yet (the reload is under way, or failed), with the revision they made.
  // `complete`: nothing but them lies between the shown page and that revision, so the next save may build on it.
  const [ahead, setAhead] = useState<{ revision: number; values: Partial<ControlValues>; complete: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const shownRevision = state.page.publicationRevision;
  const ownAhead = ahead && ahead.revision > shownRevision ? ahead : null;
  const baseRevision = ownAhead?.complete ? ownAhead.revision : shownRevision;
  const local: Partial<ControlValues> = { ...ownAhead?.values, ...pending };
  const values: ControlValues = { ...state.effective.values, ...local };
  const published = state.page.publishedAt !== null;
  const sourceOf = (key: keyof ControlValues) => sourceAfterLocalEdit(state.effective.sources[key], key in local);

  /** Is `key` on the re-read page still what the person saw when they switched it? */
  const unchangedElsewhere = (key: keyof ControlValues, fresh: TrustPageState) => {
    const seenOwn = ownAhead && key in ownAhead.values ? ownAhead.values[key] : state.page[key];
    const seen = { ...state.effective.values, ...ownAhead?.values }[key];
    return JSON.stringify([seenOwn, seen]) === JSON.stringify([fresh.page[key], fresh.effective.values[key]]);
  };

  /** One switch per request, with the revision the shown values come from: a list changed elsewhere is never replaced unseen. */
  const save = async (key: keyof ControlValues, value: ControlValues[keyof ControlValues] | null) => {
    if (!canWrite || saving.current) return;
    saving.current = true;
    setBusy(true);
    // No optimistic value for a reset: the inherited one is only known once the reload resolves it.
    if (value !== null) setPending({ [key]: value });
    const patch: TrustPageUpdateInput = value === null ? resetToInherited(key) : { [key]: value };
    const send = (expectedRevision: number) => runAction({
      request: () => updateTrustPage(orgFetch, orgId, { ...patch, expectedRevision }),
      parseSuccess: (d) => (d as { data?: { page?: TrustPageDraft } } | null)?.data?.page,
      errorFallback: tr('controls.saveFailed'),
      suppressErrorToast: quietWhenStale,
    });
    const setBack = async (message: string) => {
      setPending({});
      showToast({ type: 'error', message });
      await onReload();
    };
    try {
      let saved: TrustPageDraft | undefined;
      let retried = false;
      try {
        saved = await send(baseRevision);
      } catch (err) {
        if (!isStaleRevision(err)) throw err;
        const fresh = await getTrustPage(orgFetch, orgId).catch((readErr: unknown) => {
          console.error('[TrustControlsSection] re-read after a stale save failed', readErr);
          return null;
        });
        if (!fresh) return await setBack(tc('conflict.switchUnread'));
        if (!unchangedElsewhere(key, fresh)) return await setBack(tc('conflict.switchSetBack'));
        // Something else on the page changed, not this value: the switch stands.
        retried = true;
        saved = await send(fresh.page.publicationRevision);
      }
      // After a retry the other shown values can be old: the switch shows what was saved, but the next one is checked
      // against the server again. After a reset the inherited value is not known here, so nothing moves ahead.
      if (saved && value !== null) {
        setAhead({ revision: saved.publicationRevision, values: { ...ownAhead?.values, [key]: value }, complete: !retried && saved.publicationRevision === baseRevision + 1 });
      }
      // Refresh so publicationRevision is current before the next publish.
      await onReload();
    } catch (err) {
      if (isStaleRevision(err)) {
        await setBack(tc('conflict.switchChangedAgain'));
      } else {
        handleActionError(err, tr('controls.saveFailed'));
      }
    } finally {
      setPending({});
      saving.current = false;
      setBusy(false);
    }
  };

  const toggleControl = (id: TelemetryControlId) => {
    const hidden = values.hiddenControlIds;
    const next = hidden.includes(id) ? hidden.filter((h) => h !== id) : [...hidden, id];
    void save('hiddenControlIds', next);
  };
  const toggleFlag = (key: ToggleKey) => void save(key, !values[key]);
  const reset = (key: keyof ControlValues) => void save(key, null);

  const grouped = useMemo(() => {
    if (!controls) return [];
    const assessments = new Map(controls.assessments.map((a) => [a.id, a]));
    return TRUST_CONTROL_CATEGORY_ORDER.map((category) => ({
      category,
      rows: controls.catalog
        .filter((c) => c.category === category)
        .sort((a, b) => a.insurerRank - b.insurerRank)
        .map((def) => ({ def, assessment: assessments.get(def.id) })),
    })).filter((g) => g.rows.length > 0);
  }, [controls]);

  return (
    <section className="space-y-4 rounded-lg border bg-card p-4" data-testid="trust-controls-section">
      <h3 className="text-base font-semibold">{tr('sections.controlsHeading')}</h3>
      {published && (
        <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm" data-testid="trust-controls-published-banner">
          {tr('controls.republishBanner')}
        </p>
      )}

      <div className="grid gap-2 sm:grid-cols-2">
        {TOGGLES.map((key) => (
          <div key={key} className="flex items-start justify-between gap-3 rounded-md border p-3">
            <div className="min-w-0 space-y-1">
              <div id={`trust-toggle-${key}-label`} className="text-sm">
                <div className="font-medium">{tr(`controls.toggles.${key}.label`)}</div>
                <div className="text-xs text-muted-foreground">{tr(`controls.toggles.${key}.description`)}</div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <InheritanceBadge source={sourceOf(key)} testId={`trust-inheritance-${key}`} />
                <ResetToInheritedButton source={sourceOf(key)} disabled={!canWrite || busy} onReset={() => reset(key)} testId={`trust-reset-${key}`} />
              </div>
            </div>
            <Switch
              checked={values[key]}
              disabled={!canWrite || busy}
              labelledBy={`trust-toggle-${key}-label`}
              testId={`trust-toggle-${key}`}
              onClick={() => toggleFlag(key)}
            />
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2" data-testid="trust-controls-hidden-source">
        <InheritanceBadge source={sourceOf('hiddenControlIds')} testId="trust-inheritance-hiddenControlIds" />
        <ResetToInheritedButton source={sourceOf('hiddenControlIds')} disabled={!canWrite || busy} onReset={() => reset('hiddenControlIds')} testId="trust-reset-hiddenControlIds" />
      </div>

      <StateRegion label={tr('sections.controlsHeading')} className="space-y-4">
      {controls === null ? (
        <ReadFailed
          message={tr('controls.unavailable')}
          onRetry={onReloadControls}
          testId="trust-controls-unavailable"
          retryTestId="trust-controls-retry"
        />
      ) : (
        grouped.map(({ category, rows }) => (
          <div key={category} data-testid={`trust-controls-group-${category}`}>
            <h4 className="mb-2 text-sm font-semibold">{copy.categoryLabel(category)}</h4>
            <ul className="divide-y rounded-md border">
              {rows.map(({ def, assessment }) => {
                const shown = !values.hiddenControlIds.includes(def.id);
                const pill = assessment ? controlStatusPill(assessment.status, i18n.resolvedLanguage ?? i18n.language) : null;
                return (
                  <li key={def.id} className="flex items-start justify-between gap-3 p-3" data-testid={`trust-control-row-${def.id}`}>
                    <div className="min-w-0 space-y-1">
                      <div id={`trust-control-${def.id}-label`} className="text-sm font-medium">{copy.controlTitle(def.id)}</div>
                      <div className="text-xs text-muted-foreground">{copy.controlDescription(def.id)}</div>
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        {pill && <StatusPill role={pill.role} label={pill.label} testId={`trust-control-pill-${def.id}`} />}
                        {assessment && (
                          <span className="text-muted-foreground">
                            {assessment.percent !== null ? `${assessment.percent}% · ` : ''}
                            {tr('controls.assessedCount', { assessed: assessment.assessed, eligible: assessment.eligible })}
                          </span>
                        )}
                        {def.frameworkRefs.map((ref) => (
                          <span key={`${ref.framework}:${ref.ref}`} className="rounded border px-1.5 py-0.5 text-muted-foreground">
                            {FRAMEWORK_META[ref.framework].shortName} {ref.ref}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 text-xs">
                      <span aria-hidden="true">{shown ? tr('controls.shown') : tr('controls.hidden')}</span>
                      <Switch
                        checked={shown}
                        disabled={!canWrite || busy}
                        labelledBy={`trust-control-${def.id}-label`}
                        testId={`trust-control-switch-${def.id}`}
                        onClick={() => toggleControl(def.id)}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        ))
      )}
      </StateRegion>
    </section>
  );
}
