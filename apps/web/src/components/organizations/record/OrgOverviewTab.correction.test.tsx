import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import OrgOverviewTab from './OrgOverviewTab';
import type { OrgFetch } from './orgRecordFetch';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

const base = {
  action: 'device.update',
  timestamp: '2026-12-27T10:00:00.000Z',
  user: { id: 'u1', name: 'Dana Admin', email: 'dana@example.com', role: 'user' },
  resource: { type: 'device', id: 'd1', name: 'WS-01' },
  result: 'success',
  details: {},
  correction: null,
  corrects: null,
};
const corrected = (outcome: string) => ({ ...base, id: 'first', correction: { id: 'second', outcome, part: 'request' } });
const correcting = {
  ...base, id: 'second', action: 'audit.entry.corrected', result: 'failure',
  corrects: { id: 'first', action: 'device.update', outcome: 'not_saved' },
};

async function rows(...data: unknown[]) {
  const orgFetch = vi.fn(async (path: string) => new Response(
    JSON.stringify(path.includes('/audit-logs') ? { data } : { data: [] }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )) as unknown as OrgFetch;
  render(
    <OrgOverviewTab orgId="org-1" orgFetch={orgFetch} summary={{ orgId: 'org-1', sites: { count: 1 }, lastActivityAt: null }} summaryFailed={false} />,
  );
  return within(await screen.findByTestId('org-overview-activity')).findAllByRole('listitem');
}

describe('OrgOverviewTab: corrected and correcting audit entries', () => {
  it.each(['not_saved', 'unknown'])('marks a corrected entry (%s)', async (outcome) => {
    const [row] = await rows(corrected(outcome));
    expect(within(row!).getByText('Updated device')).toBeInTheDocument();
    expect(within(row!).getByTestId('audit-correction-mark')).toHaveAttribute('data-outcome', outcome);
    expect(within(row!).queryByTestId('audit-corrects-note')).toBeNull();
  });

  it('says what a correcting entry corrects, without a word of failure', async () => {
    const [row] = await rows(correcting);
    expect(within(row!).getByText('Correction of an earlier entry')).toBeInTheDocument();
    expect(within(row!).getByTestId('audit-corrects-note')).toHaveTextContent(/^Corrects the entry: Updated device$/);
    expect(within(row!).queryByTestId('audit-correction-mark')).toBeNull();
    expect(row!.textContent).not.toMatch(/fail/i);
    expect(row!.innerHTML).not.toContain('destructive');
  });

  it('shows other entries unmarked, also when an older server sends no such fields', async () => {
    const { correction: _a, corrects: _b, ...old } = base;
    const list = await rows({ ...base, id: 'ok' }, { ...base, id: 'bad', result: 'failure' }, { ...old, id: 'old' });
    expect(list).toHaveLength(3);
    for (const row of list) expect(within(row).getByText('Updated device')).toBeInTheDocument();
    expect(screen.queryByTestId('audit-correction-mark')).toBeNull();
    expect(screen.queryByTestId('audit-corrects-note')).toBeNull();
  });
});

describe('OrgOverviewTab: how an entry ended', () => {
  it('says so when it did not succeed, and draws nothing for a success', async () => {
    const list = await rows({ ...base, id: 'ok' }, { ...base, id: 'bad', result: 'failure' }, { ...base, id: 'no', result: 'denied' }, { ...base, id: 'sent', result: 'dispatched' });
    expect(list.map((row) => within(row).queryByTestId('audit-result')?.textContent ?? null)).toEqual([null, 'Failed', 'Denied', 'Sent']);
  });
});
