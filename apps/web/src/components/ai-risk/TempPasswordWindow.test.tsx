import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { held } from '@/testUtils/waitingButton';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', () => ({ fetchWithAuth, registerOrgIdProvider: vi.fn() }));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));

import ApprovalHistoryFeed from './ApprovalHistoryFeed';
import type { ToolExecution } from './AiRiskDashboard';

const PASSWORD = 'Tmp-Pass-1234!';
const execution = (n: number): ToolExecution => ({
  id: `exec-${n}`,
  sessionId: 'sess-1',
  toolName: 'm365_reset_password',
  status: 'completed',
  toolInput: {},
  approvedBy: null,
  approvedAt: null,
  durationMs: 1200,
  errorMessage: null,
  createdAt: `2026-07-1${n}T00:00:00Z`,
  completedAt: null,
  intentId: `intent-${n}`,
  tempPasswordState: 'available',
});
const answer = (status: number, body: unknown) => ({ ok: status < 400, status, json: () => Promise.resolve(body) }) as Response;
const secret = () => answer(200, { data: { temporaryPassword: PASSWORD } });

/** The button of a row, newest first. */
const row = (n: number) => document.querySelector<HTMLElement>(`[data-entry="exec-${n}"] button`)!;
const revealButton = () => screen.getByRole('button', { name: 'Reveal temporary password' });

async function openRow(executions = [execution(1)]) {
  const user = userEvent.setup();
  const view = render(<ApprovalHistoryFeed executions={executions} />);
  row(1).focus();
  await user.keyboard('{Enter}');
  await user.tab();
  expect(revealButton()).toHaveFocus();
  return { user, view };
}

