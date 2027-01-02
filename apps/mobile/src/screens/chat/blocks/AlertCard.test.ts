import { expect, it, vi } from 'vitest';

const colors = vi.hoisted(() => ({ deny: '#d00', warning: '#da0', quiet: '#888' }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()), ...(await import('../screenHarness')).hooks,
}));
vi.mock('react-native', () => ({ Pressable: 'Pressable', Text: 'Text', View: 'View' }));
vi.mock('@react-navigation/native', () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock('../../../theme', () => ({
  useApprovalTheme: () => ({}),
  palette: { deny: { base: colors.deny }, warning: { base: colors.warning }, dark: { textLo: colors.quiet } },
  radii: {}, spacing: {}, type: {},
}));
vi.mock('../../../lib/motion', () => ({ haptic: { tap: vi.fn() } }));

import { mount } from '../screenHarness';
import { AlertCard } from './AlertCard';

it.each([
  ['critical', colors.deny],
  ['high', colors.warning],
  ['medium', colors.warning],
  ['low', colors.quiet],
  ['info', colors.quiet],
  [null, colors.quiet],
])('the dot of a %s alert has the colour of its step in the shared rule', (severity, color) => {
  const card = mount(() => AlertCard({ alert: { title: 'Disk', severity } }));
  const dots = card.find((n) => n.type === 'View' && n.props.style?.backgroundColor !== undefined);
  expect(dots.map((n) => n.props.style.backgroundColor)).toEqual([color]);
});
