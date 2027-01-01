import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  connected: true,
  appState: { current: 'active', listeners: new Set<(next: string) => void>() },
  focus: new Set<() => void>(),
  params: { ticketId: 'k1' } as Record<string, unknown>,
  toast: vi.fn(),
  alert: vi.fn(),
  tickets: { getTicket: vi.fn(), addTicketComment: vi.fn(), changeTicketStatus: vi.fn(), markTicketRepliesRead: vi.fn() },
  time: { startTimer: vi.fn(), stopTimer: vi.fn(), getRunningTimer: vi.fn() },
  store: null as any,
  userId: 'u1' as string | null,
  live: null as any,
  upload: vi.fn(),
}));
vi.mock('react', async (original) => ({
  ...(await original<object>()),
  ...(await import('./miniReact.testkit')).reactHooks,
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', KeyboardAvoidingView: 'KeyboardAvoidingView', Pressable: 'Pressable',
  RefreshControl: 'RefreshControl', ScrollView: 'ScrollView', Text: 'Text', TextInput: 'TextInput', View: 'View',
  Alert: { alert: h.alert }, Linking: {}, Platform: { OS: 'ios' }, StyleSheet: { create: (s: unknown) => s },
  AppState: {
    get currentState() { return h.appState.current; },
    addEventListener: (_: string, fn: (next: string) => void) => {
      h.appState.listeners.add(fn);
      return { remove: () => h.appState.listeners.delete(fn) };
    },
  },
}));
vi.mock('@react-navigation/native', async () => {
  const { reactHooks } = await import('./miniReact.testkit');
  const navigation = { navigate: vi.fn(), setParams: vi.fn() };
  return {
    useNavigation: () => navigation,
    useRoute: () => ({ params: h.params }),
    useFocusEffect: (run: () => () => void) => reactHooks.useEffect(run, [run]),
  };
});
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('../../theme', () => {
  const any: unknown = new Proxy({}, { get: () => any });
  return { palette: any, radii: any, spacing: any, type: new Proxy({}, { get: () => ({}) }) };
});
vi.mock('../../store', () => ({
  useAppDispatch: () => h.store.dispatch,
  useAppSelector: (select: (state: unknown) => unknown) => select(h.store.getState()),
}));
vi.mock('../../services/api', () => ({ coreRequest: vi.fn() }));
vi.mock('../../services/tickets', async (original) => ({ ...(await original<object>()), ...h.tickets }));
vi.mock('../../services/timeEntries', async (original) => ({ ...(await original<object>()), ...h.time }));
vi.mock('../../services/workTypes', () => ({ fetchWorkTypes: async () => [], shouldReportWorkTypeLoadFailure: () => false }));
vi.mock('../../services/ticketAttachments', () => ({
  toAttachmentError: (e: unknown) => e,
  pickFromCamera: async () => ({ ok: true, files: [{ uri: 'file:///p.jpg', name: 'p.jpg', mimeType: 'image/jpeg' }] }),
  prepareImage: async (file: unknown) => file,
  uploadTicketAttachment: h.upload,
}));
vi.mock('../../services/localTimer', () => ({
  clearLocalTimer: vi.fn(async () => undefined), readLocalTimer: vi.fn(async () => null), writeLocalTimer: vi.fn(async () => undefined),
  stampNow: () => ({ wallMs: Date.parse('2026-08-30T09:40:00.000Z'), monotonicMs: 1, bootId: 'b' }),
  localProvenance: () => ({}), makeLocalTimer: () => ({}),
}));
vi.mock('../../lib/useNetworkConnected', () => ({ useNetworkConnected: () => h.connected }));
vi.mock('../../lib/errorReporting', () => ({ reportInternalError: vi.fn(), safeReportInternalError: vi.fn() }));
vi.mock('../../navigation/navigationRef', () => ({ navigateToTicket: vi.fn() }));
vi.mock('../../components/toast/ToastHost', () => ({ useToast: () => ({ show: h.toast }) }));
vi.mock('../../components/WorkTypePicker', () => ({ WorkTypePicker: 'WorkTypePicker' }));
vi.mock('../../components/AttachmentChip', () => ({ AttachmentChip: 'AttachmentChip' }));
vi.mock('../time/SitePinButton', () => ({ SitePinButton: 'SitePinButton' }));
vi.mock('./components/AssistLiveBar', () => ({ AssistLiveBar: 'AssistLiveBar' }));
vi.mock('./CommentAttachments', () => ({ CommentAttachments: 'CommentAttachments' }));
vi.mock('./useTicketLive', () => ({ useTicketLive: () => h.live }));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { configureStore } from '@reduxjs/toolkit';
import timeReducer, { runningTimerAdopted } from '../../store/timeSlice';
import ticketsReducer from '../../store/ticketsSlice';
import { all, button, byLabel, draw, mount, settle, tap, texts, unmount } from './miniReact.testkit';
import { clearTicketDrafts } from './ticketDrafts';
import { TicketDetailScreen } from './TicketDetailScreen';

