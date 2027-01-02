import { beforeEach, describe, expect, it, vi } from 'vitest';

// vi.hoisted: the mock factory below is hoisted above normal consts.
const ref = vi.hoisted(() => ({ ready: false, navigate: vi.fn() }));
vi.mock('@react-navigation/native', () => ({
  createNavigationContainerRef: () => ({
    isReady: () => ref.ready,
    navigate: ref.navigate,
  }),
}));

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-device', () => ({ isDevice: true }));
vi.mock('expo-constants', () => ({ default: { expoConfig: {} } }));
vi.mock('expo-notifications', () => ({ setNotificationHandler: vi.fn() }));
vi.mock('../services/api', () => ({ registerPushToken: vi.fn() }));

import { resolvePushRoute } from './pushRouting';
import {
  __resetPendingForTests,
  flushPendingNavigation,
  navigateToTicket,
  navigateToWispThread,
} from './navigationRef';

describe('navigateToTicket (#4336)', () => {
  beforeEach(() => {
    ref.ready = false;
    ref.navigate.mockClear();
    __resetPendingForTests();
  });

  it('navigates immediately when the container is ready', () => {
    ref.ready = true;

    navigateToTicket('t-1');

    expect(ref.navigate).toHaveBeenCalledWith('TicketsTab', {
      screen: 'TicketDetail',
      initial: false,
      params: { ticketId: 't-1' },
    });
  });

  it('buffers before ready and flushes exactly once on onReady', () => {
    // A cold-start tap resolves before NavigationContainer mounts. Navigating
    // then is a silent no-op — react-navigation drops the call — so the tap
    // that launched the app would open nothing.
    navigateToTicket('t-1');
    navigateToTicket('t-2'); // latest tap wins

    expect(ref.navigate).not.toHaveBeenCalled();

    ref.ready = true;
    flushPendingNavigation();
    flushPendingNavigation(); // more than one flush source; must not double-navigate

    expect(ref.navigate).toHaveBeenCalledTimes(1);
    expect(ref.navigate).toHaveBeenCalledWith('TicketsTab', {
      screen: 'TicketDetail',
      initial: false,
      params: { ticketId: 't-2' },
    });
  });

  it('delivers a tap buffered while the navigator was torn down and remounted', () => {
    // The real scenario this exists for: ApprovalGate renders ApprovalScreen
    // INSTEAD of MainNavigator, so the root navigator unmounts and isReady()
    // goes true -> false -> true within one container lifetime. NavigationContainer's
    // onReady fires at most ONCE per container (react-navigation guards it with
    // an onReadyCalledRef it never resets), so the remount is flushed by
    // MainNavigator's own mount effect instead. Without that second flush
    // source, a ticket tap taken during an approval is stranded forever.
    ref.ready = true;
    flushPendingNavigation(); // container's one-and-only onReady, nothing buffered
    expect(ref.navigate).not.toHaveBeenCalled();

    ref.ready = false; // approval takeover unmounts MainNavigator
    navigateToTicket('t-4'); // technician taps a ticket push underneath it
    expect(ref.navigate).not.toHaveBeenCalled();

    ref.ready = true; // approval decided, MainNavigator remounts
    flushPendingNavigation(); // from MainNavigator's mount effect

    expect(ref.navigate).toHaveBeenCalledTimes(1);
    expect(ref.navigate).toHaveBeenCalledWith('TicketsTab', {
      screen: 'TicketDetail',
      initial: false,
      params: { ticketId: 't-4' },
    });
  });

  it('flushing with nothing buffered is a no-op', () => {
    ref.ready = true;

    flushPendingNavigation();

    expect(ref.navigate).not.toHaveBeenCalled();
  });

  it('re-buffers rather than dropping when the container is still not ready at flush time', () => {
    // onReady is the only caller today, but a flush from anywhere else must not
    // silently discard the pending tap.
    navigateToTicket('t-3');

    flushPendingNavigation(); // still not ready

    expect(ref.navigate).not.toHaveBeenCalled();

    ref.ready = true;
    flushPendingNavigation();

    expect(ref.navigate).toHaveBeenCalledTimes(1);
    expect(ref.navigate).toHaveBeenCalledWith('TicketsTab', {
      screen: 'TicketDetail',
      initial: false,
      params: { ticketId: 't-3' },
    });
  });
});

