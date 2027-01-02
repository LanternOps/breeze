/** Windows of the fleet findings ask before typed text is lost. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { expectAsks, expectClosesFreely, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';

const api = vi.hoisted(() => ({ getFinding: vi.fn(), patchFinding: vi.fn(), remediateFinding: vi.fn() }));
vi.mock('@/services/fleetFindings', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/fleetFindings')>()), ...api }));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(async () => ({
    ok: true, status: 200, json: async () => ({ data: [{ id: 's1', name: 'Clear temp files', language: 'powershell', category: 'x', osTypes: ['windows'] }] }),
  })),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./FindingMembersList', () => ({ FindingMembersList: () => null }));

import FindingDrawer from './FindingDrawer';
import FixPickerModal from './FixPickerModal';

const finding = {
  id: 'f1', orgId: 'o1', orgName: null, kind: 'reliability_offenders', status: 'open', severity: 'error', title: 'Repeat crashers', summary: null,
  evidence: {}, deviceCount: 1, firstSeenAt: '2026-08-01T10:00:00.000Z', lastSeenAt: '2026-08-07T10:00:00.000Z', dismissNotes: null, resolutionReason: null,
  members: [{ deviceId: 'd1', hostname: 'host-01', displayName: null, osType: 'windows' }], runs: [],
} as never;
const onClose = vi.fn();
const press = (testId: string) => fireEvent.click(screen.getByTestId(testId));
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
beforeEach(() => vi.clearAllMocks());

describe('the note of a dismissed finding', () => {
  const win = { named: 'Repeat crashers', onClose, cancel: () => screen.getByTestId('finding-drawer-close') };
  beforeEach(async () => {
    api.getFinding.mockResolvedValue(finding);
    render(<FindingDrawer findingId="f1" onClose={onClose} />);
    fireEvent.click(await screen.findByTestId('finding-dismiss'));
  });

  it('asks before it is lost, also while its field is folded', async () => {
    expectClosesFreely(win);
    type('finding-dismiss-notes', 'Known noise');
    press('finding-dismiss');
    expect(screen.queryByTestId('finding-dismiss-notes')).toBeNull();
    await expectAsks(win);
  });

  it('stays when the finding is only acknowledged: it can still be dismissed', async () => {
    type('finding-dismiss-notes', 'Known noise');
    api.patchFinding.mockResolvedValue({ id: 'f1', status: 'acknowledged' });
    await act(async () => { press('finding-ack'); });
    expect(screen.queryByTestId('finding-ack')).toBeNull();
    expect(screen.getByTestId('finding-dismiss-notes')).toHaveValue('Known noise');
    expect(pageAsks()).toBe(true);
  });

  it('stays while it is sent, keeps the note after a refusal, and asks nothing once dismissed', async () => {
    let settle!: { yes: (v: unknown) => void; no: (e: Error) => void };
    api.patchFinding.mockImplementation(() => new Promise((yes, no) => { settle = { yes, no }; }));
    type('finding-dismiss-notes', 'Known noise');
    press('finding-dismiss-confirm');
    expectStays(win);
    await act(async () => settle.no(new Error('no')));
    expect(screen.getByTestId('finding-dismiss-notes')).toHaveValue('Known noise');
    expect(pageAsks()).toBe(true);
    press('finding-dismiss-confirm');
    await act(async () => settle.yes({ id: 'f1', status: 'dismissed' }));
    expectClosesFreely(win);
  });
});

describe('the fix of a finding', () => {
  const win = { named: 'Remediate finding', onClose, cancel: () => screen.getByTestId('fix-picker-cancel') };
  beforeEach(() => { render(<FixPickerModal finding={finding} onClose={onClose} onRunStarted={() => {}} />); });

  it('asks before the name of the service is lost, on each step', async () => {
    press('fix-picker-action-restart_service');
    expectClosesFreely(win);
    type('fix-picker-service-name', 'Spooler');
    expect(pageAsks()).toBe(true);
    press('fix-picker-next');
    press('fix-picker-next');
    await expectAsks(win);
  });

  it('a chosen script, which can hold typed parameters, counts as well', async () => {
    press('fix-picker-action-script');
    press('fix-picker-choose-script');
    fireEvent.click(await screen.findByText('Clear temp files'));
    await screen.findByTestId('fix-picker-selected-script');
    await expectAsks(win);
  });

  it('stays while it is sent, and has nothing to lose behind the result', async () => {
    let answer!: (v: unknown) => void;
    api.remediateFinding.mockReturnValue(new Promise((r) => { answer = r; }));
    press('fix-picker-action-restart_service');
    type('fix-picker-service-name', 'Spooler');
    press('fix-picker-next');
    press('fix-picker-next');
    press('fix-picker-confirm');
    expectStays(win);
    await act(async () => answer({ runId: 'r1', targetCount: 0, skipped: [{ deviceId: 'd1', reason: 'site_denied' }] }));
    expectClosesFreely(win);
  });
});
