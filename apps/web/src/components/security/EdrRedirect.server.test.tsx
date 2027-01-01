// @vitest-environment node
// The server renders the page first, and never sees the hash.
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import EdrRedirect from './EdrRedirect';

it('renders nothing on the server, and reads no address there', () => {
  expect(typeof window).toBe('undefined');
  expect(renderToString(<EdrRedirect />)).toBe('');
});
