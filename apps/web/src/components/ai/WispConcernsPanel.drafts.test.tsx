/**
 * What is typed into a concern stays while the rail makes room for the dock:
 * the shell takes the panel down and draws it again.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  loadWispConcerns: vi.fn(),
  snoozeWispConcern: vi.fn(),
  dismissWispConcern: vi.fn(),
  resolveWispConcern: vi.fn(),
  feedbackWispConcern: vi.fn(),
}));
vi.mock('../../lib/wispConcernsApi', () => api);
vi.mock('../wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => true }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

import { useAuthStore } from '@/stores/auth';
import { useDockStore } from '@/stores/dockStore';
import { runLogoutHooks } from '@/stores/logoutHooks';
import { ActionError } from '@/lib/runAction';
import WispCompanionShell from '../wisp/WispCompanionShell';
import { useWispConcernDrafts } from './wispConcernDrafts';
import { WispConcernsPanel } from './WispConcernsPanel';

const concern = (id: string, extra: Record<string, unknown> = {}) => ({
  id, partnerId: 'p', orgId: 'o', subject: { kind: 'ticket', id: `t-${id}` }, summary: `Summary ${id}`,
  severity: 'high', status: 'open', evidence: {}, outcome: null, signature: null, childConcernIds: [],
  approvalIntentId: null, createdAt: new Date().toISOString(), updatedAt: '2026-10-01T00:00:00Z', resolvedAt: null,
  recipient: { nudgeCount: 1, snoozedUntil: null, digestOnly: false, feedback: null }, ...extra,
});
const list = (...concerns: unknown[]) => api.loadWispConcerns.mockResolvedValue({ concerns, needsYouCount: null });

const wisp = { grantId: 'g1', threadId: 't1', scopeOrgId: null, focusOrgId: null, focusOrgName: null, status: 'active' as const, expiresAt: '2026-12-01T00:00:00Z', summary: '', budgetCentsPerDay: 200, floorTickMinutes: 30, wideningAvailable: false };
const mount = async () => {
  const view = render(
    <WispCompanionShell testId="wisp-home" wisp={wisp} current={null} needsYouCount={1} column={<div />}
      rail={<WispConcernsPanel grantId="g1" threadId="t1" crossOrg />} />,
  );
  await screen.findAllByTestId('wisp-concern-row');
  return view;
};
/** Help opens in the dock and closes again: the rail goes and comes back. */
const makeRoom = async () => {
  act(() => useDockStore.setState({ shown: 'help' }));
  expect(screen.queryByTestId('wisp-concern-row')).toBeNull();
  act(() => useDockStore.setState({ shown: null }));
  await screen.findAllByTestId('wisp-concern-row');
};
const signIn = (id: string | null) => act(() => useAuthStore.setState({ user: id ? ({ id } as never) : null }));
const outcome = (id: string) => screen.queryByTestId(`wisp-concern-outcome-${id}`);
const note = (id: string) => screen.queryByTestId(`wisp-concern-feedback-note-${id}`);
const typeOutcome = (id: string, value: string) => {
  fireEvent.click(screen.getByTestId(`wisp-concern-resolve-${id}`));
  fireEvent.change(outcome(id)!, { target: { value } });
};
const typeNote = (id: string, value: string) => {
  fireEvent.click(screen.getByTestId(`wisp-concern-not-useful-${id}`));
  fireEvent.change(note(id)!, { target: { value } });
};

beforeEach(async () => {
  vi.clearAllMocks();
  window.location.hash = '';
  useDockStore.setState({ shown: null });
  signIn('u1');
  // The drafts follow the signed-in person once the auth store is loaded.
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  api.resolveWispConcern.mockResolvedValue(undefined);
  api.dismissWispConcern.mockResolvedValue(undefined);
  api.feedbackWispConcern.mockResolvedValue(null);
});
afterEach(() => { runLogoutHooks(); });

