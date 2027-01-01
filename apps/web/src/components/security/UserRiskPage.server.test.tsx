// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';

import UserRiskPage from './UserRiskPage';

it('has its title already in what the server sends', () => {
  expect(typeof window).toBe('undefined');
  const html = renderToString(<UserRiskPage />);
  expect(html).toMatch(/<h1[^>]*>User Risk/);
  expect(html).toContain('Review user risk scores');
});
