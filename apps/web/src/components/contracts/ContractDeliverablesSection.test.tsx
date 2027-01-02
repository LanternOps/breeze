import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((pick: (s: unknown) => unknown) => pick({ tokens: null }), { getState: () => ({ tokens: null }) }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../deliverables/DeliverableTable', () => ({ default: () => <div /> }));

import { fetchWithAuth } from '../../stores/auth';
import ContractDeliverablesSection from './ContractDeliverablesSection';

const res = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: '', json: async () => body }) as Response;
let answer!: (r: Response) => void;
beforeEach(() => {
  vi.mocked(fetchWithAuth).mockImplementation((_url: string, init?: RequestInit) =>
    (init?.method === 'POST' ? new Promise<Response>((r) => { answer = r; }) : Promise.resolve(res({ data: [] }))));
});

it('lets the three buttons go under the title and under each other on a narrow screen', () => {
  render(<ContractDeliverablesSection contractId="c-1" orgId="org-1" contractIsDraft />);
  // jsdom has no layout; the width itself is measured in a browser.
  const buttons = screen.getByTestId('contract-deliverables-add').parentElement!;
  expect(buttons.children).toHaveLength(3);
  expect(buttons).toHaveClass('flex-wrap');
  expect(buttons.parentElement).toHaveClass('flex-wrap');
});

it('the window for a new deliverable stays while it saves, also after a refusal, and closes again then', async () => {
  render(<ContractDeliverablesSection contractId="c-1" orgId="org-1" />);
  fireEvent.click(screen.getByTestId('contract-deliverables-add'));
  await act(async () => {});
  const panel = () => screen.queryByRole('dialog', { name: 'Add deliverable' });
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Monthly report' } });
  await act(async () => { fireEvent.click(screen.getByTestId('deliverable-form-save')); });
  fireEvent.keyDown(panel()!, { key: 'Escape' });
  expect(panel()).not.toBeNull();
  fireEvent.click(panel()!.parentElement!);
  expect(panel()).not.toBeNull();

  await act(async () => answer(res({ error: 'no' }, 400)));
  expect(screen.getByLabelText('Name')).toHaveValue('Monthly report');
  fireEvent.keyDown(panel()!, { key: 'Escape' });
  expect(panel()).toBeNull();
});
