import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { AiRecordKind } from '@breeze/shared';
import { useRecordPageContext } from '@/hooks/useRecordPageContext';
import { usePermissions } from '@/lib/permissions';
import { usePageItemName } from '../../layout/usePageItemName';
import AccessDenied from '../AccessDenied';
import type { EntityKind } from '../EntityLink';
import { ErrorState } from '../states/ErrorState';
import { LoadingState } from '../states/LoadingState';
import type { LoadError } from '../states/loadError';
import { NotFoundState } from '../states/NotFoundState';
import { STATE_BUTTON } from '../states/stateButton';
import { StateRegion, useStateRegion } from '../states/StateRegion';
import { RecordHeader } from './RecordHeader';
import { RecordTabs } from './RecordTabs';
import { permittedTabs, useActiveRecordTab, useRecordHash } from './recordTabHash';
import type { RecordContext, RecordPageBase, RecordPageProps, RecordSource } from './types';
import { completeLoadError, useRecordSource } from './useRecordSource';

/** The kinds the assistant can be anchored to. Another kind gets the tab title only. */
const AI_KINDS: Partial<Record<EntityKind, AiRecordKind>> = { org: 'organization', site: 'site', ticket: 'ticket' };

/**
 * One layout for every record: the read and its states, the header, the tabs in
 * the hash and the selected panel. The page describes its record; it draws none
 * of these itself. With `record` and `status` in place of `load` the page owns
 * the data, and with `activeTab` also the selected tab.
 */
export function RecordPage<T>(props: RecordPageProps<T>): JSX.Element {
  return 'load' in props ? <LoadedRecordPage {...props} /> : <RecordView {...props} />;
}

function LoadedRecordPage<T>({
  load,
  ...page
}: RecordPageBase<T> & { load(id: string, signal: AbortSignal): Promise<T> }): JSX.Element {
  const source = useRecordSource(page.id, load);
  return <RecordView {...page} {...source} />;
}

/** `undefined` while the page is asked, then what it says (null: nothing). */
function useNotFoundDetail(notFound: boolean, id: string, read?: (id: string) => Promise<ReactNode | null>): ReactNode | undefined {
  const [answer, setAnswer] = useState<{ id: string; detail: ReactNode | null } | null>(null);
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    if (!notFound || !readRef.current) return;
    let current = true;
    setAnswer(null);
    const settle = (detail: ReactNode | null) => {
      if (current) setAnswer({ id, detail });
    };
    readRef.current(id).then(settle, (err: unknown) => {
      console.error('[record] the not-found detail could not be read', err);
      settle(null);
    });
    return () => {
      current = false;
    };
  }, [notFound, id]);
  if (!read) return null;
  return answer?.id === id ? answer.detail : undefined;
}

