import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { AiModelsSnapshotDto, AiOfferingDto, OfferingVerificationState } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { runAction, ActionError } from '../../../lib/runAction';
import { formatCurrency, formatNumber } from '../../../lib/i18n/format';
import { showToast } from '../../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import OfferingDrawer from './OfferingDrawer';
import { jobFingerprint, useJobPoll } from './useJobPoll';
import { useOpenAfterRead } from '../useOpenAfterRead';
import OrgNameList from './OrgNameList';
import { SortedList } from '../SortedList';
import ManualModelForm from './ManualModelForm';
import { ENABLE_BLOCKER_KEYS, SURFACE_LABEL_KEYS, registryFriendly } from './surfaceLabels';

type DefaultFor = AiOfferingDto['defaultFor'];

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const onUnauthorized = () => { void navigateTo('/login', { replace: true }); };

const rowKey = (o: AiOfferingDto) => o.id ?? `pm-${o.platformModelId}`;

function ratePair(rates: NonNullable<AiOfferingDto['rates']>, t: TFunction<'settings'>): string {
  return t('aiModels.models.ratePair', {
    input: formatCurrency(rates.inputCentsPerM / 100),
    output: formatCurrency(rates.outputCentsPerM / 100),
  });
}

/** Which features and organizations use a model; the organizations' names come from the snapshot's `orgOverrides`. */
function inUseSummary(inUse: DefaultFor, snapshot: AiModelsSnapshotDto, t: TFunction<'settings'>) {
  const surfaces = [...new Set(inUse.map((u) => u.surface))].map((s) => t(/* i18n-dynamic */ SURFACE_LABEL_KEYS[s]));
  const orgIds = new Set(inUse.flatMap((u) => (u.level === 'org' && u.orgId !== null ? [u.orgId] : [])));
  const names = new Map(snapshot.defaults.flatMap((d) => d.orgOverrides ?? []).map((org) => [org.id, org.name]));
  const orgs = [...names].filter(([id]) => orgIds.has(id)).map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  return { surfaces: surfaces.join(', '), orgCount: orgIds.size, orgs };
}

interface Group { key: string; name: string; offerings: AiOfferingDto[]; /** Set for a gateway connection the admin can add models to by hand. */ manualConnectionId: string | null }

const VERIFICATION_CLASS: Record<OfferingVerificationState, string> = {
  verified: 'bg-success/10 text-success',
  unverified: 'bg-muted text-muted-foreground',
  failed: 'bg-destructive/10 text-destructive',
  stale: 'bg-warning/10 text-warning',
  invalid: 'bg-warning/10 text-warning',
};

/** The list chip stays short; the model's Details view shows the saved reason in full (#14453). */
const CHIP_SUMMARY_MAX = 160;
function chipSummary(summary: string): string {
  const text = summary.replace('[responses_api_required]', '').replace(/\s+/g, ' ').trim();
  return text.length > CHIP_SUMMARY_MAX ? `${text.slice(0, CHIP_SUMMARY_MAX - 1)}…` : text;
}

function verificationLabel(v: NonNullable<AiOfferingDto['verification']>, t: TFunction<'settings'>): string {
  switch (v.state) {
    case 'verified': return t('aiModels.models.verification.verified');
    case 'unverified': return t('aiModels.models.verification.unverified');
    case 'failed': return v.summary
      ? t('aiModels.models.verification.failedWithSummary', { summary: chipSummary(v.summary) })
      : t('aiModels.models.verification.failed');
    case 'stale': return t('aiModels.models.verification.stale');
    case 'invalid': return t('aiModels.models.verification.invalid');
    default: {
      const unreachable: never = v.state;
      return String(unreachable);
    }
  }
}