describe('navigateToTicket composer params (#5366)', () => {
  beforeEach(() => {
    ref.ready = false;
    ref.navigate.mockClear();
    __resetPendingForTests();
  });

  it('threads composeMode and focusComposer onto the route params', () => {
    ref.ready = true;

    navigateToTicket('t-1', { composeMode: 'internal', focusComposer: true });

    expect(ref.navigate).toHaveBeenCalledWith('TicketsTab', {
      screen: 'TicketDetail',
      initial: false,
      params: { ticketId: 't-1', composeMode: 'internal', focusComposer: true },
    });
  });

  it('carries the extras through the pending buffer', () => {
    // The stop that opens the composer can land during a cold start too (a
    // background timer stopped from a notification action, an app resumed onto
    // the bar). Dropping the extras there would open the ticket with the
    // keyboard down and the wrong tab selected — the exact state this feature
    // exists to skip past.
    navigateToTicket('t-2', { composeMode: 'internal', focusComposer: true });

    expect(ref.navigate).not.toHaveBeenCalled();

    ref.ready = true;
    flushPendingNavigation();

    expect(ref.navigate).toHaveBeenCalledTimes(1);
    expect(ref.navigate).toHaveBeenCalledWith('TicketsTab', {
      screen: 'TicketDetail',
      initial: false,
      params: { ticketId: 't-2', composeMode: 'internal', focusComposer: true },
    });
  });

  it('replaces the buffered extras when a later tap wants a plain open', () => {
    // One slot, and the LAST intent wins — a buffered composer-open must not
    // leak its focus onto a push tap that arrived after it.
    navigateToTicket('t-3', { composeMode: 'internal', focusComposer: true });
    navigateToTicket('t-4');

    ref.ready = true;
    flushPendingNavigation();

    expect(ref.navigate).toHaveBeenCalledTimes(1);
    expect(ref.navigate).toHaveBeenCalledWith('TicketsTab', {
      screen: 'TicketDetail',
      initial: false,
      params: { ticketId: 't-4' },
    });
  });

  it('threads an explicit live request through the buffer and omits it on a reply tap', () => {
    navigateToTicket('t1', { joinLive: true });
    ref.ready = true;
    flushPendingNavigation();
    navigateToTicket('t1', { composeMode: 'reply' });

    expect(ref.navigate.mock.calls[0]?.[1]?.params).toStrictEqual({ ticketId: 't1', joinLive: true });
    expect(ref.navigate.mock.calls[1]?.[1]?.params).toStrictEqual({ ticketId: 't1', composeMode: 'reply' });
  });

  it('passes only reply navigation fields from a requester push', () => {
    ref.ready = true;
    const route = resolvePushRoute({
      type: 'ticket', reason: 'requester_reply', ticketId: 't1', commentId: 'c1', body: 'secret',
    });
    if (route?.kind !== 'ticket') throw new Error('Expected a ticket route');
    navigateToTicket(route.ticketId, route);
    expect(ref.navigate.mock.calls[0]?.[1]?.params).toStrictEqual({
      ticketId: 't1', commentId: 'c1', composeMode: 'reply',
    });
  });

  it('navigateToTicket threads commentId without focusing or copying message text', () => {
    ref.ready = true;
    const options = {
      commentId: 'c1', composeMode: 'reply' as const,
      body: 'private', text: 'private', message: 'private', preview: 'private',
    };
    navigateToTicket('t1', options);
    expect(ref.navigate.mock.calls[0]?.[1]?.params).toStrictEqual({
      ticketId: 't1', commentId: 'c1', composeMode: 'reply',
    });
  });

  it('omits the composer params entirely for a plain open (push taps unchanged)', () => {
    ref.ready = true;

    navigateToTicket('t-5');

    const params = ref.navigate.mock.calls[0]?.[1]?.params as Record<string, unknown>;
    expect(Object.keys(params).sort()).toEqual(['ticketId']);
  });
});

describe('navigateToWispThread (Wisp W06)', () => {
  beforeEach(() => {
    ref.ready = false;
    ref.navigate.mockClear();
    __resetPendingForTests();
  });

  it('navigates into the Home stack with initial:false', () => {
    ref.ready = true;

    navigateToWispThread({ threadId: 't1', grantId: 'g1', concernId: 'c1' });

    expect(ref.navigate).toHaveBeenCalledWith('HomeTab', {
      screen: 'WispThread',
      initial: false,
      params: { threadId: 't1', grantId: 'g1', concernId: 'c1' },
    });
  });

  it('buffers before ready and flushes exactly once', () => {
    navigateToWispThread({ threadId: 't1', grantId: 'g1' });
    expect(ref.navigate).not.toHaveBeenCalled();

    ref.ready = true;
    flushPendingNavigation();
    flushPendingNavigation();

    expect(ref.navigate).toHaveBeenCalledTimes(1);
    expect(ref.navigate).toHaveBeenCalledWith('HomeTab', {
      screen: 'WispThread',
      initial: false,
      params: { threadId: 't1', grantId: 'g1' },
    });
  });

  it('a later ticket tap replaces a buffered wisp tap (single slot)', () => {
    navigateToWispThread({ threadId: 't1', grantId: 'g1' });
    navigateToTicket('tk-1');

    ref.ready = true;
    flushPendingNavigation();

    expect(ref.navigate).toHaveBeenCalledTimes(1);
    expect(ref.navigate).toHaveBeenCalledWith('TicketsTab', {
      screen: 'TicketDetail',
      initial: false,
      params: { ticketId: 'tk-1' },
    });
  });

  it('a later wisp tap replaces a buffered ticket tap', () => {
    navigateToTicket('tk-1', { focusComposer: true });
    navigateToWispThread({ threadId: 't2', grantId: 'g2', approvalIntentId: 'i1' });

    ref.ready = true;
    flushPendingNavigation();

    expect(ref.navigate).toHaveBeenCalledTimes(1);
    expect(ref.navigate).toHaveBeenCalledWith('HomeTab', {
      screen: 'WispThread',
      initial: false,
      params: { threadId: 't2', grantId: 'g2', approvalIntentId: 'i1' },
    });
  });
});
