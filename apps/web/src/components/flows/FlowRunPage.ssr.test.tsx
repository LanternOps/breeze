// @vitest-environment node
/** The page is rendered on the server first: it may not read `window`, `location` or storage while it renders. */
import '@/lib/i18n';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.mock('../../stores/featuresStore', () => ({ useFlowsGate: () => ({ enabled: true, loaded: true }) }));

import FlowRunPage from './FlowRunPage';

it('draws the loading state of the record on the server, without a window', () => {
  expect(typeof window).toBe('undefined');
  const html = renderToString(<FlowRunPage runId="run-1" />);
  expect(html).toContain('data-testid="flow-run-loading"');
  expect(html).toContain('Flow run</h1>');
});
