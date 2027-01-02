// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { BackupTabPanel, BackupTabStrip } from './BackupTabStrip';

it('renders on the server, where there is no window, with the open tab tied to its panel', () => {
  expect(typeof window).toBe('undefined');
  const html = renderToString(
    <>
      <BackupTabStrip activeTab="overview" visibleTabs={['overview', 'profiles']} selectTab={vi.fn()} />
      <BackupTabPanel activeTab="overview" visibleTabs={['overview', 'profiles']}>content</BackupTabPanel>
    </>,
  );
  expect(html).toContain('role="tablist"');
  const panel = /role="tabpanel" id="([^"]+)"/.exec(html)![1];
  expect(html).toContain(`aria-controls="${panel}"`);
});
