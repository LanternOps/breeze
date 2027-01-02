// @vitest-environment node
import '@/lib/i18n';
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import DeviceGroupsPage from './DeviceGroupsPage';

it('renders on the server, where there is no window', () => {
  expect(typeof window).toBe('undefined');
  expect(renderToString(<DeviceGroupsPage />)).toContain('Loading device groups');
});
