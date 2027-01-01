// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import { useSiteLimit } from './siteLimit';

function Limit() {
  return <p>{useSiteLimit()}</p>;
}

it('is unknown while the page is drawn on the server, where there is no window', () => {
  expect(typeof window).toBe('undefined');
  expect(renderToString(<Limit />)).toBe('<p>unknown</p>');
});
