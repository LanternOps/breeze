import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';

import { useAppDispatch } from '../../store';
import { markRepliesRead, syncTicketFromDetail } from '../../store/ticketsSlice';
import { getTicket, markTicketRepliesRead, type TicketDetail } from '../../services/tickets';
import { createReplyReadGate, createTicketReader, type TicketReader } from './ticketReader';

interface Shown {
  ticket: TicketDetail;
  /** Which read drew it, and its newest entry. A local patch changes neither. */
  read: number;
  lastCommentId: string | undefined;
}

/**
 * The ticket on the screen, and when its replies count as read.
 *
 * Coming back (to the screen, to the app, or to the network) reads the ticket
 * again first. Only what that read has drawn is reported as read, because the
 * server then marks every reply of the ticket.
 *
 * `covered`: something lies over the page, so nobody can read it. That counts
 * like having left it.
 */
export function useTicketRecord(ticketId: string, connected: boolean, covered: boolean) {
  const dispatch = useAppDispatch();
  const [shown, setShown] = useState<Shown | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** The last read failed, so newer answers may be missing here. */
  const [stale, setStale] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const reader = useRef<TicketReader | null>(null);
  const [gate] = useState(createReplyReadGate);

  /**
   * Returns false when the screen was left with data from before the call. A
   * newer load that took over reports its own result.
   * Callers that just wrote something use it to decide whether they can
   * honestly report success: a POST that succeeded followed by a GET that
   * failed leaves old data on the screen, and saying "done" hides that.
   */
  const load = useCallback(async (): Promise<boolean> => {
    if (reader.current === null) return false;
    setLoading(true);
    setLoadError(null);
    const outcome = await reader.current.load();
    if (outcome.kind === 'superseded' && !outcome.shown) return true;
    setLoading(false);
    if (outcome.kind !== 'failed') return true;
    const { message } = (outcome.error ?? {}) as { message?: string };
    setLoadError(message || 'Could not load this ticket.');
    setStale(true);
    return false;
  }, []);

  const reread = useCallback(async (): Promise<void> => {
    const outcome = await reader.current?.reread();
    if (outcome?.kind === 'failed') setStale(true);
  }, []);

  const tick = useCallback(() => reader.current?.tick(), []);

  const pull = useCallback(async () => {
    setRefreshing(true);
    gate.again();
    await reread();
    setRefreshing(false);
  }, [gate, reread]);

  useEffect(() => {
    const current = createTicketReader<TicketDetail>({
      get: () => getTicket(ticketId),
      publish: (ticket, read) => {
        setShown({ ticket, read, lastCommentId: ticket.comments.at(-1)?.id });
        setLoadError(null);
        setStale(false);
        // Keep the queue in step with what this screen now displays, so Redux
        // and the detail view cannot hold two different authoritative statuses.
        // This is the PASSIVE path: update in place, never drop the row.
        dispatch(
          syncTicketFromDetail({
            id: ticketId,
            status: ticket.status,
            statusName: ticket.statusName,
            statusColor: ticket.statusColor,
          })
        );
      },
    });
    reader.current = current;
    void load();
    return () => current.dispose();
  }, [ticketId, dispatch, load]);

  useFocusEffect(
    useCallback(() => {
      const show = () => {
        if (!gate.show(reader.current?.begun() ?? 0)) void reread();
      };
      if (covered) {
        gate.hide();
        return;
      }
      if (AppState.currentState === 'active') show();
      else gate.hide();
      const subscription = AppState.addEventListener('change', (next) => {
        if (next === 'active') show();
        else gate.hide();
      });
      return () => {
        subscription.remove();
        gate.hide();
      };
    }, [covered, gate, reread])
  );

  const read = shown?.read ?? 0;
  const lastCommentId = shown?.lastCommentId;
  // An effect runs after the commit, so the replies are drawn by now.
  useEffect(() => {
    if (read === 0 || !gate.shouldMark(read, lastCommentId)) return;
    markTicketRepliesRead(ticketId)
      .then(() => dispatch(markRepliesRead(ticketId)))
      .catch((error) => {
        const status = typeof error?.statusCode === 'number' ? error.statusCode : (error?.name ?? 'Error');
        console.warn('Could not mark ticket replies read', ticketId, status);
      });
  }, [dispatch, gate, read, lastCommentId, ticketId]);

  // Coming back without a connection failed; the network's return is the next chance.
  const wasConnected = useRef(connected);
  useEffect(() => {
    const back = connected && !wasConnected.current;
    wasConnected.current = connected;
    if (back && (stale || gate.owesRead(read))) void reread();
  }, [connected, gate, read, reread, stale]);

  const patch = useCallback((change: (ticket: TicketDetail) => TicketDetail) => {
    setShown((prev) => (prev === null ? prev : { ...prev, ticket: change(prev.ticket) }));
  }, []);

  return { ticket: shown?.ticket ?? null, loading, loadError, stale, refreshing, load, reread, tick, pull, patch };
}
