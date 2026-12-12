import '@/lib/i18n';
import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { fetchWithAuth } from '@/stores/auth';
import { showToast } from '../shared/Toast';
import {
  GroupEvaluationStatus,
  useGroupRefresh,
  GROUP_REFRESH_POLL_INTERVAL_MS,
  GROUP_REFRESH_POLL_TIMEOUT_MS,
} from './GroupEvaluationStatus';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...await importOriginal<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const mockFetch = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const EVALUATED_AT = '2026-12-01T10:00:00Z';
const LATER = '2026-12-01T10:05:00Z';

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

describe('GroupEvaluationStatus', () => {
  it('shows "Evaluated <time>" for an organization group', () => {
    render(<GroupEvaluationStatus groupId="g" ownerScope="organization" evaluation={{ state: 'current', evaluatedAt: EVALUATED_AT, failedOrgs: 0 }} />);
    expect(screen.getByTestId('group-evaluation-g')).toHaveTextContent(
      i18n.t('devices:groupEvaluation.evaluated', { time: formatDateTime(EVALUATED_AT) }),
    );
  });

  it('shows nothing and offers no Refresh for a group with no rule in effect', () => {
    render(<GroupEvaluationStatus groupId="g" ownerScope="organization" evaluation={{ state: 'current', evaluatedAt: null, failedOrgs: 0 }} onRefresh={vi.fn()} />);
    expect(screen.queryByTestId('group-evaluation-g')).not.toBeInTheDocument();
    expect(screen.queryByTestId('group-refresh-g')).not.toBeInTheDocument();
  });

  it('says plainly that an organization group has not been evaluated yet', () => {
    render(<GroupEvaluationStatus groupId="g" ownerScope="organization" evaluation={{ state: 'pending', evaluatedAt: null, failedOrgs: 0 }} onRefresh={vi.fn()} />);
    expect(screen.getByTestId('group-evaluation-g')).toHaveTextContent(i18n.t('devices:groupEvaluation.pending'));
    expect(screen.getByTestId('group-refresh-g')).toBeEnabled();
  });

  it('says when the last evaluation of an organization group failed, beside its older evaluated time (#13430)', () => {
    render(<GroupEvaluationStatus groupId="g" ownerScope="organization" onRefresh={vi.fn()}
      evaluation={{ state: 'current', evaluatedAt: EVALUATED_AT, failedOrgs: 0, failedAt: LATER }} />);
    const status = screen.getByTestId('group-evaluation-g');
    expect(status).toHaveTextContent(i18n.t('devices:groupEvaluation.evaluated', { time: formatDateTime(EVALUATED_AT) }));
    expect(screen.getByTestId('group-evaluation-failed-g')).toHaveTextContent(
      i18n.t('devices:groupEvaluation.failed', { time: formatDateTime(LATER) }),
    );
  });

  it('shows no failure while refreshing, or when none is reported', () => {
    const { rerender } = render(<GroupEvaluationStatus groupId="g" ownerScope="organization" refreshing
      evaluation={{ state: 'current', evaluatedAt: EVALUATED_AT, failedOrgs: 0, failedAt: LATER }} />);
    expect(screen.queryByTestId('group-evaluation-failed-g')).not.toBeInTheDocument();
    rerender(<GroupEvaluationStatus groupId="g" ownerScope="organization"
      evaluation={{ state: 'current', evaluatedAt: EVALUATED_AT, failedOrgs: 0, failedAt: null }} />);
    expect(screen.queryByTestId('group-evaluation-failed-g')).not.toBeInTheDocument();
  });

  it('keeps the partner copy, per organization', () => {
    render(<GroupEvaluationStatus groupId="g" ownerScope="partner" evaluation={{ state: 'partial', evaluatedAt: EVALUATED_AT, failedOrgs: 2 }} />);
    const status = screen.getByTestId('group-evaluation-g');
    expect(status).toHaveTextContent(i18n.t('devices:partnerGroups.partial', { count: 2, time: formatDateTime(EVALUATED_AT) }));
    expect(status).toHaveTextContent(i18n.t('devices:partnerGroups.retryHint'));
  });

  it('calls onRefresh, and shows "Evaluating…" with Refresh disabled while refreshing', async () => {
    const onRefresh = vi.fn();
    const { rerender } = render(<GroupEvaluationStatus groupId="g" ownerScope="organization" evaluation={{ state: 'current', evaluatedAt: EVALUATED_AT, failedOrgs: 0 }} onRefresh={onRefresh} />);
    await userEvent.click(screen.getByTestId('group-refresh-g'));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    rerender(<GroupEvaluationStatus groupId="g" ownerScope="organization" evaluation={{ state: 'current', evaluatedAt: EVALUATED_AT, failedOrgs: 0 }} onRefresh={onRefresh} refreshing />);
    expect(screen.getByTestId('group-evaluation-g')).toHaveTextContent(i18n.t('devices:groupEvaluation.evaluating'));
    expect(screen.getByTestId('group-refresh-g')).toBeDisabled();
  });

  it('announces the final status when a Refresh has finished', () => {
    render(<GroupEvaluationStatus groupId="g" ownerScope="organization" evaluation={{ state: 'current', evaluatedAt: LATER, failedOrgs: 0 }} onRefresh={vi.fn()} refreshOutcome="evaluated" />);
    expect(screen.getByRole('status')).toHaveTextContent(
      i18n.t('devices:groupEvaluation.evaluated', { time: formatDateTime(LATER) }),
    );
  });

  it('shows and announces that the evaluation is still queued when the wait runs out', () => {
    render(<GroupEvaluationStatus groupId="g" ownerScope="organization" evaluation={{ state: 'pending', evaluatedAt: EVALUATED_AT, failedOrgs: 0 }} onRefresh={vi.fn()} refreshOutcome="timedOut" />);
    const note = screen.getByTestId('group-refresh-timeout-g');
    expect(note).toHaveTextContent(i18n.t('devices:groupEvaluation.stillQueued'));
    expect(note).toBeVisible();
    expect(screen.getByRole('status')).toContainElement(note);
  });

  it('shows the retry time after a rate-limited Refresh', () => {
    render(<GroupEvaluationStatus groupId="g" ownerScope="organization" evaluation={{ state: 'current', evaluatedAt: EVALUATED_AT, failedOrgs: 0 }} onRefresh={vi.fn()} retryAfterSeconds={42} />);
    expect(screen.getByTestId('group-refresh-retry-g')).toHaveTextContent(i18n.t('devices:groupEvaluation.retryAfter', { count: 42 }));
    expect(screen.getByRole('status')).toContainElement(screen.getByTestId('group-refresh-retry-g'));
  });
});

