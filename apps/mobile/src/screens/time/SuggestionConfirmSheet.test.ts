import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react', async (original) => ({
  ...(await original<object>()),
  ...(await import('../tickets/miniReact.testkit')).reactHooks,
}));
vi.mock('react-native', () => ({
  Modal: 'Modal', Pressable: 'Pressable', Switch: 'Switch', Text: 'Text', TextInput: 'TextInput', View: 'View',
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('../../theme', () => ({ palette: { dark: {}, brand: {}, deny: {} }, radii: {}, spacing: {}, type: {} }));
vi.mock('../../store', () => ({ useAppDispatch: () => vi.fn() }));
vi.mock('../../store/timeSuggestionsSlice', () => ({}));
vi.mock('../../services/timeSuggestions', () => ({}));
vi.mock('../../services/timeSuggestionDrain', () => ({}));
vi.mock('../../services/timeEntryQueue', () => ({}));
vi.mock('../../lib/errorReporting', () => ({}));
vi.mock('../../lib/analytics', () => ({}));
vi.mock('../../lib/useTimeEntryBillingPermission', () => ({ useTimeEntryBillingPermission: () => true }));
vi.mock('./timeSuggestionCopy', () => ({ rowSummary: () => '', ticketChipLabel: () => '' }));

import { byLabel, draw, mount, unmount } from '../tickets/miniReact.testkit';
import { SuggestionConfirmSheet } from './SuggestionConfirmSheet';

afterEach(unmount);

it('the switch says "Billable"', () => {
  mount(SuggestionConfirmSheet, { suggestion: {}, timeZone: 'UTC', onClose: vi.fn(), onLogged: vi.fn() });
  const billable = () => byLabel('Billable');
  expect(billable()).toMatchObject({ type: 'Switch', props: { value: true } });
  billable()!.props.onValueChange(false);
  draw();
  expect(billable()!.props.value).toBe(false);
});
