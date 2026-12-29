// @vitest-environment node
/**
 * The list and the editor are rendered on the server first: neither may read
 * `window`, `location` or storage while it renders. jsdom has a window, so
 * the other tests of these pages would not notice.
 */
import '@/lib/i18n';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.mock('../../stores/featuresStore', () => ({ useFlowsGate: () => ({ enabled: true, loaded: true }) }));

import FlowEditorPage from './editor/FlowEditorPage';
import FlowsPage from './FlowsPage';

it('runs without a window', () => {
  expect(typeof window).toBe('undefined');
});

it('renders the list on the server', () => {
  expect(renderToString(<FlowsPage />)).toContain('data-testid="flows-page"');
});

it('renders the form of a new flow on the server, with its title and tabs', () => {
  const html = renderToString(<FlowEditorPage />);
  expect(html).toContain('New flow');
  expect(html).toContain('id="flow-editor-tab-');
});

it('renders the editor of a stored flow on the server', () => {
  expect(renderToString(<FlowEditorPage flowId="f1" />)).not.toBe('');
});
