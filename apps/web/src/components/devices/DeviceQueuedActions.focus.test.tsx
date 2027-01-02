/** Where the keyboard is after Cancel (#14905). */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth';
import DeviceQueuedActions from './DeviceQueuedActions';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const command = (id: string) => ({ id, type: 'software_install', createdAt: '2026-09-01T00:00:00.000Z', deliverBy: null, createdBy: 'u1' });
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
/** What the list answers now, and how the next cancel ends. */
let waiting: string[];
let cancel: () => Promise<Response>;
const buttons = () => screen.queryAllByTestId('queued-action-cancel');
const press = (button: HTMLElement) => { button.focus(); fireEvent.click(button); };
const show = async (...ids: string[]) => {
  waiting = ids;
  render(<main id="main-content"><DeviceQueuedActions deviceId="dev-1" /></main>);
  await screen.findAllByTestId('queued-action-row');
};

beforeEach(() => {
  cancel = async () => answer({ success: true });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => (url.includes('/cancel') ? cancel() : answer({ data: waiting.map(command) })));
  useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'execute' }] } } as never);
});

describe('the focus after Cancel', () => {
  it('goes to the button of the next row', async () => {
    await show('1', '2', '3');
    press(buttons()[1]!);
    await waitFor(() => expect(buttons()).toHaveLength(2));
    expect(buttons()[1]).toHaveFocus();
    expect(buttons()[1]).toHaveAttribute('aria-describedby', 'queued-action-name-3');
  });

  it('goes to the heading of the card after the last row', async () => {
    await show('1', '2');
    press(buttons()[1]!);
    await waitFor(() => expect(buttons()).toHaveLength(1));
    expect(screen.getByRole('heading', { name: 'Queued actions' })).toHaveFocus();
  });

  it('goes to the content of the page when the card goes with its only row', async () => {
    await show('1');
    press(buttons()[0]!);
    await waitFor(() => expect(screen.queryByTestId('device-queued-actions')).toBeNull());
    expect(screen.getByRole('main')).toHaveFocus();
  });

  it('stays on the button while the answer is on its way and after a refusal, and sends once', async () => {
    let refuse!: () => void;
    cancel = () => new Promise((resolve) => { refuse = () => resolve(answer({ error: 'no' }, 500)); });
    await show('1', '2');
    press(buttons()[0]!);
    // `disabled` would take the focus from it in a browser.
    expect(buttons()[0]).toBeEnabled();
    expect(buttons()[0]).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(buttons()[0]!);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/cancel'))).toHaveLength(1);
    await act(async () => refuse());
    await waitFor(() => expect(buttons()[0]).not.toHaveAttribute('aria-disabled'));
    expect(buttons()).toHaveLength(2);
    expect(buttons()[0]).toHaveFocus();
  });

  it('goes on also when the device took the action first and the list is read again', async () => {
    await show('1', '2');
    cancel = async () => { waiting = ['2']; return answer({ error: 'taken' }, 409); };
    press(buttons()[0]!);
    await waitFor(() => expect(buttons()).toHaveLength(1));
    expect(buttons()[0]).toHaveFocus();
  });

  it('is left alone when the person went on meanwhile', async () => {
    let done!: () => void;
    cancel = () => new Promise((resolve) => { done = () => resolve(answer({ success: true })); });
    await show('1', '2', '3');
    press(buttons()[0]!);
    buttons()[2]!.focus();
    await act(async () => done());
    await waitFor(() => expect(buttons()).toHaveLength(2));
    expect(buttons()[1]).toHaveFocus();
  });

  it('a refusal of one row does not take the focus of another that was cancelled after it', async () => {
    const ends: Array<(response: Response) => void> = [];
    cancel = () => new Promise((resolve) => { ends.push(resolve); });
    await show('1', '2', '3');
    press(buttons()[0]!);
    press(buttons()[1]!);
    await act(async () => ends[0]!(answer({ error: 'no' }, 500)));
    await act(async () => ends[1]!(answer({ success: true })));
    await waitFor(() => expect(buttons()).toHaveLength(2));
    expect(buttons()[1]).toHaveFocus();
  });
});
