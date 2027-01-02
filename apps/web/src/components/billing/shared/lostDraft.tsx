import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../../lib/i18n';
import { ActionError } from '../../../lib/runAction';
import { isUnknownOutcome } from '../../../lib/unknownOutcome';
import ReadFailed from '../../shared/ReadFailed';
import { showToast } from '../../shared/Toast';
import { SECOND_LOOK_MS } from './secondLook';
import { serverAhead } from './serverAhead';
import { useReadAgain } from './useReadAgain';

interface DraftRow { id: string; createdAt: string; createdBy?: string | null }

interface Search<Row> {
  /** `Date.now()` when the button was pressed. */
  pressedAt: number;
  /** Reads the newest drafts, newest first. */
  read: () => Promise<Response>;
  /** Whether a draft is what was asked for. Who made it, and when, is checked here. */
  matches: (row: Row) => boolean;
  onFound: (row: Row) => void;
  /** It is not in the list: the page shows that list anew. */
  onMissing: () => void;
  /** "Not known" was said: not twice. */
  told?: boolean;
  /** No draft is denied by a read that began before this moment. */
  lookAgainAt?: number;
}

/** What a clock that is a little fast may be off by, where the answer does not say the server's time. */
const CLOCK_SLACK_MS = 5_000;

/** True when a create request ended without an answer: the draft may be there. */
export const gotNoAnswer = (err: unknown): boolean =>
  err instanceof ActionError && isUnknownOutcome(err.status, err.code, err.body);

/**
 * After a create request without an answer: looks in the list for the draft, so
 * that a second press does not make a second one. `waiting` holds the button
 * until a read has answered; a failed read is repeated (`useReadAgain`).
 * `missing`: the list was read and does not have it, and the person decides.
 * `shown`: the notice is on the screen; where it is not, a message says it.
 */
export function useLostDraft<Row extends DraftRow>(userId: string | undefined, shown = true) {
  const [phase, setPhase] = useState<'reading' | 'failed' | 'missing' | null>(null);
  const search = useRef<Search<Row> | null>(null);
  const onPage = useRef(true);
  const noticeShown = useRef(shown);
  noticeShown.current = shown;
  useEffect(() => {
    onPage.current = true;
    return () => { onPage.current = false; };
  }, []);

  const run = useCallback(async (): Promise<void> => {
    const current = search.current;
    if (!current) return;
    setPhase('reading');
    let rows: Row[] | null = null;
    let ahead: number | null = null;
    const beganAt = Date.now();
    try {
      const res = await current.read();
      const body = res.ok ? ((await res.json()) as { data?: Row[] } | null) : null;
      if (Array.isArray(body?.data)) rows = body.data;
      ahead = serverAhead(res);
    } catch { /* not read */ }
    if (search.current !== current) return;
    // The page was left or the window closed, and the notice with it: a message says what is known.
    const say = (message: string) => { if (!onPage.current || !noticeShown.current) showToast({ type: 'warning', message }); };
    if (!rows) {
      setPhase('failed');
      if (!current.told) say(i18n.t('billing:billingUi.lostDraft.notKnown'));
      current.told = true;
      return;
    }
    // The row has the server's time, so the press is put on that clock too.
    const since = current.pressedAt + (ahead ?? -CLOCK_SLACK_MS);
    const found = rows.find((row) => Date.parse(row.createdAt) >= since
      && (!userId || !row.createdBy || row.createdBy === userId)
      && current.matches(row));
    const lookAgainAt = current.lookAgainAt ?? 0;
    if (!found && beganAt < lookAgainAt) {
      current.lookAgainAt = 0;
      const wait = Math.min(Math.max(0, lookAgainAt - Date.now()), SECOND_LOOK_MS);
      await new Promise((resolve) => { setTimeout(resolve, wait); });
      return search.current === current ? run() : undefined;
    }
    search.current = null;
    setPhase(found ? null : 'missing');
    if (found) { current.onFound(found); return; }
    say(i18n.t('billing:billingUi.lostDraft.notThere'));
    current.onMissing();
  }, [userId]);

  const look = useCallback((next: Search<Row>) => { search.current = { ...next, lookAgainAt: Date.now() + SECOND_LOOK_MS }; return run(); }, [run]);
  const clear = useCallback(() => { search.current = null; setPhase(null); }, []);
  useReadAgain(phase === 'failed', run);
  return useMemo(() => ({ phase, waiting: phase === 'reading' || phase === 'failed', look, retry: run, clear }), [phase, look, run, clear]);
}

/** What is known about the draft, where the button is. `id` is what the held button points at for its reason. */
export function LostDraftNotice({ lost, id }: { lost: Pick<ReturnType<typeof useLostDraft>, 'phase' | 'waiting' | 'retry'>; id: string }) {
  const { t } = useTranslation('billing');
  if (!lost.phase) return null;
  return (
    <div id={id}>
      {lost.waiting ? (
        <ReadFailed variant="warning" testId={id} message={t('billingUi.lostDraft.notKnown')} onRetry={lost.retry} retrying={lost.phase === 'reading'} />
      ) : (
        <p role="alert" data-testid={id} className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-foreground dark:text-warning">
          {t('billingUi.lostDraft.notThere')}
        </p>
      )}
    </div>
  );
}
