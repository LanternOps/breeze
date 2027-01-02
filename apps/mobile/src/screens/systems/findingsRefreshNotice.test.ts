import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ listFindings: vi.fn(), getFinding: vi.fn() }));
vi.mock('react', async (original) => {
  const { reactHooks } = await import('../tickets/miniReact.testkit');
  return {
    ...(await original<object>()),
    ...reactHooks,
    useReducer: (reduce: (s: unknown, e: unknown) => unknown, initial: unknown) => {
      const [state, set] = reactHooks.useState(initial);
      return [state, reactHooks.useCallback((event: unknown) => set((s: unknown) => reduce(s, event)), [])];
    },
  };
});
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', Pressable: 'Pressable', RefreshControl: 'RefreshControl',
  ScrollView: 'ScrollView', Text: 'Text', View: 'View',
}));
vi.mock('@react-navigation/native', () => {
  const navigation = { navigate: vi.fn(), setOptions: vi.fn() };
  return { useNavigation: () => navigation };
});
vi.mock('../../theme', () => {
  const any: unknown = new Proxy({}, { get: () => any });
  return { palette: any, radii: any, spacing: any, type: any, useApprovalTheme: () => any };
});
vi.mock('../../lib/errorReporting', () => ({ safeReportInternalError: vi.fn() }));
vi.mock('../../components/toast/ToastHost', () => ({ useToast: () => ({ show: vi.fn() }) }));
vi.mock('../../services/api', () => ({ getDevice: vi.fn() }));
vi.mock('../../services/findings', () => ({
  isFindingNotFound: () => false, listFindings: h.listFindings, getFinding: h.getFinding, patchFinding: vi.fn(),
}));
vi.mock('./components/SeverityPill', () => ({ SeverityPill: 'SeverityPill' }));
vi.mock('./components/FindingDismissSheet', () => ({ FindingDismissSheet: 'FindingDismissSheet' }));
vi.mock('./components/RefreshNotice', () => ({ RefreshNotice: 'RefreshNotice' }));

import { all, mount, settle, unmount } from '../tickets/miniReact.testkit';
import { FindingDetailScreen } from './FindingDetailScreen';
import { FindingsListScreen } from './FindingsListScreen';

const finding = {
  id: 'f1', title: 'Old agents', status: 'open', severity: 'high', deviceCount: 1, summary: null,
  lastSeenAt: '2026-10-01T00:00:00Z', firstSeenAt: '2026-10-01T00:00:00Z', createdAt: '2026-10-01T00:00:00Z', members: [],
};
const pull = () => all().find((n) => n.type === 'ScrollView')!.props.refreshControl.props.onRefresh();
const notice = () => all().find((n) => n.type === 'RefreshNotice');

beforeEach(() => vi.clearAllMocks());
afterEach(() => unmount());

describe('a failed refresh of the findings', () => {
  it.each([
    ['list', FindingsListScreen, { orgId: 'o1', orgName: 'Example Org' }, h.listFindings,
      { findings: [finding], total: 1 }, 'Could not refresh the findings. What you see may be out of date.'],
    ['detail', FindingDetailScreen, { findingId: 'f1' }, h.getFinding,
      finding, 'Could not refresh this finding. What you see may be out of date.'],
  ])('is said as on the other pages, with another try (%s)', async (_name, Screen, params, read, answer, text) => {
    read.mockResolvedValueOnce(answer).mockRejectedValueOnce(new Error('HTTP 500')).mockResolvedValue(answer);
    mount(Screen, { route: { params } });
    await settle();
    expect(notice()).toBeUndefined();
    pull();
    await settle();
    expect(notice()!.props.text).toBe(text);
    notice()!.props.onRetry();
    await settle();
    expect(read).toHaveBeenCalledTimes(3);
    expect(notice()).toBeUndefined();
  });
});
