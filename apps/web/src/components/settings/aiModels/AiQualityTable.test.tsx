import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { jsonRes } from './testFixtures';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { navigateTo } from '@/lib/navigation';
import AiQualityTable from './AiQualityTable';

beforeEach(() => fetchWithAuth.mockReset());

describe('AiQualityTable', () => {
  it('sends the range only when both ends are set, and reports the resolved range', async () => {
    const onRange = vi.fn();
    fetchWithAuth.mockResolvedValue(jsonRes({ groupBy: 'surface', from: '2026-10-01', to: '2026-10-17', orgId: null, rows: [], totals: {}, sources: { failovers: true, continuations: true } }));
    render(<AiQualityTable groupBy="surface" orgId={null} from="" to="" onRange={onRange} />);
    expect(await screen.findByTestId('ai-quality-empty')).toBeTruthy();
    expect(fetchWithAuth.mock.calls[0][0]).toBe('/ai/models/usage/quality?groupBy=surface');
    expect(onRange).toHaveBeenCalledWith({ from: '2026-10-01', to: '2026-10-17' });
  });
  it('401 routes to login', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({}, 401));
    render(<AiQualityTable groupBy="model" orgId={null} from="" to="" onRange={vi.fn()} />);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true }));
  });
  it('a malformed body or a failure shows the error state and logs it', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuth.mockResolvedValue(jsonRes({ rows: 'nope' }));
    render(<AiQualityTable groupBy="model" orgId={null} from="" to="" onRange={vi.fn()} />);
    expect(await screen.findByTestId('ai-quality-error')).toBeTruthy();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
  it('groups by tool profile: header, profile labels, unrecorded rows and the refused tool-call column (W04 #11397)', async () => {
    const m = {
      invocations: 10, costCents: 100, refusals: 0, refusalRate: 0, refusedToolBatches: 3, refusedToolBatchRate: 0.3,
      failovers: null, failoverRate: null, conversations: 3, costPerConversationCents: 33, sessions: 3, flagged: 0, autoFlagged: 0,
      flagRate: 0, switchedAway: 0, continued: null, leftRate: 0, resolvedSessions: 0, medianTurnsToResolution: null,
      agentRuns: 0, agentRunsCompleted: 0, agentCompletionRate: null,
    };
    fetchWithAuth.mockResolvedValue(jsonRes({
      groupBy: 'tool_profile', from: '2026-10-01', to: '2026-10-17', orgId: null,
      rows: [{ ...m, key: 'minimal', label: null, connectionName: null }, { ...m, key: 'unrecorded', label: null, connectionName: null, refusedToolBatches: 0, refusedToolBatchRate: 0 }],
      totals: m, sources: { failovers: false, continuations: false },
    }));
    render(<AiQualityTable groupBy="tool_profile" orgId={null} from="" to="" onRange={vi.fn()} />);
    const table = await screen.findByTestId('ai-quality-table');
    expect(fetchWithAuth.mock.calls[0][0]).toBe('/ai/models/usage/quality?groupBy=tool_profile');
    expect(table.querySelector('thead')!.textContent).toMatch(/Tool profile/);
    expect(table.querySelector('thead')!.textContent).toMatch(/Unusable tool calls/);
    expect(screen.getByTestId('ai-quality-row-minimal').textContent).toMatch(/^Minimal/);
    expect(screen.getByTestId('ai-quality-row-unrecorded').textContent).toMatch(/^Not recorded/);
    expect(screen.getByTestId('ai-quality-refused-batch-minimal').textContent).toMatch(/30%.*3 refused/);
    expect(screen.getByTestId('ai-quality-refused-batch-unrecorded').textContent).toBe('0%');
  });
  it('says a rate with nothing to divide by does not apply, and keeps 0%', async () => {
    const m = {
      invocations: 0, costCents: 0, refusals: 0, refusalRate: 0, refusedToolBatches: 0, refusedToolBatchRate: 0,
      failovers: 0, failoverRate: null, conversations: 0, costPerConversationCents: null, sessions: 0, flagged: 0, autoFlagged: 0,
      flagRate: null, switchedAway: 0, continued: 0, leftRate: null, resolvedSessions: 0, medianTurnsToResolution: null,
      agentRuns: 0, agentRunsCompleted: 0, agentCompletionRate: null,
    };
    fetchWithAuth.mockResolvedValue(jsonRes({
      groupBy: 'surface', from: '2026-10-01', to: '2026-10-17', orgId: null,
      rows: [{ ...m, key: 'chat', label: null, connectionName: null }], totals: { ...m, flagRate: 0 }, sources: { failovers: true, continuations: true },
    }));
    render(<AiQualityTable groupBy="surface" orgId={null} from="" to="" onRange={vi.fn()} />);
    const cells = [...(await screen.findByTestId('ai-quality-row-chat')).querySelectorAll('td')].slice(1).map((c) => c.textContent);
    const no = '—Not applicable';
    expect(cells).toEqual(['0', no, '0%', '0%', no, no, no, no, no]);
    expect(screen.getByTestId('ai-quality-flag-total').textContent).toBe('0%');
  });
  it.each([[200, false], [201, true]])('%i rows from the server: cut is %s, and no more than 200 are shown', async (count, cut) => {
    const m = {
      invocations: 1, costCents: 1, refusals: 0, refusalRate: 0, refusedToolBatches: 0, refusedToolBatchRate: 0,
      failovers: 0, failoverRate: 0, conversations: 1, costPerConversationCents: 1, sessions: 1, flagged: 0, autoFlagged: 0,
      flagRate: 0, switchedAway: 0, continued: 0, leftRate: 0, resolvedSessions: 0, medianTurnsToResolution: null,
      agentRuns: 0, agentRunsCompleted: 0, agentCompletionRate: null,
    };
    fetchWithAuth.mockResolvedValue(jsonRes({
      groupBy: 'model', from: '2026-10-01', to: '2026-10-17', orgId: null,
      rows: Array.from({ length: count }, (_, i) => ({ ...m, key: `m${i}`, label: `Model ${i}`, connectionName: null })),
      totals: m, sources: { failovers: true, continuations: true },
    }));
    render(<AiQualityTable groupBy="model" orgId={null} from="" to="" onRange={vi.fn()} />);
    await screen.findByTestId('ai-quality-table');
    expect(screen.queryByTestId('ai-quality-truncated') !== null).toBe(cut);
    expect(screen.queryByTestId('ai-quality-row-m200')).toBeNull();
  });
});
