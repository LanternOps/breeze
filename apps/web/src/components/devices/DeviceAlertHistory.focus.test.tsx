import '../../lib/i18n';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceAlertHistory from './DeviceAlertHistory';

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth: h.fetch }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const row = (id: string, title: string) => ({ id, title, message: '', severity: 'high', status: 'active', createdAt: '2026-02-09T09:00:00.000Z' });
let rows: ReturnType<typeof row>[];
let answer: (response: Response) => void;
let posts: string[];

beforeEach(() => {
  posts = [];
  rows = [row('1', 'CPU high'), row('2', 'Disk full'), row('3', 'Service stopped')];
  h.fetch.mockReset().mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push(url);
      return new Promise<Response>((resolve) => { answer = resolve; });
    }
    return Promise.resolve(json({ data: rows }));
  });
});

const open = async () => {
  render(<DeviceAlertHistory deviceId="dev-1" timezone="UTC" />);
  await screen.findByTestId('device-alert-row-1');
  return userEvent.setup();
};
const button = (kind: string, id: string) => screen.getByTestId(`device-alert-${kind}-${id}`);
const settle = (response: Response) => act(async () => answer(response));

describe('DeviceAlertHistory: the place after Acknowledge', () => {
  it('keeps the buttons and the focus while it saves, and starts nothing else', async () => {
    const user = await open();
    button('ack', '1').focus();
    await user.keyboard('{Enter}');
    expect(button('ack', '1')).toHaveFocus();
    expect(button('ack', '1')).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    for (const kind of ['suppress', 'dismiss', 'create-ticket']) {
      expect(button(kind, '1')).toHaveAttribute('aria-disabled', 'true');
      button(kind, '1').focus();
      await user.keyboard('{Enter}');
    }
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(posts).toEqual(['/alerts/1/acknowledge']);
    expect(h.fetch.mock.calls.some(([url]) => String(url).endsWith('/tickets'))).toBe(false);
    expect(button('ack', '2')).not.toHaveAttribute('aria-disabled');
  });

  it('puts the focus on the row that changed', async () => {
    const user = await open();
    button('ack', '1').focus();
    await user.keyboard('{Enter}');
    rows = [{ ...rows[0]!, status: 'acknowledged' }, rows[1]!, rows[2]!];
    await settle(json({}));
    await waitFor(() => expect(screen.getByTestId('device-alert-link-1')).toHaveFocus());
  });

  it('puts the focus on the next row when the alert left the list', async () => {
    const user = await open();
    button('ack', '2').focus();
    await user.keyboard('{Enter}');
    rows = [rows[0]!, rows[2]!];
    await settle(json({}));
    await waitFor(() => expect(screen.queryByTestId('device-alert-row-2')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('device-alert-link-3')).toHaveFocus());
  });

  it('puts the focus on the heading when the last alert left', async () => {
    rows = [rows[0]!];
    const user = await open();
    button('ack', '1').focus();
    await user.keyboard('{Enter}');
    rows = [];
    await settle(json({}));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Alert History' })).toHaveFocus());
  });

  it('a refused Acknowledge keeps the focus on the button, which can be pressed again', async () => {
    const user = await open();
    button('ack', '1').focus();
    await user.keyboard('{Enter}');
    await settle(json({ error: 'no' }, 500));
    await waitFor(() => expect(button('ack', '1')).not.toHaveAttribute('aria-disabled'));
    expect(button('ack', '1')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(posts).toHaveLength(2);
  });
});
