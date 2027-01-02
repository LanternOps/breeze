import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import OrgTrustTab from './OrgTrustTab';
import type { OrgFetch } from './orgRecordFetch';

const code = vi.hoisted(() => ({ refuse: 1 }));
vi.mock('@/components/trustCenter/TrustCenterTab', () => {
  if (code.refuse-- > 0) throw new Error('the file is gone');
  return { default: ({ orgId }: { orgId: string }) => <h3>Trust Center of {orgId}</h3> };
});
afterEach(() => vi.restoreAllMocks());

it('says that the tab could not be loaded, and Retry brings it with the focus on its heading', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<OrgTrustTab orgId="org-1" orgFetch={vi.fn() as unknown as OrgFetch} />);
  expect(await screen.findByTestId('trust-code-error')).toHaveTextContent('reload the page');
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('heading', { name: 'Trust Center of org-1' })).toHaveFocus();
  expect(screen.queryByTestId('trust-code-error')).toBeNull();
});