globalThis.requestAnimationFrame = ((fn: () => void) => { fn(); return 0; }) as never;
globalThis.cancelAnimationFrame = (() => undefined) as never;

const reply = (id: string) => ({ id, content: `text ${id}`, isPublic: true, createdAt: '2026-08-30T09:00:00Z', attachments: [], authorName: 'x' });
const ticket = (...ids: string[]) => ({
  id: 'k1', subject: 'Printer', status: 'open', statusName: null, statusColor: null, priority: 'normal',
  orgId: 'o1', comments: ids.map(reply),
});
function later<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const timeout = () => Object.assign(new Error('Request timed out after 15000ms'), { name: 'FetchTimeoutError' });
async function app(state: string) {
  h.appState.current = state;
  for (const fn of [...h.appState.listeners]) fn(state);
  await settle();
}
const cover = (on: boolean) => {
  h.store.dispatch({
    type: 'cover',
    state: on ? { pending: [{ id: 'a1', status: 'pending' }], focusId: 'a1' } : { pending: [], focusId: null },
  });
  draw();
};
const NOTE = 'Resolution note (visible to requester)';
const COMPOSER = 'Add an internal note…';
const type = (label: string, text: string) => { byLabel(label)!.props.onChangeText(text); draw(); };
async function open() {
  mount(TicketDetailScreen);
  await settle();
}

beforeEach(async () => {
  vi.clearAllMocks();
  await AsyncStorage.clear();
  await clearTicketDrafts();
  h.connected = true;
  h.userId = 'u1';
  h.live = null;
  h.params = { ticketId: 'k1' };
  h.appState.current = 'active';
  h.tickets.getTicket.mockResolvedValue(ticket('c1'));
  h.tickets.markTicketRepliesRead.mockResolvedValue(undefined);
  h.store = configureStore({
    reducer: {
      time: timeReducer,
      tickets: ticketsReducer,
      approvals: (state = { pending: [], focusId: null }, action: { type: string; state?: unknown }) =>
        action.type === 'cover' ? action.state : state,
      auth: () => ({ user: h.userId === null ? null : { id: h.userId } }),
    },
  });
});
afterEach(() => unmount());

describe('replies count as read only once they are on the screen', () => {
  it('does not report them while the ticket is still being read', async () => {
    const first = later();
    h.tickets.getTicket.mockReturnValue(first.promise);
    await open();
    expect(h.tickets.markTicketRepliesRead).not.toHaveBeenCalled();
    first.resolve(ticket('c1'));
    await settle();
    expect(h.tickets.markTicketRepliesRead).toHaveBeenCalledTimes(1);
  });

  it('reads the ticket again when the app comes back, and marks only after that', async () => {
    await open();
    await app('background');
    const again = later();
    h.tickets.getTicket.mockReturnValue(again.promise);
    await app('active');
    expect(h.tickets.markTicketRepliesRead).toHaveBeenCalledTimes(1);
    again.resolve(ticket('c1', 'c2'));
    await settle();
    expect(texts()).toContain('text c2');
    expect(h.tickets.markTicketRepliesRead).toHaveBeenCalledTimes(2);
  });

  it('marks nothing and says so when that read fails, and recovers with the network', async () => {
    await open();
    await app('background');
    h.tickets.getTicket.mockRejectedValue(new TypeError('Network request failed'));
    h.connected = false;
    await app('active');
    expect(h.tickets.markTicketRepliesRead).toHaveBeenCalledTimes(1);
    expect(texts().join()).toContain('new replies may be missing');
    h.tickets.getTicket.mockResolvedValue(ticket('c1', 'c2'));
    h.connected = true;
    draw();
    await settle();
    expect(h.tickets.markTicketRepliesRead).toHaveBeenCalledTimes(2);
    expect(texts().join()).not.toContain('new replies may be missing');
  });

  it('does not report them while an approval covers the page', async () => {
    await open();
    expect(h.tickets.markTicketRepliesRead).toHaveBeenCalledTimes(1);
    cover(true);
    await settle();
    h.tickets.getTicket.mockResolvedValue(ticket('c1', 'c2'));
    all().find((n) => n.type === 'ScrollView')!.props.refreshControl.props.onRefresh();
    await settle();
    expect(texts()).toContain('text c2');
    await app('background');
    await app('active');
    expect(h.tickets.markTicketRepliesRead).toHaveBeenCalledTimes(1);
    h.tickets.getTicket.mockResolvedValue(ticket('c1', 'c2', 'c3'));
    cover(false);
    await settle();
    expect(texts()).toContain('text c3');
    expect(h.tickets.markTicketRepliesRead).toHaveBeenCalledTimes(2);
  });

  it('does not report a ticket that was opened under an approval', async () => {
    cover(true);
    await open();
    expect(h.tickets.markTicketRepliesRead).not.toHaveBeenCalled();
    cover(false);
    await settle();
    expect(h.tickets.markTicketRepliesRead).toHaveBeenCalledTimes(1);
  });

  it('can be pulled to refresh', async () => {
    await open();
    h.tickets.getTicket.mockResolvedValue(ticket('c1', 'c2'));
    const control = all().find((n) => n.type === 'ScrollView')!.props.refreshControl;
    control.props.onRefresh();
    await settle();
    expect(texts()).toContain('text c2');
  });
});

