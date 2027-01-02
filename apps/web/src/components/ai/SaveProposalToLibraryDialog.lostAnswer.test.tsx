import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const held = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/lostAnswerPause', () => ({ SECOND_LOOK_MS: 0 }));
vi.mock('@/stores/auth', async (importActual) => ({
  ...(await importActual<typeof import('@/stores/auth')>()),
  fetchWithAuth: held.fetch,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
import SaveProposalToLibraryDialog from './SaveProposalToLibraryDialog';
import { showToast } from '../shared/Toast';

const toast = vi.mocked(showToast);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const ALREADY = { type: 'success', message: expect.stringMatching(/in the script library already/) };
const onClose = vi.fn();
const onPromoted = vi.fn();
/** What the server holds, and what comes back from it. */
let promotedScriptId: string | null;
let readStatus: number;
let promote: () => Response;
const posts = () => held.fetch.mock.calls.filter(([, init]) => init?.method === 'POST').length;
const save = () => fireEvent.click(screen.getByTestId('promote-submit'));
const show = (override?: { acknowledgedPatterns: string[] }) =>
  render(<SaveProposalToLibraryDialog proposalId="p1" goal="Clear the spooler" onClose={onClose} onPromoted={onPromoted} override={override} />);

describe('SaveProposalToLibraryDialog: a save without an answer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    promotedScriptId = null;
    readStatus = 200;
    promote = () => { throw new TypeError('Failed to fetch'); };
    held.fetch.mockImplementation(async (_path: string, init?: RequestInit) =>
      (init?.method === 'POST' ? promote() : json({ proposal: { promotedScriptId } }, readStatus)));
  });

  it.each([['a normal save', undefined], ['a save without a review', { acknowledgedPatterns: [] }]])('%s that reached the server: closes, says it, and the card behind it is told', async (_, override) => {
    promote = () => { promotedScriptId = 's1'; throw new TypeError('Failed to fetch'); };
    show(override);
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onPromoted).toHaveBeenCalledWith('s1');
    expect(toast).toHaveBeenLastCalledWith(ALREADY);
    expect(posts()).toBe(1);
  });

  it('saved after the look: the next press finds it and sends nothing', async () => {
    show();
    save();
    await screen.findByText(/not marked as saved yet/);
    expect(onClose).not.toHaveBeenCalled();
    promotedScriptId = 's1';
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(posts()).toBe(1);
  });

  const REFUSALS: [number, string][] = [[409, 'proposal_not_verified'], [403, 'forbidden']];
  /** The first save is lost, reaches the server after the look, and the second one is refused for it. */
  const lostThenRefused = async (status: number, error: string, between: () => void = () => {}) => {
    show();
    save();
    await screen.findByText(/not marked as saved yet/);
    between();
    promote = () => { promotedScriptId = 's1'; return json({ error }, status); };
    save();
    await waitFor(() => expect(posts()).toBe(2));
  };

  it.each(REFUSALS)('a second save after a lost answer that gets %s because it is saved already closes the window', async (status, error) => {
    await lostThenRefused(status, error);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(toast).toHaveBeenLastCalledWith(ALREADY);
    expect(onPromoted).toHaveBeenCalledWith('s1');
  });

  it.each(REFUSALS)('%s and no answer was lost, so a colleague saved it: says so and leaves what was typed', async (status, error) => {
    promote = () => { promotedScriptId = 's1'; return json({ error }, status); };
    show();
    fireEvent.change(screen.getByTestId('promote-description-input'), { target: { value: 'My words' } });
    save();
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith({ ...ALREADY, type: 'warning' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(onPromoted).not.toHaveBeenCalled();
    expect(screen.getByTestId('promote-description-input')).toHaveValue('My words');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByRole('button', { name: /discard/i }));
    expect(onPromoted).toHaveBeenCalledWith('s1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a second save with other words than the lost one: leaves them, too', async () => {
    await lostThenRefused(409, 'proposal_not_verified', () =>
      fireEvent.change(screen.getByTestId('promote-description-input'), { target: { value: 'My words' } }));
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith({ ...ALREADY, type: 'warning' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('promote-description-input')).toHaveValue('My words');
  });

  it('a refusal of a proposal that is not saved leaves the window and the text', async () => {
    promote = () => json({ error: 'forbidden' }, 403);
    show();
    save();
    await waitFor(() => expect(held.fetch).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(onClose).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalledWith(ALREADY);
  });

  it('found after the form was changed: stays and says so; closed then, the card is told', async () => {
    show();
    save();
    await screen.findByText(/not marked as saved yet/);
    promotedScriptId = 's1';
    fireEvent.change(screen.getByTestId('promote-name-input'), { target: { value: 'Spooler' } });
    save();
    expect(await screen.findByText(/saved to the library as you sent it before/)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close without my change' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onPromoted).toHaveBeenCalledWith('s1');
  });

  it('holds Save, with the reason, while the proposal cannot be read', async () => {
    promote = () => { promotedScriptId = 's1'; readStatus = 503; throw new TypeError('Failed to fetch'); };
    show();
    save();
    await screen.findByText(/The check got no answer either/);
    expect(screen.getByTestId('promote-submit')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('promote-submit')).toHaveAccessibleDescription(/not known whether/);
    save();
    readStatus = 200;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(posts()).toBe(1);
  });
});