describe('useGroupRefresh', () => {
  const group = { id: 'g', evaluation: { state: 'current' as const, evaluatedAt: EVALUATED_AT, failedOrgs: 0 } };

  it('queues the evaluation, re-reads the group every 5 seconds and stops when the time changes', async () => {
    vi.useFakeTimers();
    let reads = 0;
    mockFetch.mockImplementation(async (_url, init) => {
      if (init?.method === 'POST') return response({ data: { evaluation: { state: 'pending', evaluatedAt: EVALUATED_AT, failedOrgs: 0 } } }, 202);
      reads += 1;
      return response({ data: { id: 'g', evaluation: reads < 2 ? { state: 'pending', evaluatedAt: EVALUATED_AT, failedOrgs: 0 } : { state: 'current', evaluatedAt: LATER, failedOrgs: 0 } } });
    });
    const onEvaluated = vi.fn();
    const { result } = renderHook(() => useGroupRefresh(onEvaluated));

    await act(async () => { await result.current.refresh(group); });
    expect(mockFetch).toHaveBeenCalledWith('/device-groups/g/evaluate', expect.objectContaining({ method: 'POST' }));
    expect(result.current.refreshingIds.has('g')).toBe(true);

    await act(async () => { await vi.advanceTimersByTimeAsync(GROUP_REFRESH_POLL_INTERVAL_MS - 1); });
    expect(reads).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(reads).toBe(1);
    expect(mockFetch).toHaveBeenLastCalledWith('/device-groups/g');
    await act(async () => { await vi.advanceTimersByTimeAsync(GROUP_REFRESH_POLL_INTERVAL_MS); });
    expect(reads).toBe(2);
    expect(onEvaluated).toHaveBeenCalledWith('g');
    expect(result.current.refreshingIds.has('g')).toBe(false);
    expect(result.current.refreshOutcomes.g).toBe('evaluated');
    await act(async () => { await vi.advanceTimersByTimeAsync(GROUP_REFRESH_POLL_INTERVAL_MS * 3); });
    expect(reads).toBe(2);
  });

  it('stops re-reading after two minutes', async () => {
    vi.useFakeTimers();
    let reads = 0;
    mockFetch.mockImplementation(async (_url, init) => {
      if (init?.method === 'POST') return response({ data: { evaluation: { state: 'pending', evaluatedAt: EVALUATED_AT, failedOrgs: 0 } } }, 202);
      reads += 1;
      return response({ data: { id: 'g', evaluation: { state: 'pending', evaluatedAt: EVALUATED_AT, failedOrgs: 0 } } });
    });
    const onEvaluated = vi.fn();
    const { result } = renderHook(() => useGroupRefresh(onEvaluated));
    await act(async () => { await result.current.refresh(group); });
    await act(async () => { await vi.advanceTimersByTimeAsync(GROUP_REFRESH_POLL_TIMEOUT_MS + GROUP_REFRESH_POLL_INTERVAL_MS * 4); });
    expect(reads).toBe(GROUP_REFRESH_POLL_TIMEOUT_MS / GROUP_REFRESH_POLL_INTERVAL_MS);
    expect(result.current.refreshingIds.has('g')).toBe(false);
    // The list is re-read once more so it shows what the server has.
    expect(onEvaluated).toHaveBeenCalledWith('g');
    expect(result.current.refreshOutcomes.g).toBe('timedOut');
  });

  it('clears the outcome of the previous Refresh when Refresh starts again', async () => {
    vi.useFakeTimers();
    mockFetch.mockImplementation(async (_url, init) => {
      if (init?.method === 'POST') return response({ data: {} }, 202);
      return response({ data: { id: 'g', evaluation: { state: 'pending', evaluatedAt: EVALUATED_AT, failedOrgs: 0 } } });
    });
    const { result } = renderHook(() => useGroupRefresh(vi.fn()));
    await act(async () => { await result.current.refresh(group); });
    await act(async () => { await vi.advanceTimersByTimeAsync(GROUP_REFRESH_POLL_TIMEOUT_MS); });
    expect(result.current.refreshOutcomes.g).toBe('timedOut');
    await act(async () => { await result.current.refresh(group); });
    expect(result.current.refreshOutcomes.g).toBeUndefined();
  });

  it('stops polling when unmounted mid-wait', async () => {
    vi.useFakeTimers();
    mockFetch.mockImplementation(async (_url, init) => {
      if (init?.method === 'POST') return response({ data: {} }, 202);
      return response({ data: { id: 'g', evaluation: { state: 'pending', evaluatedAt: EVALUATED_AT, failedOrgs: 0 } } });
    });
    const onEvaluated = vi.fn();
    const { result, unmount } = renderHook(() => useGroupRefresh(onEvaluated));
    await act(async () => { await result.current.refresh(group); });
    await act(async () => { await vi.advanceTimersByTimeAsync(GROUP_REFRESH_POLL_INTERVAL_MS); });
    const calls = mockFetch.mock.calls.length;
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(GROUP_REFRESH_POLL_TIMEOUT_MS * 2);
    expect(mockFetch.mock.calls.length).toBe(calls);
    expect(onEvaluated).not.toHaveBeenCalled();
  });

  it('starts no polling when unmounted while the Refresh request is in flight', async () => {
    vi.useFakeTimers();
    let answer!: (value: Response) => void;
    mockFetch.mockImplementation((_url, init) => {
      if (init?.method === 'POST') return new Promise<Response>((resolve) => { answer = resolve; });
      return Promise.resolve(response({ data: { id: 'g', evaluation: { state: 'current', evaluatedAt: LATER, failedOrgs: 0 } } }));
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onEvaluated = vi.fn();
    const { result, unmount } = renderHook(() => useGroupRefresh(onEvaluated));
    let pending!: Promise<void>;
    act(() => { pending = result.current.refresh(group); });
    unmount();
    answer(response({ data: {} }, 202));
    await pending;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(GROUP_REFRESH_POLL_TIMEOUT_MS * 2);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(onEvaluated).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('keeps the retry time from a 429 and does not toast it', async () => {
    mockFetch.mockResolvedValue(response({ error: 'This group was refreshed less than a minute ago.', code: 'GROUP_REFRESH_RATE_LIMITED', retryAfterSeconds: 37 }, 429));
    const { result } = renderHook(() => useGroupRefresh(vi.fn()));
    await act(async () => { await result.current.refresh(group); });
    expect(result.current.retryAfterSeconds.g).toBe(37);
    expect(result.current.refreshingIds.has('g')).toBe(false);
    expect(showToast).not.toHaveBeenCalled();
  });

  // #13450 item 5.
  it('counts the retry time down each second and clears it when it runs out', async () => {
    vi.useFakeTimers();
    mockFetch.mockResolvedValue(response({ error: 'Rate limited', code: 'GROUP_REFRESH_RATE_LIMITED', retryAfterSeconds: 3 }, 429));
    const { result } = renderHook(() => useGroupRefresh(vi.fn()));
    await act(async () => { await result.current.refresh(group); });
    expect(result.current.retryAfterSeconds.g).toBe(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(result.current.retryAfterSeconds.g).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(result.current.retryAfterSeconds.g).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(result.current.retryAfterSeconds).not.toHaveProperty('g');
  });

  it('a new Refresh ends the countdown of an earlier rate-limited one', async () => {
    vi.useFakeTimers();
    mockFetch.mockResolvedValueOnce(response({ error: 'Rate limited', code: 'GROUP_REFRESH_RATE_LIMITED', retryAfterSeconds: 5 }, 429));
    const { result } = renderHook(() => useGroupRefresh(vi.fn()));
    await act(async () => { await result.current.refresh(group); });
    expect(result.current.retryAfterSeconds.g).toBe(5);
    mockFetch.mockResolvedValue(response({ data: { evaluation: { state: 'pending', evaluatedAt: EVALUATED_AT, failedOrgs: 0 } } }, 202));
    await act(async () => { await result.current.refresh(group); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(result.current.retryAfterSeconds).not.toHaveProperty('g');
  });

  it('tells the user to finish MFA when Refresh is answered 403 MFA_REQUIRED', async () => {
    mockFetch.mockResolvedValue(response({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403));
    const { result } = renderHook(() => useGroupRefresh(vi.fn()));
    await act(async () => { await result.current.refresh(group); });
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: i18n.t('devices:devicesPage.toasts.mfaRequired') }));
    expect(result.current.refreshingIds.has('g')).toBe(false);
  });

  it('shows the server message on 503', async () => {
    mockFetch.mockResolvedValue(response({ error: 'Refresh is unavailable right now. Try again shortly.' }, 503));
    const { result } = renderHook(() => useGroupRefresh(vi.fn()));
    await act(async () => { await result.current.refresh(group); });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Refresh is unavailable right now. Try again shortly.' }));
    expect(result.current.refreshingIds.has('g')).toBe(false);
  });
});
