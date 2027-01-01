// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import TrustProbationBanner from './TrustProbationBanner';

// It stands in the frame of every page, which the server renders first.
it('renders on the server, and shows nothing there', () => {
  expect(typeof window).toBe('undefined');
  expect(renderToString(<TrustProbationBanner />)).toBe('');
});
