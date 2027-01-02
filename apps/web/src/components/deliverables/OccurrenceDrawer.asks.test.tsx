import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { expectAsks, expectClosesFreely, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';
import { useAuthStore } from '../../stores/auth';
import type { Deliverable } from '../../lib/api/serviceDeliverables';
import OccurrenceDrawer from './OccurrenceDrawer';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const occurrence = {
  id: 'oc-1', periodStart: '2026-09-01', periodEnd: '2026-09-30', dueAt: '2026-10-12', originalDueAt: '2026-10-12', status: 'open',
  ticketId: null, evidence: [], checklist: null, late: false, deliveryNote: null, waivedReason: null,
};
const res = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const onClose = vi.fn();
const fetcher = vi.fn();
const win = { named: /Occurrences/, onClose, cancel: () => screen.getByTestId('occurrence-drawer-close') };
const press = (testId: string) => fireEvent.click(screen.getByTestId(testId));
beforeEach(async () => {
  vi.clearAllMocks();
  useAuthStore.setState({ tokens: null, user: { id: 'u1', permissions: [{ resource: 'contracts', action: 'write' }] } as never });
  fetcher.mockResolvedValue(res({ data: [occurrence] }));
  render(<OccurrenceDrawer fetcher={fetcher} orgId="org-1" deliverable={{ id: 'd-1', name: 'Report', leadDays: 7, anchorDueDate: '2026-10-12' } as Deliverable} onClose={onClose} />);
  await screen.findByTestId('occurrence-row-oc-1');
});

it.each([['deliver', 'Delivery note'], ['waive', 'Reason']])('asks before the text of %s is lost', async (kind, label) => {
  press(`occurrence-${kind}-oc-1`);
  expectClosesFreely(win);
  fireEvent.change(screen.getByRole('textbox', { name: new RegExp(label) }), { target: { value: 'Sent by mail' } });
  await expectAsks(win);
  press('occurrence-action-cancel');
  expectClosesFreely(win);
});

it('asks for another date, not for the one of the occurrence', async () => {
  press('occurrence-reschedule-oc-1');
  expectClosesFreely(win);
  fireEvent.change(document.querySelector('input[type="date"]')!, { target: { value: '2026-11-01' } });
  await expectAsks(win);
});

it('stays while it saves, keeps the text after a refusal, and asks nothing after the save', async () => {
  press('occurrence-waive-oc-1');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Not needed' } });
  let answer!: (r: Response) => void;
  fetcher.mockImplementation(() => new Promise((r) => { answer = r; }));
  press('occurrence-action-save');
  expectStays(win);
  await act(async () => answer(res({ error: 'no' }, 500)));
  expect(screen.getByRole('textbox')).toHaveValue('Not needed');
  expect(pageAsks()).toBe(true);
  press('occurrence-action-save');
  await act(async () => answer(res({ data: { ...occurrence, status: 'waived' } })));
  expectClosesFreely(win);
});
