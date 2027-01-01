// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import RunsListPage from './RunsListPage';

it('is drawn on the server, where there is no address and no storage', () => {
  expect(typeof window).toBe('undefined');
  expect(renderToString(<RunsListPage />)).toContain('Agent runs');
});
