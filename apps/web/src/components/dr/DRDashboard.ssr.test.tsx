// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import DRDashboard from './DRDashboard';

vi.mock('@/hooks/useOrgScope', () => {
  const scope = () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null });
  return { useOrgScope: scope, getOrgScope: scope, orgScopeKey: () => 'org-1' };
});

describe('the Disaster Recovery page on the server', () => {
  it('renders without a window, an address or storage', () => {
    expect(typeof window).toBe('undefined');
    expect(renderToString(<DRDashboard />)).toContain('Disaster Recovery');
  });
});