describe('the temporary password that is shown once', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('opens in a window with the focus on the password, and says that it is shown once', async () => {
    fetchWithAuth.mockResolvedValue(secret());
    const { user } = await openRow();
    await user.keyboard('{Enter}');

    const field = await screen.findByRole('textbox', { name: 'Temporary password' });
    expect(field).toHaveValue(PASSWORD);
    expect(field).toHaveFocus();
    expect(field).toHaveAttribute('readonly');
    expect(field).toHaveAccessibleDescription(/will not be shown again/);
    expect(fetchWithAuth).toHaveBeenCalledExactlyOnceWith('/action-intents/intent-1/reveal-secret', { method: 'POST' });

    // Tab stays between the field and its two buttons.
    await user.tab();
    expect(screen.getByRole('button', { name: 'Copy' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Done' })).toHaveFocus();
    await user.tab();
    expect(field).toHaveFocus();
  });

  it('closes with Done only, and then the password is nowhere', async () => {
    fetchWithAuth.mockResolvedValue(secret());
    const { user } = await openRow();
    await user.keyboard('{Enter}');
    await screen.findByRole('textbox', { name: 'Temporary password' });

    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('dialog').parentElement!);
    expect(screen.getByRole('textbox', { name: 'Temporary password' })).toHaveValue(PASSWORD);

    screen.getByRole('button', { name: 'Done' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.documentElement.outerHTML).not.toContain(PASSWORD);
    expect(window.location.href).not.toContain(PASSWORD);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(PASSWORD);
    // The row says so, and its button has the focus.
    await waitFor(() => expect(row(1)).toHaveFocus());
    expect(screen.queryByRole('button', { name: 'Reveal temporary password' })).toBeNull();
    expect(screen.getByText('The temporary password has already been revealed.')).toBeInTheDocument();
    // Also after the row was closed and opened again.
    await user.keyboard('{Enter}{Enter}');
    expect(screen.getByText('The temporary password has already been revealed.')).toBeInTheDocument();
  });

  it('a list that changes meanwhile does not take the password away', async () => {
    const slow = held<Response>();
    fetchWithAuth.mockReturnValue(slow.promise);
    const { user, view } = await openRow();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('status')).toHaveTextContent('Revealing the temporary password');
    await user.keyboard('{Escape}');
    const dialog = screen.getByRole('dialog', { name: 'Temporary password' });
    // Neither button does anything yet, and Tab does not leave the window.
    await user.click(screen.getByRole('button', { name: 'Done' }));
    for (const shift of [false, false, false, true, true, true]) {
      await user.tab({ shift });
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
    }
    view.rerender(<ApprovalHistoryFeed executions={[]} />);
    await act(async () => slow.answer(secret()));
    expect(await screen.findByRole('textbox', { name: 'Temporary password' })).toHaveFocus();
    view.rerender(<ApprovalHistoryFeed executions={[execution(2)]} />);
    expect(screen.getByRole('textbox', { name: 'Temporary password' })).toHaveValue(PASSWORD);
  });

  it('asks the server once for a double press', async () => {
    fetchWithAuth.mockReturnValue(new Promise(() => {}));
    const { user } = await openRow();
    await user.dblClick(revealButton());
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('copies, and says so', async () => {
    fetchWithAuth.mockResolvedValue(secret());
    const { user } = await openRow();
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await user.keyboard('{Enter}');
    await screen.findByRole('textbox', { name: 'Temporary password' });
    const said = within(screen.getByRole('dialog')).getByRole('status');
    expect(said).toBeEmptyDOMElement();
    await user.tab();
    await user.keyboard('{Enter}');
    expect(write).toHaveBeenCalledWith(PASSWORD);
    await waitFor(() => expect(said).toHaveTextContent('Copied'));
    expect(screen.getByRole('button', { name: 'Copy' })).toHaveFocus();
  });

  it('says that it was not copied, and the password stays', async () => {
    fetchWithAuth.mockResolvedValue(secret());
    const { user } = await openRow();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    await user.keyboard('{Enter}');
    await screen.findByRole('textbox', { name: 'Temporary password' });
    const alert = within(screen.getByRole('dialog')).getByRole('alert');
    expect(alert).toBeEmptyDOMElement();
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(alert).toHaveTextContent(/was not copied/));
    expect(screen.getByRole('textbox', { name: 'Temporary password' })).toHaveValue(PASSWORD);
  });

  it.each([
    ['the server could not read it', () => Promise.resolve(answer(500, { error: 'decrypt_failed' }))],
    ['the network failed', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('after %s the same button can be pressed again', async (_why, failure) => {
    fetchWithAuth.mockImplementationOnce(failure).mockResolvedValueOnce(secret());
    const { user } = await openRow();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(showToast).toHaveBeenCalledExactlyOnceWith({ type: 'error', message: 'Failed to reveal the temporary password' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(revealButton()).toHaveFocus());
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('textbox', { name: 'Temporary password' })).toHaveValue(PASSWORD);
  });

  it.each([
    [403, 'forbidden', 'Only the technician who requested this reset can reveal the password.'],
    [410, 'already_revealed', 'The temporary password has already been revealed.'],
    [410, 'reveal_expired', 'The temporary password expired without being revealed.'],
    [404, 'not_found', 'This temporary password is no longer available. Reset the password again to get a new one.'],
  ])('a refusal that stays (%i %s) is said in words and takes the button away', async (status, error, words) => {
    fetchWithAuth.mockResolvedValue(answer(status, { error }));
    const { user } = await openRow();
    await user.keyboard('{Enter}');
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(showToast).toHaveBeenCalledExactlyOnceWith({ type: 'error', message: words });
    expect(screen.queryByRole('button', { name: 'Reveal temporary password' })).toBeNull();
    await waitFor(() => expect(row(1)).toHaveFocus());
  });

  it('asks before the page is left while the password is shown, and not after Done', async () => {
    fetchWithAuth.mockResolvedValue(secret());
    const { user } = await openRow();
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leave()).toBe(false);
    await user.keyboard('{Enter}');
    await screen.findByRole('textbox', { name: 'Temporary password' });
    expect(leave()).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(leave()).toBe(false);
  });
});
