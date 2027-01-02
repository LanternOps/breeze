// @vitest-environment node
/** The menu is drawn on the server first: it reads no window there, and has no counts yet. */
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import NavCountLink, { COUNTED_ALERTS_HREF, COUNTED_TICKETS_HREF } from './NavCountLink';
import Sidebar from './Sidebar';

it('draws the menu, and a number with its link, without a browser', () => {
  expect(typeof window).toBe('undefined');
  expect(renderToString(<Sidebar currentPath="/" />)).toContain('Dashboard');
  expect(COUNTED_ALERTS_HREF).toMatch(/^\/alerts#filters=./);
  expect(renderToString(<NavCountLink href={COUNTED_TICKETS_HREF} label="2 open" shown="2" filled={false} />))
    .toContain('href="/tickets#queue=mine"');
});
