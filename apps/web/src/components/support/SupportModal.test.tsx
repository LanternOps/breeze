import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SupportModal from './SupportModal';
import { leavingAsks } from '@/__tests__/leavingAsks';

const fetchWithAuth = vi.hoisted(() => vi.fn());
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
  useAuthStore: () => ({ user: { name: 'Sam Example', email: 'sam@example.com' } }),
}));
vi.mock('../shared/Toast', () => ({ showToast }));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const supportWindow = () => screen.getByRole('dialog', { name: 'Contact support' });
const fill = () => {
  fireEvent.change(screen.getByLabelText('Subject'), { target: { value: ' Printer ' } });
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'It is on fire' } });
};
const question = () => screen.queryByRole('dialog', { name: 'Discard unsaved changes?' });

describe('SupportModal', () => {
  const onClose = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('is a named window that Escape, the backdrop and both buttons close while nothing is typed', () => {
    render(<SupportModal open onClose={onClose} />);
    expect(supportWindow()).toHaveAttribute('aria-modal', 'true');
    fireEvent.keyDown(supportWindow(), { key: 'Escape' });
    fireEvent.click(supportWindow().parentElement!);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(4);
    expect(question()).toBeNull();
  });

  it.each([
    ['Escape', () => fireEvent.keyDown(supportWindow(), { key: 'Escape' })],
    ['the backdrop', () => fireEvent.click(supportWindow().parentElement!)],
    ['Close', () => fireEvent.click(screen.getByRole('button', { name: 'Close' }))],
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
  ])('asks before %s loses typed text, and keeps it when the answer is no', (_way, leave) => {
    render(<SupportModal open onClose={onClose} />);
    fill();
    leave();
    expect(question()).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(question()!, { key: 'Escape' });
    expect(question()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Message')).toHaveValue('It is on fire');
  });

  it('closes and forgets the text after Discard', () => {
    render(<SupportModal open onClose={onClose} />);
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Subject')).toHaveValue('');
    expect(screen.getByLabelText('Message')).toHaveValue('');
  });

  it('stays open while it sends, then says so, empties and closes without a question', async () => {
    let answer!: (r: Response) => void;
    fetchWithAuth.mockReturnValue(new Promise<Response>((resolve) => { answer = resolve; }));
    render(<SupportModal open onClose={onClose} />);
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    fireEvent.keyDown(supportWindow(), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(question()).toBeNull();

    answer(json({ ok: true }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(fetchWithAuth.mock.calls[0]![0]).toBe('/support');
    expect(JSON.parse(fetchWithAuth.mock.calls[0]![1].body)).toEqual({ subject: 'Printer', message: 'It is on fire' });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Support request sent' }));
    expect(screen.getByLabelText('Message')).toHaveValue('');
  });

  it('asks when the page is left with typed text, and is closed and empty on the next page', () => {
    render(<SupportModal open onClose={onClose} />);
    expect(leavingAsks()).toBe(false);
    fill();
    expect(leavingAsks()).toBe(true);
    // Its header stays when the router swaps the page.
    fireEvent(document, new Event('astro:after-swap'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Message')).toHaveValue('');
    expect(leavingAsks()).toBe(false);
  });

  it('takes no more text while it sends, keeps the focus in the field, and takes text again after a refusal', async () => {
    let answer!: (r: Response) => void;
    fetchWithAuth.mockReturnValue(new Promise<Response>((resolve) => { answer = resolve; }));
    const user = userEvent.setup();
    render(<SupportModal open onClose={onClose} />);
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    for (const name of ['Subject', 'Message']) {
      const field = screen.getByLabelText<HTMLInputElement>(name);
      const before = field.value;
      await user.click(field);
      await user.keyboard(' and more');
      expect(field).toHaveValue(before);
      expect(field).toHaveFocus();
      expect(field).toBeEnabled();
    }

    answer(json({ error: 'rate_limited' }, 429));
    await screen.findByRole('button', { name: 'Send' });
    expect(screen.getByLabelText('Message')).toHaveFocus();
    await user.keyboard(' and more');
    expect(screen.getByLabelText('Message')).toHaveValue('It is on fire and more');
  });

  it.each([
    ['a known reason', () => Promise.resolve(json({ error: 'rate_limited' }, 429)), 'Too many requests. Please wait a few minutes and try again.'],
    ['an unknown reason', () => Promise.resolve(json({ error: 'some_token' }, 502)), 'Failed to send support request. Please try again.'],
    ['a 401 of the support service', () => Promise.resolve(json({ error: 'unauthorized' }, 401)), 'Failed to send support request. Please try again.'],
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch')), 'Failed to send support request. Please try again.'],
  ])('keeps the text and says why for %s', async (_case, answer, message) => {
    fetchWithAuth.mockImplementation(answer);
    render(<SupportModal open onClose={onClose} />);
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message })));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Message')).toHaveValue('It is on fire');
  });
});
