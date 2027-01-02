// Owner: W02e (framework view picker). The publisher chooses which frameworks the public page maps its
// controls to. CIS v8 is gated by the deployment (BREEZE_TRUST_CIS_FRAMEWORK_VIEW, surfaced here as
// `available: false`); the partner's country can suggest one. null on the page = inherit.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FRAMEWORK_META, TRUST_FRAMEWORKS, type TrustFramework } from '@breeze/shared';
import { getTrustPage, updateTrustPage, type TrustPageDraft, type TrustSectionProps } from '@/lib/api/trustPage';
import { handleActionError, runAction } from '@/lib/runAction';
import { TrustConflictChoice, TrustTakenOver, useSaveOutcomeToast } from './TrustDraftNotices';
import { changedFields, isStaleRevision, openConflicts, quietWhenStale, saveTrustDraft, useTrustDraft, type SameField } from './trustDraft';

/** The page's own view, saved as a whole; null = inherit, and the inherited one is resolved by the server. */
interface FrameworkValues { view: TrustFramework[] | null }
const inOrder = (view: TrustFramework[]) => TRUST_FRAMEWORKS.filter((fw) => view.includes(fw));
const sameView: SameField<FrameworkValues> = (_key, a, b) =>
  JSON.stringify(a.view && inOrder(a.view)) === JSON.stringify(b.view && inOrder(b.view));

