import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a), registerOrgIdProvider: vi.fn() }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));

// Deliberately NOT mocking runAction: these tests exercise the real
// no-silent-mutations wrapper so failure toasts carry the API's error text.
import AiKillSwitch from './AiKillSwitch';
import { CHIP_TONE } from '../shared/chipTones';

function jsonRes(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

const activeRow = {
  killed: false,
  epoch: 4,
  reason: 'restored after incident 123',
  updatedBy: '11111111-1111-4111-8111-111111111111',
  updatedByName: 'Ada Lovelace',
  updatedByEmail: 'ada@breeze.test',
  updatedAt: '2026-08-28T12:00:00.000Z',
};

const killedRow = {
  killed: true,
  epoch: 5,
  reason: 'suspected prompt injection',
  updatedBy: '22222222-2222-4222-8222-222222222222',
  updatedByName: 'Grace Hopper',
  updatedByEmail: 'grace@breeze.test',
  updatedAt: '2026-09-01T09:00:00.000Z',
};

/** Route the mock fetch by method+url; GET / falls through to `initial`. */
function mockApi(initial: unknown, handlers: Record<string, () => Response> = {}) {
  fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
    const method = options?.method ?? 'GET';
    const handler = handlers[`${method} ${url}`];
    if (handler) return Promise.resolve(handler());
    if (method === 'GET' && url === '/admin/ai-kill-state') return Promise.resolve(jsonRes({ data: initial }));
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
});

