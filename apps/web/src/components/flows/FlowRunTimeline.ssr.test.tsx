// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }),
}));

import { FlowRunTimeline } from './FlowRunTimeline';

describe('FlowRunTimeline on the server', () => {
  it('draws the steps closed, without the address', () => {
    const html = renderToString(
      <FlowRunTimeline
        runId="r1"
        orgId="org-1"
        definition={{ version: 1, name: 'n', trigger: { type: 'manual' }, inputs: [], steps: [{ id: 'list', tool: 'query_devices', input: {} }] } as never}
        steps={[{ id: 'row-list', stepId: 'list', itemIndex: null, attempt: 1, tool: 'query_devices', status: 'completed', approvalMode: 'none' } as never]}
      />,
    );
    expect(html).toContain('aria-expanded="false"');
  });
});