export default function TrustFrameworksSection({ orgId, orgFetch, state, canWrite, onReload }: TrustSectionProps) {
  const { t } = useTranslation('organizations');
  const tr = useCallback(
    (key: string, vars?: Record<string, unknown>) => t(/* i18n-dynamic */ `orgRecord.trust.frameworks.${key}`, vars ?? {}),
    [t],
  );
  const { t: tc } = useTranslation('trustCenter');
  const page = state.page;
  const draft = useTrustDraft<FrameworkValues>(sameView, () => ({ values: { view: page.frameworkView }, revision: page.publicationRevision }));
  useEffect(() => { draft.merge({ view: page.frameworkView }, page.publicationRevision); }, [draft, page]);
  const current = draft.get()!;
  const inherited = state.effective.values.frameworkView;
  const selection = current.values.view ?? inherited;
  const changed = changedFields(current, sameView).length > 0;
  const conflict = openConflicts(current, sameView).length > 0;
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [askedBySave, setAskedBySave] = useState(false);
  const tellOutcome = useSaveOutcomeToast(tr('title'));
  const list = useRef<HTMLUListElement>(null);
  const inheriting = page.frameworkView === null;
  const source = state.effective.sources.frameworkView;
  const options = TRUST_FRAMEWORKS.map((fw) => state.frameworkOptions.find((o) => o.framework === fw) ?? { framework: fw, available: fw !== 'cis_v8', suggested: false });
  const isAvailable = (fw: TrustFramework) => options.find((o) => o.framework === fw)?.available === true;

  const toggle = (fw: TrustFramework) => draft.edit(({ view }) => {
    const prev = view ?? inherited;
    return { view: prev.includes(fw) ? prev.filter((f) => f !== fw) : [...prev, fw] };
  });

  const start = () => {
    if (!canWrite || saving.current) return false;
    saving.current = true;
    setBusy(true);
    setAskedBySave(false);
    return true;
  };
  const stop = () => { saving.current = false; setBusy(false); };

  const save = async () => {
    if (!changed || conflict || !start()) return;
    try {
      const outcome = await saveTrustDraft<FrameworkValues>({
        draft,
        same: sameView,
        keys: ['view'],
        send: async (sent, expectedRevision) => {
          const saved = await runAction({
            request: () => updateTrustPage(orgFetch, orgId, { frameworkView: sent.view ? inOrder(sent.view).filter(isAvailable) : null, expectedRevision }),
            parseSuccess: (d) => (d as { data?: { page?: TrustPageDraft } } | null)?.data?.page,
            successMessage: tr('saved'),
            errorFallback: tr('saveFailed'),
            suppressErrorToast: quietWhenStale,
          });
          return saved ? { values: { view: saved.frameworkView }, revision: saved.publicationRevision } : null;
        },
        reread: async () => {
          const fresh = (await getTrustPage(orgFetch, orgId)).page;
          return { values: { view: fresh.frameworkView }, revision: fresh.publicationRevision };
        },
      });
      if (outcome === 'conflict') setAskedBySave(true);
      tellOutcome(outcome, tr('saved'));
      if (outcome !== 'unread') await onReload();
    } catch (err) {
      handleActionError(err, tr('saveFailed'));
    } finally {
      stop();
    }
  };

  /** Back to inheriting; unsaved ticks go with the page's own view. */
  const useDefault = async () => {
    if (!start()) return;
    try {
      await runAction({
        request: () => updateTrustPage(orgFetch, orgId, { frameworkView: null, expectedRevision: current.revision }),
        successMessage: tr('saved'),
        errorFallback: tr('saveFailed'),
        friendly: (code) => (code === 'REVISION_MISMATCH' ? tc('conflict.pageChanged') : undefined),
      });
      draft.clearTakenOver();
      draft.edit({ view: null });
      await onReload();
    } catch (err) {
      handleActionError(err, tr('saveFailed'));
      if (isStaleRevision(err)) await onReload();
    } finally {
      stop();
    }
  };

  /** After the choice its box is gone: the focus goes on to the first checkbox. */
  const choose = (take: 'useSaved' | 'keepMine') => {
    draft[take]('view');
    list.current?.querySelector<HTMLInputElement>('input:not(:disabled)')?.focus();
  };
  const describe = (view: TrustFramework[] | null) => (view === null
    ? tr('useDefault')
    : inOrder(view).map((fw) => FRAMEWORK_META[fw].name).join('\n') || tc('conflict.empty'));

  return (
    <section className="space-y-4 rounded-lg border bg-card p-4" data-testid="trust-frameworks-section">
      <h3 className="text-base font-semibold">{tr('title')}</h3>
      <p className="text-sm text-muted-foreground">{tr('description')}</p>
      <p className="text-xs text-muted-foreground" data-testid="trust-frameworks-source">{tr(`source.${source}`)}</p>

      <TrustTakenOver fields={current.takenOver.map(() => tr('title'))} testId="trust-frameworks-taken-over" />
      {conflict && (
        <TrustConflictChoice
          field={tr('title')}
          saved={describe(current.base.view)}
          own={describe(current.values.view)}
          onUseSaved={() => choose('useSaved')}
          onKeepMine={() => choose('keepMine')}
          disabled={!canWrite || busy}
          focus={askedBySave}
          testId="trust-frameworks-conflict"
        />
      )}

      <ul ref={list} className="space-y-2">
        {options.map((o) => (
          <li key={o.framework} className="flex flex-wrap items-center gap-2 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={selection.includes(o.framework) && o.available}
                disabled={!canWrite || !o.available}
                onChange={() => toggle(o.framework)}
                data-testid={`trust-frameworks-option-${o.framework}`}
              />
              <span>{FRAMEWORK_META[o.framework].name}</span>
            </label>
            {o.suggested && (
              <span className="rounded-full border px-2 py-0.5 text-xs" data-testid={`trust-frameworks-suggested-${o.framework}`}>
                {tr('suggested')}
              </span>
            )}
            {!o.available && o.framework === 'cis_v8' && (
              <span className="text-xs text-muted-foreground" data-testid="trust-frameworks-cis-hint">{tr('cisLocked')}</span>
            )}
          </li>
        ))}
      </ul>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-60"
          disabled={!canWrite || busy || !changed || conflict}
          onClick={() => void save()}
          data-testid="trust-frameworks-save"
        >
          {tr('save')}
        </button>
        <button
          type="button"
          className="rounded-md border px-3 py-2 text-sm disabled:opacity-60"
          disabled={!canWrite || busy || inheriting}
          onClick={() => void useDefault()}
          data-testid="trust-frameworks-use-default"
        >
          {tr('useDefault')}
        </button>
      </div>
    </section>
  );
}
