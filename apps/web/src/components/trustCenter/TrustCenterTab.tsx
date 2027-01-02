import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  getTrustControls, getTrustPage, type TrustControlsState, type TrustPageDraft, type TrustPageState, type TrustSectionProps,
} from '@/lib/api/trustPage';
import ReadFailed from '@/components/shared/ReadFailed';
import { ErrorState, LoadingState, StateRegion } from '@/components/shared/states';
import { isSessionEnded } from '@/lib/httpError';
import { usePermissions } from '@/lib/permissions';
import { useLatest, type OrgFetch } from '@/components/organizations/record/orgRecordFetch';
import TrustAccessSection from './TrustAccessSection';
import TrustBadgeSnippet from './TrustBadgeSnippet';
import TrustContentSection from './TrustContentSection';
import TrustControlsSection from './TrustControlsSection';
import TrustDeclarationsSection from './TrustDeclarationsSection';
import TrustDocumentsSection from './TrustDocumentsSection';
import TrustEmbedSection from './TrustEmbedSection';
import TrustFaqSection from './TrustFaqSection';
import TrustFrameworksSection from './TrustFrameworksSection';
import TrustHistorySection from './TrustHistorySection';
import TrustStatusCard from './TrustStatusCard';
import TrustSubprocessorsSection from './TrustSubprocessorsSection';

interface Loaded {
  /** One reading of the page: its values and its revision belong together, sections save with both. */
  page: TrustPageState;
  /** Null: they could not be read. Undefined: the session ended, which is not said here. */
  controls: TrustControlsState | null | undefined;
  /** The page as a publish or unpublish answered it, until a reading of that revision arrives. Status card only. */
  answered?: TrustPageDraft;
  /** The last re-read failed; what is shown, typed text included, stays. */
  rereadFailed?: boolean;
}
type LoadState = { failed: true } | Loaded | null;

/**
 * The organization record's Trust Center tab (#8768 W1). Owns data loading and
 * the write gate: the tab is visible with organizations:read, every mutation is
 * disabled unless organizations:write (plan 19.12).
 */
export default function TrustCenterTab({ orgId, orgFetch }: { orgId: string; orgFetch: OrgFetch }) {
  const { t } = useTranslation('organizations');
  const { can } = usePermissions();
  const canWrite = can('organizations', 'write');
  const [state, setState] = useState<LoadState>(null);
  const latest = useLatest<{ failed: true } | Loaded>();
  // Counted up by a reading of the whole page as well: it brings its own controls, maybe of another organization.
  const controlsRead = useRef(0);
  const { t: tc } = useTranslation('trustCenter');
  const tr = useCallback(
    (key: string) => t(/* i18n-dynamic */ `orgRecord.trust.${key}`),
    [t],
  );

  const readControls = useCallback(() => getTrustControls(orgFetch, orgId).catch((err: unknown) => {
    console.error('[TrustCenterTab] failed to load controls', err);
    return isSessionEnded(err) ? undefined : null;
  }), [orgFetch, orgId]);

  /** Retry of the controls alone: the page around them was read. */
  const reloadControls = useCallback(async () => {
    const read = ++controlsRead.current;
    const controls = await readControls();
    if (read !== controlsRead.current) return;
    setState((prev) => (prev && 'page' in prev ? { ...prev, controls } : prev));
  }, [readControls]);

  const load = useCallback(async () => {
    controlsRead.current += 1;
    const result = await latest.run(
      (async (): Promise<Loaded> => {
        const page = await getTrustPage(orgFetch, orgId);
        // Controls are a secondary read: the status card must work without them.
        const controls = await readControls();
        return { page, controls };
      })().catch((err: unknown): { failed: true } => {
        console.error('[TrustCenterTab] failed to load trust page', err);
        return { failed: true };
      }),
    );
    if (result === undefined) return;
    setState((prev) => {
      const shown = prev && 'page' in prev ? prev : null;
      // The sections hold unsaved text: a failed re-read must not take them off the page.
      if ('failed' in result) return shown ? { ...shown, rereadFailed: true } : result;
      const answered = shown?.answered;
      return answered && answered.publicationRevision > result.page.page.publicationRevision ? { ...result, answered } : result;
    });
  }, [latest, orgFetch, orgId, readControls]);

  useEffect(() => {
    setState(null);
    void load();
  }, [load]);

  const onPageChange = useCallback((page: TrustPageDraft) => {
    // Not into the sections: the new revision next to values read before it would let them save over a change
    // made in between. They go on when the page has been read again.
    setState((prev) => (prev && 'page' in prev ? { ...prev, answered: page } : prev));
    void load();
  }, [load]);

  // One region around the states and the content: "Try again" goes away with its message, the focus must not.
  const region = (content: ReactNode) => <StateRegion label={t('orgRecord.tabs.trust')}>{content}</StateRegion>;
  if (state === null) return region(<LoadingState layout="block" label={tr('loading')} testId="trust-loading" />);
  if ('failed' in state) {
    const retry = () => { setState(null); void load(); };
    return region(<ErrorState title={tr('loadFailed')} onRetry={retry} testId="trust-load-error" retryTestId="trust-retry" />);
  }

  const { page } = state;
  const statusPage: TrustPageState = state.answered ? { ...page, page: state.answered } : page;
  // The W2 sections (W02b/d/e/f fill them) all take the same props.
  const section: TrustSectionProps = { orgId, orgFetch, state: page, canWrite, onReload: load };
  return region(
    <div className="space-y-4" data-testid="trust-center-tab">
      {/* Its own region: the focus belongs up here, not on a section below that failed by itself. */}
      <StateRegion label={t('orgRecord.tabs.trust')} className="space-y-4">
        {state.rereadFailed && (
          <ReadFailed variant="warning" message={tc('rereadFailed')} onRetry={load} testId="trust-reread-error" retryTestId="trust-reread-retry" />
        )}
        <TrustStatusCard
          orgId={orgId}
          orgFetch={orgFetch}
          state={statusPage}
          canWrite={canWrite}
          onPageChange={onPageChange}
          onReload={load}
        />
      </StateRegion>
      <TrustControlsSection orgId={orgId} orgFetch={orgFetch} state={page} controls={state.controls} canWrite={canWrite} onReload={load} onReloadControls={reloadControls} />
      <TrustDeclarationsSection {...section} />
      <TrustFrameworksSection {...section} />
      <TrustContentSection {...section} />
      <TrustFaqSection {...section} />
      <TrustSubprocessorsSection {...section} />
      <TrustDocumentsSection orgId={orgId} orgFetch={orgFetch} canWrite={canWrite} documents={page.documents} onReload={load} expectedRevision={page.page.publicationRevision} />
      <TrustEmbedSection {...section} />
      <TrustAccessSection {...section} />
      <TrustHistorySection {...section} />
      <TrustBadgeSnippet publicPath={page.publicPath} badgePath={page.badgePath} published={statusPage.page.publishedAt !== null} />
    </div>,
  );
}
