import { isValidElement, useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import AccessDenied from '../AccessDenied';
import { ErrorState } from '../states/ErrorState';
import { LoadingState } from '../states/LoadingState';
import type { LoadError } from '../states/loadError';
import { NotFoundState } from '../states/NotFoundState';
import { STATE_BUTTON } from '../states/stateButton';
import { useStateRegion } from '../states/StateRegion';
import type { NotFoundAnswer, RecordPageBase, RecordStatus } from './types';
import { completeLoadError } from './useRecordSource';

const isCard = (answer: NotFoundAnswer | null | undefined): answer is { card: ReactNode; hasHeading?: boolean } =>
  typeof answer === 'object' && answer !== null && !isValidElement(answer) && 'card' in answer;

/** `undefined` while the page is asked, then what it says (null: nothing). */
function useNotFoundDetail(
  notFound: boolean,
  id: string,
  read?: (id: string) => Promise<NotFoundAnswer | null>,
): NotFoundAnswer | null | undefined {
  const [answer, setAnswer] = useState<{ id: string; detail: NotFoundAnswer | null } | null>(null);
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    // Gone with the state it was about: the next "not found" never draws it, not even for one frame.
    setAnswer(null);
    if (!notFound || !readRef.current) return;
    let current = true;
    const settle = (detail: NotFoundAnswer | null) => {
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

/**
 * The page's first-level heading while there is no record to name: the kind of
 * record, for screen readers only. `StateRegion` passes it over for the state's
 * own words, and `useFocusAfterAction` goes on from it to the heading after it.
 */
function StandInHeading({ object }: { object: string }): JSX.Element {
  const { i18n } = useTranslation();
  // `object` is written as it stands inside a sentence.
  const [first = '', ...rest] = object;
  return (
    <h1 className="sr-only" data-stand-in-heading="">
      {first.toLocaleUpperCase(i18n.language) + rest.join('')}
    </h1>
  );
}

export interface RecordStateProps
  extends Pick<RecordPageBase<never>, 'id' | 'object' | 'home' | 'copy' | 'notFoundDetail' | 'testId'> {
  /** `ready` with no record to show yet is drawn as loading. */
  status: RecordStatus;
  /** Without it there is no Retry. */
  onRetry?(): void;
  /** The record's header is a card (`RecordHeader`), so the placeholder is one too. */
  framed?: boolean;
}

/**
 * The state for a record that is not on screen: loading, or what the server
 * answered, and no more. `RecordPage` draws it; a page that builds around the
 * record itself mounts it inside a `StateRegion`, which keeps focus over Retry.
 */
export function RecordState({ id, object, home, copy, notFoundDetail, status, onRetry, framed = false, testId }: RecordStateProps): JSX.Element {
  const failure = typeof status === 'object' ? completeLoadError(status) : null;
  const detail = useNotFoundDetail(failure?.kind === 'notFound', id, notFoundDetail);
  const headed = (content: ReactNode, ownHeading = false) => (
    <div>
      {!ownHeading && <StandInHeading object={object} />}
      {content}
    </div>
  );
  if (!failure || (failure.kind === 'notFound' && detail === undefined)) {
    return headed(
      <div data-testid={`${testId}-loading`} aria-busy="true">
        <LoadingState layout="record" framed={framed} testId={`${testId}-skeleton`} />
      </div>,
    );
  }
  if (isCard(detail)) return headed(detail.card, detail.hasHeading);
  return headed(<Failure {...{ failure, object, home, copy, testId, detail, onRetry }} />);
}

/**
 * A whole record that is refused offers Retry: access can come back while the
 * page is open (a role is given, a VPN is up again), and the page has nothing
 * else to show. `AccessDenied` itself offers none, for a list or a panel.
 */
function ForbiddenRetry({ onRetry, testId }: { onRetry(): void; testId: string }): JSX.Element {
  const { t } = useTranslation('common');
  const region = useStateRegion();
  return (
    <button
      type="button"
      className={STATE_BUTTON}
      onClick={(event) => {
        region?.retryStarted(event.currentTarget);
        onRetry();
      }}
      data-state-retry=""
      data-testid={testId}
    >
      {t('stateParts.error.retry')}
    </button>
  );
}

function Failure({
  failure,
  object,
  home,
  copy,
  testId,
  detail,
  onRetry,
}: Pick<RecordStateProps, 'object' | 'home' | 'copy' | 'testId' | 'onRetry'> & {
  failure: LoadError;
  detail: ReactNode;
}): JSX.Element {
  if (failure.kind === 'forbidden') {
    return (
      <div className="space-y-4 text-center">
        <AccessDenied message={copy?.forbidden} testId={`${testId}-forbidden`} />
        <div className="flex flex-wrap justify-center gap-2">
          {onRetry && <ForbiddenRetry onRetry={onRetry} testId={`${testId}-forbidden-retry`} />}
          <a href={home.href} className={STATE_BUTTON} data-testid={`${testId}-forbidden-action`}>
            {home.label}
          </a>
        </div>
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