describe('a failed report', () => {
  it('is sent again with a pull to refresh', async () => {
    h.tickets.markTicketRepliesRead.mockRejectedValueOnce({ statusCode: 503 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await open();
    all().find((n) => n.type === 'ScrollView')!.props.refreshControl.props.onRefresh();
    await settle();
    expect(h.tickets.markTicketRepliesRead).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe('resolving', () => {
  it('opens the box with one tap, without an error, and resolves with its own button', async () => {
    h.tickets.changeTicketStatus.mockResolvedValue({ status: 'resolved' });
    await open();
    await tap('Resolved');
    expect(h.toast).not.toHaveBeenCalled();
    expect(texts()).toContain(NOTE);
    expect(button('Resolve ticket')!.props.disabled).toBe(true);
    await tap('Resolved');
    expect(byLabel(NOTE)).toBeDefined();
    type(NOTE, ' New toner. ');
    button('Resolve ticket')!.props.onPress();
    button('Resolve ticket')!.props.onPress();
    await settle();
    expect(h.tickets.changeTicketStatus).toHaveBeenCalledExactlyOnceWith('k1', 'resolved', 'New toner.');
    expect(byLabel(NOTE)).toBeUndefined();
  });

  it('says that it failed also when the person has left the page', async () => {
    const post = later();
    h.tickets.changeTicketStatus.mockReturnValue(post.promise);
    await open();
    await tap('Resolved');
    type(NOTE, 'New toner.');
    await tap('Resolve ticket');
    unmount();
    post.reject({ statusCode: 409, message: 'Checklist is not done.' });
    await settle();
    expect(h.toast).toHaveBeenCalledWith({ kind: 'error', text: 'Status not confirmed. Checklist is not done.' });
  });

  it('keeps the note when the server refuses, and shows its sentence', async () => {
    h.tickets.changeTicketStatus.mockRejectedValue({ statusCode: 409, message: 'Checklist is not done.' });
    await open();
    await tap('Resolved');
    type(NOTE, 'New toner.');
    await tap('Resolve ticket');
    expect(texts()).toContain('Checklist is not done.');
    expect(byLabel(NOTE)!.props.value).toBe('New toner.');
  });
});

describe('live chat', () => {
  it('does not turn an internal note that is only a photo into a reply', async () => {
    h.upload.mockResolvedValue({ id: 'att1' });
    await open();
    await tap('Camera');
    h.live = { state: { kind: 'live' }, actions: { join: vi.fn() } };
    draw();
    await settle();
    expect(button('Add internal note')).toBeDefined();
    expect(button('Send reply')).toBeUndefined();
  });

  it('still opens an empty composer for a reply', async () => {
    await open();
    h.live = { state: { kind: 'live' }, actions: { join: vi.fn() } };
    draw();
    await settle();
    expect(button('Send reply')).toBeDefined();
  });
});

describe('drafts', () => {
  it('does not let an internal note become a reply while it is being sent', async () => {
    const post = later();
    h.tickets.addTicketComment.mockReturnValue(post.promise);
    await open();
    type(COMPOSER, 'door code');
    await tap('Add internal note');
    await tap('Reply');
    post.reject(timeout());
    await settle();
    expect(button('Add internal note')).toBeDefined();
    expect(button('Send reply')).toBeUndefined();
  });

  it('does not call a comment unrefreshed when a newer read took over', async () => {
    h.tickets.addTicketComment.mockResolvedValue(reply('c9'));
    h.tickets.changeTicketStatus.mockResolvedValue({ status: 'pending' });
    await open();
    type(COMPOSER, 'first');
    const slow = later();
    h.tickets.getTicket.mockReturnValueOnce(slow.promise);
    await tap('Add internal note');
    const newer = later();
    h.tickets.getTicket.mockReturnValueOnce(newer.promise);
    await tap('Pending');
    slow.resolve(ticket('c1'));
    await settle();
    newer.resolve(ticket('c1', 'c9'));
    await settle();
    expect(h.toast).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'error' }));
  });

  it('brings back the text, its visibility and the resolution note, without the keyboard', async () => {
    await open();
    type(COMPOSER, 'door code is wrong');
    await tap('Resolved');
    type(NOTE, 'half a note');
    unmount();
    // A reply notification must not turn the internal note into a reply.
    h.params = { ticketId: 'k1', composeMode: 'reply' };
    await open();
    expect(byLabel(COMPOSER)!.props.value).toBe('door code is wrong');
    expect(byLabel(NOTE)!.props.value).toBe('half a note');
    expect(byLabel(NOTE)!.props.autoFocus).toBe(false);
  });

  it('shows one account nothing of another', async () => {
    await open();
    type(COMPOSER, 'mine');
    unmount();
    h.userId = 'u2';
    h.store.dispatch({ type: 'again' });
    await open();
    expect(byLabel(COMPOSER)!.props.value).toBe('');
  });

  it('keeps what is typed during the send, and sends once', async () => {
    const post = later();
    h.tickets.addTicketComment.mockReturnValue(post.promise);
    await open();
    type(COMPOSER, 'first');
    const send = button('Add internal note')!.props.onPress;
    send();
    send();
    draw();
    type(COMPOSER, 'first and second');
    post.resolve(reply('c9'));
    await settle();
    expect(h.tickets.addTicketComment).toHaveBeenCalledExactlyOnceWith('k1', 'first', false, []);
    expect(byLabel(COMPOSER)!.props.value).toBe('and second');
  });

  it('does not offer the text again on a page that was reopened during the send', async () => {
    const post = later();
    h.tickets.addTicketComment.mockReturnValue(post.promise);
    await open();
    type(COMPOSER, 'first');
    await tap('Add internal note');
    unmount();
    await open();
    expect(byLabel(COMPOSER)!.props.value).toBe('first');
    expect(button('Add internal note')).toBeUndefined();
    post.resolve(reply('c9'));
    await settle();
    expect(byLabel(COMPOSER)!.props.value).toBe('');
    unmount();
    await open();
    expect(byLabel(COMPOSER)!.props.value).toBe('');
  });

  it('says after a time limit that it may be saved, and reads the ticket again', async () => {
    h.tickets.addTicketComment.mockRejectedValue(timeout());
    await open();
    type(COMPOSER, 'first');
    h.tickets.getTicket.mockResolvedValue(ticket('c1', 'c9'));
    await tap('Add internal note');
    expect(texts()).toContain('It may already be saved. Check the conversation before you try again.');
    expect(texts()).toContain('text c9');
    expect(byLabel(COMPOSER)!.props.value).toBe('first');
  });
});

describe('the timer button', () => {
  const other = { id: 'B', ticketId: 'k2', startedAt: '2026-08-30T09:00:00.000Z', description: null };

  it('starts here while a timer runs on another ticket', async () => {
    h.time.startTimer.mockResolvedValue({ id: 'N', ticketId: 'k1', startedAt: '2026-08-30T09:40:00.000Z', description: null });
    h.store.dispatch(runningTimerAdopted(other as never));
    await open();
    expect(button('Stop timer')).toBeUndefined();
    await tap('Start timer here');
    expect(h.time.startTimer).toHaveBeenCalledTimes(1);
    expect(h.time.stopTimer).not.toHaveBeenCalled();
    expect(h.store.getState().time.running).toMatchObject({ id: 'N', ticketId: 'k1' });
    expect(button('Stop timer')).toBeDefined();
  });

  it('asks once about a non-billable start and does not stop the other timer twice', async () => {
    h.time.startTimer.mockRejectedValueOnce(Object.assign(new Error('no'), { code: 'APPROVAL_REQUIRED', status: 409 }));
    h.time.startTimer.mockResolvedValueOnce({ id: 'N', ticketId: 'k1', startedAt: '2026-08-30T09:40:00.000Z', description: null });
    h.store.dispatch(runningTimerAdopted(other as never));
    await open();
    await tap('Start timer here');
    expect(h.store.getState().time.running).toMatchObject({ id: 'B' });
    const buttons = h.alert.mock.calls[0]?.[2];
    buttons[1].onPress();
    await settle();
    expect(h.time.startTimer).toHaveBeenLastCalledWith(expect.objectContaining({ isBillable: false }));
    expect(h.store.getState().time.running).toMatchObject({ id: 'N' });
    expect(h.time.stopTimer).not.toHaveBeenCalled();
  });
});
