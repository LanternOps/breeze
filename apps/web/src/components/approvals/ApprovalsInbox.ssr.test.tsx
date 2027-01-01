// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));

import { fetchWithAuth } from '../../stores/auth';
import ApprovalsInbox from './ApprovalsInbox';

it('renders on the server, where there is no address, and asks for nothing there', () => {
  expect(renderToString(<ApprovalsInbox />)).toContain('Action approvals');
  expect(fetchWithAuth).not.toHaveBeenCalled();
});