describe('WispConcernsPanel: typed text while the rail makes room', () => {
  it('the outcome and its open field are there again', async () => {
    list(concern('a'), concern('b'));
    await mount();
    typeOutcome('a', 'Replaced the disk');
    await makeRoom();
    expect(outcome('a')).toHaveValue('Replaced the disk');
    expect(outcome('b')).toBeNull();
  });

  it('so is the note of "not useful"', async () => {
    list(concern('a'));
    await mount();
    typeNote('a', 'Known maintenance');
    await makeRoom();
    expect(note('a')).toHaveValue('Known maintenance');
  });

  it('each concern keeps its own text when another one is opened', async () => {
    list(concern('a'), concern('b'));
    await mount();
    typeOutcome('a', 'Replaced the disk');
    typeOutcome('b', 'Called the customer');
    await makeRoom();
    expect(outcome('b')).toHaveValue('Called the customer');
    fireEvent.click(screen.getByTestId('wisp-concern-resolve-a'));
    expect(outcome('a')).toHaveValue('Replaced the disk');
  });

  it('a sent outcome goes, with the note; a refused one stays', async () => {
    list(concern('a'));
    await mount();
    typeNote('a', 'Known maintenance');
    typeOutcome('a', 'Replaced the disk');
    api.resolveWispConcern.mockRejectedValueOnce(new ActionError('bad', 400));
    fireEvent.click(screen.getByTestId('wisp-concern-resolve-submit-a'));
    await waitFor(() => expect(screen.getByTestId('wisp-concern-resolve-submit-a')).toBeEnabled());
    expect(outcome('a')).toHaveValue('Replaced the disk');
    fireEvent.click(screen.getByTestId('wisp-concern-resolve-submit-a'));
    await waitFor(() => expect(outcome('a')).toBeNull());
    await makeRoom();
    expect(outcome('a')).toBeNull();
    expect(note('a')).toBeNull();
    fireEvent.click(screen.getByTestId('wisp-concern-resolve-a'));
    expect(outcome('a')).toHaveValue('');
  });

  it('an outcome that is sent while the rail is away goes too', async () => {
    list(concern('a'));
    await mount();
    typeOutcome('a', 'Replaced the disk');
    let sent!: () => void;
    api.resolveWispConcern.mockReturnValue(new Promise<void>((r) => { sent = r; }));
    fireEvent.click(screen.getByTestId('wisp-concern-resolve-submit-a'));
    act(() => useDockStore.setState({ shown: 'help' }));
    await act(async () => { sent(); });
    act(() => useDockStore.setState({ shown: null }));
    await screen.findByTestId('wisp-concern-row');
    expect(outcome('a')).toBeNull();
  });

  it('a sent note goes, and leaves the outcome', async () => {
    list(concern('a'));
    await mount();
    typeOutcome('a', 'Replaced the disk');
    typeNote('a', 'Known maintenance');
    fireEvent.click(screen.getByTestId('wisp-concern-feedback-send-a'));
    await waitFor(() => expect(note('a')).toBeNull());
    expect(api.feedbackWispConcern).toHaveBeenCalledWith('a', 'g1', false, 'Known maintenance');
    fireEvent.click(screen.getByTestId('wisp-concern-not-useful-a'));
    expect(note('a')).toHaveValue('');
    expect(outcome('a')).toHaveValue('Replaced the disk');
  });

  it('both go when the concern is dismissed', async () => {
    list(concern('a'));
    await mount();
    typeOutcome('a', 'Replaced the disk');
    typeNote('a', 'Known maintenance');
    fireEvent.click(screen.getByTestId('wisp-concern-dismiss-a'));
    await waitFor(() => expect(outcome('a')).toBeNull());
    expect(note('a')).toBeNull();
  });

  it('a send that is still on its way holds the field when the rail comes back, and then the list is read again', async () => {
    list(concern('a'), concern('b'));
    await mount();
    typeOutcome('a', 'Replaced the disk');
    let sent!: () => void;
    api.resolveWispConcern.mockReturnValue(new Promise<void>((r) => { sent = r; }));
    fireEvent.click(screen.getByTestId('wisp-concern-resolve-submit-a'));
    await makeRoom();
    expect(outcome('a')).toHaveAttribute('readonly');
    expect(screen.getByTestId('wisp-concern-resolve-submit-a')).toBeDisabled();
    list(concern('b'));
    await act(async () => { sent(); });
    await waitFor(() => expect(screen.getAllByTestId('wisp-concern-row').map((r) => r.dataset.concernId)).toEqual(['b']));
    expect(screen.getByTestId('wisp-concern-resolve-b')).toBeEnabled();
  });

  it('the outcome goes when somebody else closed the concern; the note can still be sent, so it stays', async () => {
    // The list of live concerns leaves a closed one out; "Show all" has it.
    api.loadWispConcerns.mockImplementation(async (_grant: string, statuses: string[]) => ({
      concerns: statuses.includes('resolved') ? [concern('a', { status: 'resolved' }), concern('b')] : [concern('b')], needsYouCount: null,
    }));
    api.loadWispConcerns.mockResolvedValueOnce({ concerns: [concern('a'), concern('b')], needsYouCount: null });
    await mount();
    typeOutcome('a', 'Replaced the disk');
    typeNote('a', 'Known maintenance');
    await makeRoom();
    fireEvent.click(screen.getByTestId('wisp-concerns-filter'));
    await waitFor(() => expect(note('a')).toHaveValue('Known maintenance'));
    expect(outcome('a')).toBeNull();
    expect(useWispConcernDrafts.getState().text.outcome).toEqual({});
  });

  it('a note that somebody else has answered meanwhile goes', async () => {
    list(concern('a'));
    await mount();
    typeNote('a', 'Known maintenance');
    list(concern('a', { recipient: { nudgeCount: 0, snoozedUntil: null, digestOnly: false, feedback: 'useful' } }));
    await makeRoom();
    expect(note('a')).toBeNull();
    expect(useWispConcernDrafts.getState().text.note).toEqual({});
  });

  it('nothing is left after a sign-out', async () => {
    list(concern('a'));
    const { unmount } = await mount();
    typeOutcome('a', 'Replaced the disk');
    typeNote('a', 'Known maintenance');
    unmount();
    runLogoutHooks();
    await mount();
    expect(outcome('a')).toBeNull();
    expect(note('a')).toBeNull();
  });

  it('nor for another person who signs in without a sign-out before', async () => {
    list(concern('a'));
    const { unmount } = await mount();
    typeOutcome('a', 'Replaced the disk');
    unmount();
    signIn('u2');
    await mount();
    expect(outcome('a')).toBeNull();
    fireEvent.click(screen.getByTestId('wisp-concern-resolve-a'));
    expect(outcome('a')).toHaveValue('');
  });
});
