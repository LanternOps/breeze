// @vitest-environment node
/** The dock is part of every page's frame, which is rendered on the server first. */
import '@/lib/i18n';
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import DockShell from './DockShell';

it('draws the closed dock on the server, without a window', () => {
  expect(typeof window).toBe('undefined');
  expect(renderToString(<DockShell />)).toContain('data-testid="right-dock"');
});
