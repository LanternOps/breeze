// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));

import { fetchWithAuth } from '../../stores/auth';
import SignedAgreementsPage from './SignedAgreementsPage';
import TemplatesPage from './TemplatesPage';

it.each([
  ['the agreement templates', () => <TemplatesPage />, 'Agreement templates'],
  ['the signed agreements', () => <SignedAgreementsPage />, 'Signed agreements'],
])('%s render on the server and ask for nothing there', (_name, page, heading) => {
  expect(renderToString(page())).toContain(heading);
  expect(fetchWithAuth).not.toHaveBeenCalled();
});
