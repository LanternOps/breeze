import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const auth = vi.hoisted(() => ({ user: {} as Record<string, unknown> }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (s: unknown) => unknown) => selector(auth), { getState: () => auth }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { ActionMenu } from '../shared/ActionMenu';
import { fetchWithAuth } from '../../stores/auth';
import { useReportActions, type ActionableReport } from './reportActions';

const request = vi.mocked(fetchWithAuth);
const REPORT: ActionableReport = { id: 'r-1', name: 'Fleet', type: 'device_inventory', portalSelfService: false };
const done = vi.fn();

function Host({ report = REPORT }: { report?: ActionableReport }) {
  const actions = useReportActions({ onGenerated: done, onDeleted: done });
  return (
    <>
      <ActionMenu label="More" items={actions.items(report)} testId="menu" />
      {actions.dialog}
    </>
  );
}
const open = async () => {
  await userEvent.setup().click(screen.getByTestId('menu'));
};

beforeEach(() => {
  vi.clearAllMocks();
  auth.user = { permissions: [{ resource: '*', action: '*' }] };
  request.mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) } as unknown as Response);
});

describe('actions of a report', () => {
  it('link Edit to the page of the report', async () => {
    render(<Host />);
    await open();
    expect(screen.getByTestId('report-edit-r-1')).toHaveAttribute('href', '/reports/r-1/edit');
  });

  it('do not speak of a missing permission while the permissions are still read', async () => {
    auth.user = {};
    render(<Host />);
    await open();
    expect(screen.getByTestId('report-edit-r-1')).not.toHaveTextContent('permission');
  });

  it('ask before Delete, naming the report and its runs, and delete the report the question was about', async () => {
    const { rerender } = render(<Host />);
    await open();
    await userEvent.setup().click(screen.getByTestId('report-delete-r-1'));
    expect(screen.getByTestId('report-delete-dialog')).toHaveTextContent('"Fleet" is deleted with all its runs');
    expect(request).not.toHaveBeenCalled();
    rerender(<Host report={{ ...REPORT, id: 'r-2', name: 'Other' }} />);
    expect(screen.getByTestId('report-delete-dialog')).toHaveTextContent('"Fleet"');
    await userEvent.setup().click(screen.getByTestId('report-delete-confirm'));
    await waitFor(() => expect(done).toHaveBeenCalledTimes(1));
    expect(request).toHaveBeenCalledWith('/reports/r-1', { method: 'DELETE' });
  });

  it.each([
    ['a report in the customer portal', { portalSelfService: true }, 'customer portal', ['generate', 'edit', 'delete']],
    ['a report of the AI schedule', { type: 'ai_org_narrative' as const }, 'AI schedule', ['generate', 'edit', 'delete']],
    ['a copy of a multi-org report', { seriesId: 's-1' }, 'multi-org report', ['delete']],
  ])('of %s are shown as refused, with the reason', async (_name, over, reason, refused) => {
    render(<Host report={{ ...REPORT, ...over }} />);
    await open();
    for (const id of ['generate', 'edit', 'delete']) {
      const item = screen.getByTestId(`report-${id}-r-1`);
      if (!refused.includes(id)) expect(item).not.toHaveAttribute('aria-disabled');
      else {
        expect(item).toHaveAttribute('aria-disabled', 'true');
        expect(item).toHaveTextContent(reason);
      }
    }
  });

  it('are not offered without the permission of the route', async () => {
    auth.user = { permissions: [{ resource: 'reports', action: 'read' }, { resource: 'reports', action: 'write' }] };
    render(<Host />);
    await open();
    expect(screen.getByTestId('report-generate-r-1')).not.toHaveAttribute('aria-disabled');
    expect(screen.getByTestId('report-delete-r-1')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('report-delete-r-1')).toHaveTextContent('permission');
    act(() => screen.getByTestId('report-delete-r-1').click());
    expect(screen.queryByTestId('report-delete-dialog')).toBeNull();
  });
});