/** Platform first (snapshot order), then each own connection; offerings of an unknown connection trail. */
function groupOfferings(snapshot: AiModelsSnapshotDto, fallbackName: string): Group[] {
  const groups: Group[] = snapshot.connections.map((c) => ({
    key: c.id ?? 'platform',
    name: c.name,
    offerings: snapshot.offerings.filter((o) => (o.connectionId ?? null) === c.id),
    // Env-managed endpoints are read-only; so is anything not live.
    manualConnectionId: c.id !== null && c.kind === 'openai_compatible' && c.managedBy !== 'env' ? c.id : null,
  }));
  const known = new Set(snapshot.connections.map((c) => c.id));
  const stray = snapshot.offerings.filter((o) => !known.has(o.connectionId ?? null));
  if (stray.length > 0) groups.push({ key: 'other', name: fallbackName, offerings: stray, manualConnectionId: null });
  return groups.filter((g) => g.offerings.length > 0 || g.manualConnectionId !== null);
}

export default function ModelsCard({
  snapshot,
  onChanged,
  onPoll,
  opening,
}: {
  snapshot: AiModelsSnapshotDto;
  /** Reads the snapshot again. `false`: it failed, which the page says. */
  onChanged: () => void | Promise<void | boolean>;
  /** Quiet re-read used while a queued job is pending (never replaces the tab with an error). Defaults to onChanged. */
  onPoll?: () => void | Promise<void>;
  /** What the tab's Retry goes through as well, so that a saved row waits for it. Its own without one. */
  opening?: ReturnType<typeof useOpenAfterRead>;
}) {
  const { t } = useTranslation('settings');
  const readAgain = async () => { await onChanged(); };
  const pollForJob = useJobPoll(jobFingerprint(snapshot), onPoll ?? readAgain);
  // By row. `sending`: no answer yet. `reading`: the switch still has the old position, so it is not free before the read ends.
  const [busy, setBusy] = useState<Record<string, 'sending' | 'reading'>>({});
  const [confirm, setConfirm] = useState<{ offering: AiOfferingDto; inUse: DefaultFor } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [addingManualTo, setAddingManualTo] = useState<string | null>(null);
  const own = useOpenAfterRead();
  const { savedThenRead, openAfterRead } = opening ?? own;
  const editing = editingId ? snapshot.offerings.find((o) => o.id === editingId) ?? null : null;
  const baseFriendly = registryFriendly(t);

  const sendEnable = async (o: AiOfferingDto, enabled: boolean, force: boolean) => {
    const key = rowKey(o);
    const isAsked = (c: typeof confirm) => c !== null && rowKey(c.offering) === key;
    setBusy((rows) => ({ ...rows, [key]: 'sending' }));
    try {
      await runAction({
        request: () => (o.id === null
          ? fetchWithAuth(`/ai/models/offerings/platform/${o.platformModelId}`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ enabled: true }) })
          : fetchWithAuth(`/ai/models/offerings/${o.id}/enabled`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(force ? { enabled, force: true } : { enabled }) })),
        // Spec §15 #1: the rate is shown at enable time.
        successMessage: enabled
          ? (o.rates
            ? t('aiModels.models.enabledAt', { name: o.displayName, rate: ratePair(o.rates, t) })
            : t('aiModels.models.enabled', { name: o.displayName }))
          : t('aiModels.models.disabled', { name: o.displayName }),
        errorFallback: t('aiModels.models.toggleFailed'),
        friendly: (code) => (code === 'offering_in_use' ? t('aiModels.models.inUseFriendly') : baseFriendly(code)),
        onUnauthorized,
      });
      setConfirm((c) => (isAsked(c) ? null : c));
      setBusy((rows) => ({ ...rows, [key]: 'reading' }));
      await savedThenRead(o.id, onChanged());
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (err instanceof ActionError && err.code === 'offering_in_use') {
        // The snapshot was stale: open the same confirm from the server's own list.
        const inUse = (err.body as { details?: { inUse?: DefaultFor } } | undefined)?.details?.inUse ?? [];
        // Not over a question about another model; the refusal had its message.
        setConfirm((c) => (c === null || isAsked(c) ? { offering: o, inUse } : c));
        // Read it again, quietly, so that the question can name the organizations in it.
        void (onPoll ?? onChanged)();
        return;
      }
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('aiModels.models.toggleFailed') });
      // other ActionErrors already toasted by runAction
    } finally {
      setBusy(({ [key]: _done, ...rows }) => rows);
    }
  };

  const onToggle = (o: AiOfferingDto, next: boolean) => {
    openAfterRead(null, () => {}); // a drawer that waits to open gives way to this
    if (!next && o.defaultFor.length > 0) { setConfirm({ offering: o, inUse: o.defaultFor }); return; }
    void sendEnable(o, next, false);
  };

  const groups = groupOfferings(snapshot, t('aiModels.models.otherGroup'));
  const asking = confirm !== null && busy[rowKey(confirm.offering)] === 'sending';
  const summary = confirm ? inUseSummary(confirm.inUse, snapshot, t) : null;

  return (
    <section data-testid="ai-models-card" className="space-y-3 rounded-md border p-4">
      <div className="space-y-1">
        <h3 className="text-sm font-semibold">{t('aiModels.models.title')}</h3>
        <p className="text-xs text-muted-foreground">{t('aiModels.models.subtitle')}</p>
      </div>

      {groups.length === 0 && <p className="text-sm text-muted-foreground">{t('aiModels.models.empty')}</p>}

      {groups.map((g) => (
        <div key={g.key} data-testid={`ai-models-group-${g.key}`} className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <h4 className="min-w-0 break-words text-xs font-semibold uppercase tracking-wide text-muted-foreground">{g.name}</h4>
            {g.manualConnectionId !== null && (
              <button type="button" data-testid={`ai-models-add-manual-${g.manualConnectionId}`}
                onClick={() => openAfterRead(null, () => setAddingManualTo(g.manualConnectionId))}
                className="shrink-0 rounded-md border px-3 py-1 text-xs font-medium transition-colors hover:bg-muted">
                {t('aiModels.models.manual.add')}
              </button>
            )}
          </div>
          {g.offerings.length === 0 && <p className="text-xs text-muted-foreground">{t('aiModels.models.manual.empty')}</p>}
          {g.offerings.length > 0 && <SortedList rows={g.offerings} testId={`ai-models-${g.key}`} inAddress={false} minRows={10}
            valueOf={{ name: (o) => o.displayName }} labels={{ name: t('common:labels.name') }}>
          {(rows) => <ul className="divide-y rounded-md border">
            {rows.map((o) => {
              const key = rowKey(o);
              const blocked = o.enableBlocker !== null && o.enableBlocker !== 'connection_unavailable';
              const switchDisabled = key in busy || (blocked && !o.enabled);
              return (
                <li key={key} data-testid={`ai-offering-row-${key}`} className="flex flex-wrap items-start justify-between gap-3 p-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 break-words text-sm font-medium">{o.displayName}</span>
                      {o.verification && (
                        <span data-testid={`ai-model-verification-${key}`} className={`min-w-0 break-words rounded-xl px-2 py-0.5 text-xs ${VERIFICATION_CLASS[o.verification.state]}`}>
                          {verificationLabel(o.verification, t)}
                        </span>
                      )}
                      {o.thinkingMode === 'unknown' && o.verification === null && (
                        <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">{t('aiModels.models.unverified')}</span>
                      )}
                      {o.lifecycle === 'missing' && (
                        <span className="rounded-full bg-warning/10 px-2 py-0.5 text-xs text-warning">{t('aiModels.models.lifecycle.missing')}</span>
                      )}
                      {o.lifecycle === 'retired' && (
                        <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-xs text-destructive">{t('aiModels.models.lifecycle.retired')}</span>
                      )}
                      {o.defaultFor.length > 0 && (
                        <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
                          {t('aiModels.models.defaultFor', { count: o.defaultFor.length })}
                        </span>
                      )}
                    </div>
                    <div data-testid={`ai-offering-price-${key}`} className="text-xs text-muted-foreground">
                      {o.contextTokens !== null && <span>{t('aiModels.models.context', { tokens: formatNumber(o.contextTokens) })} · </span>}
                      {o.rates ? <span>{ratePair(o.rates, t)}</span> : <span>{t('aiModels.models.noPrice')}</span>}
                      {o.fastRates && <span> · {t('aiModels.models.fastRate', { rate: ratePair(o.fastRates, t) })}</span>}
                    </div>
                    {o.enableBlocker !== null && (
                      <p id={`ai-offering-blocker-${key}`} data-testid={`ai-offering-blocker-${key}`} className={`text-xs ${blocked ? 'text-muted-foreground' : 'text-warning'}`}>
                        {o.enableBlocker === 'unpriced' && o.verification !== null
                          ? t('aiModels.models.setPriceToEnable')
                          : t(/* i18n-dynamic */ ENABLE_BLOCKER_KEYS[o.enableBlocker])}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      data-testid={`ai-offering-edit-${key}`}
                      disabled={o.id === null}
                      title={o.id === null ? t('aiModels.models.enableFirst') : undefined}
                      onClick={() => openAfterRead(o.id, () => setEditingId(o.id))}
                      className="rounded-md border px-3 py-1 text-xs font-medium transition-colors hover:bg-muted disabled:opacity-50"
                    >
                      {t('aiModels.models.details')}
                    </button>
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        role="switch"
                        data-testid={`ai-offering-enable-${key}`}
                        aria-label={t('aiModels.models.enableLabel', { name: o.displayName })}
                        checked={o.enabled}
                        // `disabled` would drop the focus that the question gives back.
                        aria-disabled={switchDisabled || undefined}
                        aria-describedby={blocked && !o.enabled ? `ai-offering-blocker-${key}` : undefined}
                        onChange={(e) => {
                          // Not every browser focuses a pressed checkbox, and the question gives back only a focus that was here.
                          e.target.focus();
                          if (!switchDisabled) onToggle(o, e.target.checked);
                        }}
                        className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                      />
                    </label>
                  </div>
                </li>
              );
            })}
          </ul>}
          </SortedList>}
        </div>
      ))}

      {editing && (
        <OfferingDrawer key={editing.id} offering={editing} offerings={snapshot.offerings}
          envManaged={snapshot.connections.some((c) => c.id !== null && c.id === editing.connectionId && c.managedBy === 'env')}
          onClose={() => setEditingId(null)} onSaved={() => savedThenRead(editing.id, onChanged())} onJobQueued={pollForJob} />
      )}

      {addingManualTo !== null && (
        <ManualModelForm connectionId={addingManualTo} onClose={() => setAddingManualTo(null)} onSaved={() => savedThenRead(null, onChanged())} />
      )}

      <ConfirmDialog
        open={confirm !== null}
        onClose={() => { if (!asking) setConfirm(null); }}
        onConfirm={() => { if (confirm) void sendEnable(confirm.offering, false, true); }}
        title={t('aiModels.models.disableTitle', { name: confirm?.offering.displayName ?? '' })}
        message={t('aiModels.models.disableMessage')}
        confirmLabel={t('aiModels.models.disableAnyway')}
        confirmTestId="ai-offering-disable-confirm-submit"
        dialogTestId="ai-offering-disable-confirm"
        isLoading={asking}
      >
        {summary && (
          <div data-testid="ai-offering-disable-confirm-surfaces" className="mt-2 space-y-1 text-sm">
            <p>{summary.surfaces}</p>
            {summary.orgCount > 0 && <p className="text-muted-foreground">{t('aiModels.models.orgOverrides', { count: summary.orgCount })}</p>}
            {summary.orgs.length > 0 && <OrgNameList orgs={summary.orgs} more={summary.orgCount - summary.orgs.length} />}
          </div>
        )}
      </ConfirmDialog>
    </section>
  );
}