function RecordView<T>({
  kind,
  id,
  object,
  home,
  header,
  tabs,
  breadcrumbs,
  notFoundDetail,
  context,
  resolveTab,
  copy,
  className,
  testId,
  record,
  status,
  refreshFailed = false,
  reload,
  setRecord,
  activeTab: pageTab,
  onTabChange,
}: RecordPageBase<T> & RecordSource<T> & { activeTab?: string; onTabChange?(id: string): void }): JSX.Element {
  const { t } = useTranslation('common');
  const { permissions, can } = usePermissions();
  const loaded = status === 'ready' ? record : null;
  const failure = typeof status === 'object' ? completeLoadError(status) : null;

  const place = useRecordHash();
  const pageOwnsTab = pageTab !== undefined || onTabChange !== undefined;
  const openTab = (tab: string) => (pageOwnsTab ? onTabChange?.(tab) : place.openTab(tab));

  const ctx: RecordContext<T> = {
    can,
    openTab,
    setRecord: (next) => {
      if (setRecord) setRecord(next);
      else console.error(`[record] ${testId}: ctx.setRecord was called, and the page that owns the record passed no setRecord`);
    },
    reload: async (opts) => {
      if (reload) await reload(opts);
      else console.error(`[record] ${testId}: ctx.reload was called, and the page that owns the record passed no reload`);
    },
  };

  const allTabs = loaded === null ? [] : tabs(loaded, ctx);
  const visible = permittedTabs(allTabs, permissions);
  const hashTab = useActiveRecordTab(place, {
    enabled: loaded !== null && !pageOwnsTab,
    settled: permissions !== undefined,
    visibleIds: visible.map((tab) => tab.id),
    allIds: allTabs.map((tab) => tab.id),
    resolveTab,
  });
  const activeTab = !pageOwnsTab ? hashTab : visible.some((tab) => tab.id === pageTab) ? pageTab : visible[0]?.id;

  const spec = loaded === null ? null : header(loaded, { ...ctx, activeTab });
  const anchor = loaded === null ? null : (context?.(loaded) ?? null);
  const aiKind = AI_KINDS[kind];
  usePageItemName(anchor?.label ?? spec?.title);
  useRecordPageContext(anchor && aiKind ? { kind: aiKind, id, ...anchor } : null);

  const detail = useNotFoundDetail(failure?.kind === 'notFound', id, notFoundDetail);

  return (
    // Keeps focus over Retry; its first heading is the record's title.
    <StateRegion label={spec?.title ?? object} className={className}>
      {failure && !(failure.kind === 'notFound' && detail === undefined) ? (
        <Failure failure={failure} {...{ object, home, copy, testId, detail }} onRetry={reload && (() => void reload())} />
      ) : loaded === null || spec === null ? (
        <div data-testid={`${testId}-loading`} aria-busy="true">
          <LoadingState layout="record" testId={`${testId}-skeleton`} />
        </div>
      ) : (
        // Keyed: an open confirmation or a panel's draft never passes to the next record.
        <div key={id} className="space-y-6">
          <RecordHeader kind={kind} id={id} record={loaded} spec={spec} breadcrumbs={breadcrumbs(loaded)} can={can} testId={testId} />
          {/* Mounted before it has words, so that they are announced. */}
          <div role="status" className={refreshFailed ? undefined : 'sr-only'}>
            {refreshFailed && <RefreshNotice testId={testId} onRetry={reload && (() => void reload({ silent: true }))} />}
          </div>
          <RecordTabs
            tabs={visible}
            activeTab={activeTab}
            onTabChange={openTab}
            record={loaded}
            ctx={ctx}
            testIdPrefix={`${testId}-tab-`}
          />
        </div>
      )}
    </StateRegion>
  );
}

/** Inside the page's `StateRegion`: the notice goes when Retry succeeds, and focus goes to the record's title. */
function RefreshNotice({ testId, onRetry }: { testId: string; onRetry?: () => void }): JSX.Element {
  const { t } = useTranslation('common');
  const region = useStateRegion();
  return (
    <div
      data-testid={`${testId}-refresh-failed`}
      className="flex flex-wrap items-center gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm"
    >
      <span>{t('recordPage.refreshFailed')}</span>
      {onRetry && (
        <button
          type="button"
          className="font-medium underline underline-offset-2"
          data-testid={`${testId}-refresh-retry`}
          onClick={(event) => {
            region?.retryStarted(event.currentTarget);
            onRetry();
          }}
        >
          {t('stateParts.error.retry')}
        </button>
      )}
    </div>
  );
}

/** The state for a record that is not shown. It says what the server answered, and no more. */
function Failure({
  failure,
  object,
  home,
  copy,
  testId,
  detail,
  onRetry,
}: Pick<RecordPageBase<never>, 'object' | 'home' | 'copy' | 'testId'> & {
  failure: LoadError;
  detail: ReactNode;
  onRetry?: () => void;
}): JSX.Element {
  if (failure.kind === 'forbidden') {
    return (
      <div className="space-y-4 text-center">
        <AccessDenied message={copy?.forbidden} testId={`${testId}-forbidden`} />
        <a href={home.href} className={STATE_BUTTON} data-testid={`${testId}-forbidden-action`}>
          {home.label}
        </a>
      </div>
    );
  }
  if (failure.kind === 'notFound') {
    return (
      <NotFoundState
        object={object}
        homeHref={home.href}
        homeLabel={home.label}
        detail={detail ?? undefined}
        testId={`${testId}-not-found`}
      />
    );
  }
  const retry = failure.retryable ? onRetry : undefined;
  return (
    <div className="space-y-4">
      <ErrorState
        kind={failure.kind}
        title={failure.kind === 'error' ? copy?.errorTitle : undefined}
        message={failure.message}
        onRetry={retry}
        testId={`${testId}-error`}
        retryTestId={`${testId}-error-action`}
      />
      {/* What would fail again leaves one way on. */}
      {!retry && (
        <a href={home.href} className={STATE_BUTTON} data-testid={`${testId}-error-home`}>
          {home.label}
        </a>
      )}
    </div>
  );
}
