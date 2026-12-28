import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';

import * as api from '../../services/assistPresence';
import type { TicketDetail } from '../../services/tickets';
import { createLiveSession, liveBarCopy, type LiveState } from './assistLive';

export function useTicketLive(ticket: TicketDetail | null, onRefresh: () => void) {
  const ticketId = ticket?.assist ? ticket.id : null;
  const [state, setState] = useState<LiveState>({ kind: 'idle' });
  const [session, setSession] = useState<ReturnType<typeof createLiveSession> | null>(null);
  // The session outlives callback identity changes; a new onRefresh must not drop the claim.
  const refresh = useRef(onRefresh);
  refresh.current = onRefresh;

  useEffect(() => {
    if (!ticketId) {
      setSession(null);
      return;
    }
    const current = createLiveSession({
      api, ticketId, setTimeout, clearTimeout, now: Date.now, onChange: setState, onRefresh: () => refresh.current(),
    });
    setState(current.state);
    setSession(current);
    const subscription = AppState.addEventListener('change', next => {
      if (next === 'background') void current.onBackground();
    });
    return () => {
      subscription.remove();
      // Leaving the ticket screen ends live, as backgrounding does; leave() stops
      // the timers and releases the claim before dispose() silences the session.
      void current.leave();
      current.dispose();
    };
  }, [ticketId]);

  useFocusEffect(useCallback(() => {
    session?.onVisible();
    return () => session?.onHidden();
  }, [session]));

  if (!ticket?.assist || !session) return null;
  return {
    state,
    copy: liveBarCopy(state, ticket.assist.live ?? null),
    actions: {
      join: session.join,
      take_over: session.takeOver,
      continue_here: session.continueHere,
      switch: session.switchHere,
      leave: session.leave,
    },
  };
}
