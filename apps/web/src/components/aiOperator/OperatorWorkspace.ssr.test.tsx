/** The page is rendered on the server first, where there is no window, document or storage. */
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

import OperatorWorkspace from './OperatorWorkspace';

describe('OperatorWorkspace on the server', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('draws the filters of the tasks with nothing chosen', () => {
    // The setup of the tests needs a window, so it is taken away here and not by the node environment.
    for (const name of ['window', 'document', 'location', 'localStorage', 'sessionStorage']) vi.stubGlobal(name, undefined);
    const html = renderToString(<OperatorWorkspace />);
    expect(html).toContain('data-testid="operator-task-list-search"');
    expect(html).toContain('data-testid="operator-task-list-waiting"');
  });
});
