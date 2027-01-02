// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));

import { fetchWithAuth } from '../../stores/auth';
import AiForOfficePage from './AiForOfficePage';

it('AI for Office renders on the server: the head, the tabs, and no tab before the address is known', () => {
  const html = renderToString(<AiForOfficePage />);
  expect(html).toContain('ai-office-tab-orgs');
  expect(html).toContain('ai-office-tab-loading');
  expect(html).not.toContain('ai-office-orgs');
  expect(fetchWithAuth).not.toHaveBeenCalled();
});
