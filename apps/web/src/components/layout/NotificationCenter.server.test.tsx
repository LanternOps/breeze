// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import '../../lib/i18n';
import NotificationCenter from './NotificationCenter';

it('renders the bell on the server, where there is no browser to read from', () => {
  expect(typeof window).toBe('undefined');
  expect(renderToString(<NotificationCenter />)).toContain('aria-haspopup="dialog"');
});