describe('AiKillSwitch', () => {
  it('shows a platform-admin-required panel on a 403', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ error: 'platform admin access required' }, 403));
    render(<AiKillSwitch />);
    await screen.findByTestId('ai-kill-switch-requires-platform-admin');
  });

  it('renders the active state with epoch and provenance', async () => {
    mockApi(activeRow);
    render(<AiKillSwitch />);
    await waitFor(() => expect(screen.getByTestId('ai-kill-switch-status-badge').textContent).toMatch(/active/i));
    // The badge is the one glanceable status indicator on the page — every
    // other string here ('description', 'impactNote') correctly scopes the
    // switch to unattended/autonomous AI activity, and the badge must match
    // so an incident responder skimming only the badge does not conclude
    // interactive chat sessions are also affected.
    expect(screen.getByTestId('ai-kill-switch-status-badge').textContent).toMatch(/unattended/i);
    expect(screen.getByTestId('ai-kill-switch-epoch').textContent).toContain('4');
    expect(screen.getByTestId('ai-kill-switch-updated-by').textContent).toContain('Ada Lovelace');
    expect(screen.getByTestId('ai-kill-switch-last-reason').textContent).toContain('restored after incident 123');
  });

  it('shows the actor NAME, not the raw UUID, with the UUID in a tooltip (#4931)', async () => {
    // This is the one platform-wide control whose audit trail justifies its
    // mandatory reason field, so the actor has to be a human-readable name.
    // The UUID stays reachable via `title` for disambiguation and for matching
    // the row against the audit log.
    mockApi(activeRow);
    render(<AiKillSwitch />);
    const updatedBy = await screen.findByTestId('ai-kill-switch-updated-by');
    await waitFor(() => expect(updatedBy.textContent).toBe('Ada Lovelace'));
    expect(updatedBy.textContent).not.toContain('11111111-1111-4111-8111-111111111111');
    expect(updatedBy.getAttribute('title')).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('falls back to the email when the actor has no usable name (#4931)', async () => {
    mockApi({ ...activeRow, updatedByName: '   ' });
    render(<AiKillSwitch />);
    const updatedBy = await screen.findByTestId('ai-kill-switch-updated-by');
    await waitFor(() => expect(updatedBy.textContent).toBe('ada@breeze.test'));
    expect(updatedBy.getAttribute('title')).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('falls back to the raw UUID when the actor no longer resolves (#4931)', async () => {
    // A deleted user, or a row flipped by ops through the documented SQL
    // fallback (updated_by NULL). The API returns nulls rather than inventing a
    // display string, so the field must degrade to the UUID instead of going
    // blank — an empty "Last changed by" next to a filled-in reason reads like
    // a missing audit trail.
    mockApi({ ...activeRow, updatedByName: null, updatedByEmail: null });
    render(<AiKillSwitch />);
    const updatedBy = await screen.findByTestId('ai-kill-switch-updated-by');
    await waitFor(() => expect(updatedBy.textContent).toBe('11111111-1111-4111-8111-111111111111'));
    // Nothing to disambiguate — no tooltip duplicating the visible text.
    expect(updatedBy.getAttribute('title')).toBeNull();
  });

  it('renders the em-dash placeholder when the switch has never been flipped (#4931)', async () => {
    mockApi({ ...activeRow, epoch: 0, reason: null, updatedBy: null, updatedByName: null, updatedByEmail: null });
    render(<AiKillSwitch />);
    const updatedBy = await screen.findByTestId('ai-kill-switch-updated-by');
    await waitFor(() => expect(updatedBy.textContent).toBe('—'));
    expect(updatedBy.getAttribute('title')).toBeNull();
  });

  it('renders the killed state', async () => {
    mockApi(killedRow);
    render(<AiKillSwitch />);
    await waitFor(() => expect(screen.getByTestId('ai-kill-switch-status-badge').textContent).toMatch(/killed/i));
    expect(screen.getByTestId('ai-kill-switch-status-badge').textContent).toMatch(/unattended/i);
  });

  // A light patch of a fixed colour stays light on the dark page.
  it('paints the state and the error in the tones of the theme', async () => {
    mockApi(activeRow);
    const { unmount } = render(<AiKillSwitch />);
    expect(await screen.findByTestId('ai-kill-switch-status-badge')).toHaveClass('border', CHIP_TONE.success);
    unmount();

    mockApi(killedRow);
    const killed = render(<AiKillSwitch />);
    expect(await screen.findByTestId('ai-kill-switch-status-badge')).toHaveClass('border', CHIP_TONE.danger);
    killed.unmount();

    fetchWithAuth.mockResolvedValue(jsonRes({ error: 'Service unavailable' }, 503));
    render(<AiKillSwitch />);
    expect(await screen.findByText('Failed to load kill switch state')).toHaveClass('border', CHIP_TONE.danger);
  });

  it('requires a reason before the confirm button is enabled', async () => {
    mockApi(activeRow);
    render(<AiKillSwitch />);
    await screen.findByTestId('ai-kill-switch-toggle');

    fireEvent.click(screen.getByTestId('ai-kill-switch-toggle'));
    const confirmButton = await screen.findByTestId('ai-kill-switch-confirm-submit');
    expect(confirmButton).toHaveAttribute('aria-disabled', 'true');

    fireEvent.change(screen.getByTestId('ai-kill-switch-confirm-reason'), { target: { value: 'ab' } });
    expect(confirmButton).toHaveAttribute('aria-disabled', 'true');

    fireEvent.change(screen.getByTestId('ai-kill-switch-confirm-reason'), { target: { value: 'incident 123' } });
    expect(confirmButton).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('flips the switch via runAction and refetches the row', async () => {
    mockApi(activeRow, {
      'POST /admin/ai-kill-state': () => jsonRes({ data: { killed: true, epoch: 5 } }),
    });
    render(<AiKillSwitch />);
    await screen.findByTestId('ai-kill-switch-toggle');

    fireEvent.click(screen.getByTestId('ai-kill-switch-toggle'));
    fireEvent.change(await screen.findByTestId('ai-kill-switch-confirm-reason'), {
      target: { value: 'incident 123' },
    });

    mockApi(killedRow, {
      'POST /admin/ai-kill-state': () => jsonRes({ data: { killed: true, epoch: 5 } }),
    });
    fireEvent.click(screen.getByTestId('ai-kill-switch-confirm-submit'));

    await waitFor(() => expect(screen.getByTestId('ai-kill-switch-status-badge').textContent).toMatch(/killed/i));

    const call = fetchWithAuth.mock.calls.find(
      ([url, opts]) => url === '/admin/ai-kill-state' && (opts as RequestInit)?.method === 'POST',
    );
    expect(call).toBeTruthy();
    const body = JSON.parse((call![1] as RequestInit).body as string);
    expect(body).toEqual({ killed: true, reason: 'incident 123' });
  });

  it('reflects the flip immediately even when the confirmatory refetch fails', async () => {
    // Regression for a stale/contradictory badge under a "success" toast: the
    // POST succeeds (server truth: killed=true) but the follow-up GET used to
    // refresh provenance 500s. The badge must show the POST's own killed/epoch
    // rather than silently keeping the pre-flip state on screen.
    let getCalls = 0;
    fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
      const method = options?.method ?? 'GET';
      if (method === 'GET' && url === '/admin/ai-kill-state') {
        getCalls += 1;
        if (getCalls === 1) return Promise.resolve(jsonRes({ data: activeRow }));
        return Promise.resolve(jsonRes({ error: 'boom' }, 500));
      }
      if (method === 'POST' && url === '/admin/ai-kill-state') {
        return Promise.resolve(jsonRes({ data: { killed: true, epoch: 5 } }));
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    render(<AiKillSwitch />);
    await screen.findByTestId('ai-kill-switch-toggle');

    fireEvent.click(screen.getByTestId('ai-kill-switch-toggle'));
    fireEvent.change(await screen.findByTestId('ai-kill-switch-confirm-reason'), {
      target: { value: 'incident 123' },
    });
    fireEvent.click(screen.getByTestId('ai-kill-switch-confirm-submit'));

    // The badge reflects the POST's own truth even though the refetch 500s.
    await waitFor(() => expect(screen.getByTestId('ai-kill-switch-status-badge').textContent).toMatch(/killed/i));
    expect(screen.getByTestId('ai-kill-switch-epoch').textContent).toContain('5');
  });

  it('shows a friendly message when MFA is required', async () => {
    mockApi(activeRow, {
      'POST /admin/ai-kill-state': () => jsonRes({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403),
    });
    render(<AiKillSwitch />);
    await screen.findByTestId('ai-kill-switch-toggle');

    fireEvent.click(screen.getByTestId('ai-kill-switch-toggle'));
    fireEvent.change(await screen.findByTestId('ai-kill-switch-confirm-reason'), {
      target: { value: 'incident 123' },
    });
    fireEvent.click(screen.getByTestId('ai-kill-switch-confirm-submit'));

    expect(await screen.findByRole('alert')).toHaveTextContent('multi-factor authentication');
  });
});
