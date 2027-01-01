import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  connected: true,
  toast: vi.fn(),
  create: vi.fn(),
  navigation: { replace: vi.fn(), popTo: vi.fn() },
  store: null as any,
}));
vi.mock('react', async (original) => ({
  ...(await original<object>()),
  ...(await import('./miniReact.testkit')).reactHooks,
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', KeyboardAvoidingView: 'KeyboardAvoidingView', Pressable: 'Pressable',
  ScrollView: 'ScrollView', Text: 'Text', TextInput: 'TextInput', View: 'View',
  Keyboard: { dismiss: vi.fn() }, Platform: { OS: 'ios' }, StyleSheet: { create: (s: unknown) => s },
}));
vi.mock('@react-navigation/native', () => ({ useNavigation: () => h.navigation }));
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
vi.mock('../../services/tickets', async (original) => ({ ...(await original<object>()), createTicket: h.create }));
vi.mock('../../services/organizations', () => ({
  listOrganizations: async () => ({ orgs: [{ id: 'o1', name: 'One' }, { id: 'o2', name: 'Two' }], total: 2 }),
}));
vi.mock('../../services/orgContacts', () => ({ listOrgContacts: async () => [] }));
vi.mock('../../services/users', () => ({ listAssignableUsers: async () => [] }));
vi.mock('../../lib/useNetworkConnected', () => ({ useNetworkConnected: () => h.connected }));
vi.mock('../../lib/errorReporting', () => ({ reportInternalError: vi.fn(), safeReportInternalError: vi.fn() }));
vi.mock('../../components/toast/ToastHost', () => ({ useToast: () => ({ show: h.toast }) }));
vi.mock('./components/OrgPickerSheet', () => ({ OrgPickerSheet: 'OrgPickerSheet' }));
vi.mock('./components/ContactPickerSheet', () => ({ ContactPickerSheet: 'ContactPickerSheet' }));
vi.mock('./components/AssigneePickerSheet', () => ({ AssigneePickerSheet: 'AssigneePickerSheet' }));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { configureStore } from '@reduxjs/toolkit';
import ticketsReducer, { setQueue } from '../../store/ticketsSlice';
import { all, byLabel, draw, mount, settle, tap, texts, unmount } from './miniReact.testkit';
import { clearTicketDrafts } from './ticketDrafts';
import { CreateTicketScreen } from './CreateTicketScreen';

const MAYBE = 'It may already be saved. Check the list before you try again.';
const type = (label: string, text: string) => { byLabel(label)!.props.onChangeText(text); draw(); };
const subject = () => byLabel('Subject')!.props.value;
async function open() {
  mount(CreateTicketScreen);
  await settle();
}
async function fill() {
  await open();
  all().find((n) => n.type === 'OrgPickerSheet')!.props.onSelect('o2');
  draw();
  type('Subject', 'Printer is down');
  type('Description', 'since Monday');
  await settle();
}
const send = async () => {
  byLabel('Create ticket')!.props.onPress();
  draw();
  await settle();
};

beforeEach(async () => {
  vi.clearAllMocks();
  await AsyncStorage.clear();
  await clearTicketDrafts();
  h.connected = true;
  h.store = configureStore({
    reducer: { tickets: ticketsReducer, auth: () => ({ user: { id: 'u1', name: 'A', email: 'a@example.com' } }) },
  });
});
afterEach(() => unmount());

describe('CreateTicketScreen', () => {
  it('comes back with everything that was typed and chosen, and can start over', async () => {
    await fill();
    unmount();
    await open();
    expect(subject()).toBe('Printer is down');
    expect(byLabel('Description')!.props.value).toBe('since Monday');
    expect(texts()).toEqual(expect.arrayContaining(['Draft restored', 'Two']));
    await tap('Start over');
    expect(subject()).toBe('');
    unmount();
    await open();
    expect(texts()).not.toContain('Draft restored');
  });

  it('sends once for two taps, opens the ticket, and leaves no draft', async () => {
    h.create.mockResolvedValue({ id: 'k9' });
    await fill();
    const press = byLabel('Create ticket')!.props.onPress;
    press();
    press();
    draw();
    await settle();
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.navigation.replace).toHaveBeenCalledExactlyOnceWith('TicketDetail', { ticketId: 'k9' });
    unmount();
    await open();
    expect(subject()).toBe('');
  });

  it('says after a time limit that it may be saved, and leads to the list', async () => {
    h.create.mockRejectedValue(Object.assign(new Error('Request timed out after 15000ms'), { name: 'FetchTimeoutError' }));
    h.store.dispatch(setQueue('closed'));
    await fill();
    await send();
    expect(texts()).toContain(MAYBE);
    await tap('Open ticket list');
    expect(h.navigation.popTo).toHaveBeenCalledExactlyOnceWith('Tickets');
    expect(h.store.getState().tickets).toMatchObject({ queue: 'open', assignee: 'all', replies: null });
    unmount();
    await open();
    expect(subject()).toBe('Printer is down');
    expect(texts()).toContain(MAYBE);
  });

  it('shows the sentence of a refusal, and not the warning', async () => {
    h.create.mockRejectedValue({ statusCode: 400, message: 'The organization is suspended.' });
    await fill();
    await send();
    expect(texts()).toContain('The organization is suspended.');
    expect(texts()).not.toContain(MAYBE);
    expect(subject()).toBe('Printer is down');
  });

  it('does not take the person away when the answer comes after they left', async () => {
    let answer!: (value: unknown) => void;
    h.create.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await fill();
    await send();
    unmount();
    answer({ id: 'k9' });
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.navigation.replace).not.toHaveBeenCalled();
    await open();
    expect(subject()).toBe('');
  });
});
