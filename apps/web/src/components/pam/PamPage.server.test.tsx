// @vitest-environment node
/** The page is rendered on the server first; jsdom has a window, so its other tests would not notice a read of it. */
import '@/lib/i18n';
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import PamPage from './PamPage';

it('renders on the server, on the Overview, without claiming to be offline', () => {
  expect(typeof window).toBe('undefined');
  const html = renderToString(<PamPage />);
  expect(html).toContain('data-testid="pam-heading"');
  expect(html).not.toContain('Offline');
  // Which tab the address names is not known here: the panel says that it is loading.
  expect(html).toContain('data-testid="pam-tab-loading"');
});
