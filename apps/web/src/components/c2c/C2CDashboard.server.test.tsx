// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/useOrgScope', () => {
  const read = () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null });
  return { useOrgScope: read, getOrgScope: read };
});
vi.mock('../shared/FeatureGate', () => ({ default: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

import C2CDashboard from './C2CDashboard';

describe('Cloud Backup on the server', () => {
  it('draws its frame without a window: the header, the tabs and the first list', () => {
    expect(typeof window).toBe('undefined');
    const html = renderToString(<C2CDashboard />);
    expect(html).toContain('Cloud-to-Cloud Backup');
    expect(html).toContain('c2c-connections-list');
  });
});
