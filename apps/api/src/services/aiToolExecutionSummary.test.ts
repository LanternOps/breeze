import { describe, expect, it } from 'vitest';
import { shownExecutionError, summarizeToolExecutions } from './aiToolExecutionSummary';

const group = (toolName: string, status: string, date: string, count: string, durationMsSum: string | null = null, durationMsCount = '0') =>
  ({ toolName, status, date, count, durationMsSum, durationMsCount });

describe('summarizeToolExecutions', () => {
  it('adds the groups up per status, tool and day', () => {
    expect(summarizeToolExecutions([
      group('b_tool', 'completed', '2026-10-30', '2', '300', '2'),
      group('a_tool', 'refused', '2026-10-29', '3'),
      group('b_tool', 'failed', '2026-10-29', '2', '101', '1'),
      group('c_tool', 'executing', '2026-10-28', '1'),
    ])).toEqual({
      total: 8,
      byStatus: { completed: 2, refused: 3, failed: 2, executing: 1 },
      byTool: [
        // The average is over the calls that have a duration (401 / 3).
        { toolName: 'b_tool', count: 4, avgDurationMs: 134, successRate: 0.5 },
        { toolName: 'a_tool', count: 3, avgDurationMs: null, successRate: 0 },
        { toolName: 'c_tool', count: 1, avgDurationMs: null, successRate: 0 },
      ],
      timeSeries: [
        { date: '2026-10-28', completed: 0, failed: 0, rejected: 0, refused: 0 },
        { date: '2026-10-29', completed: 0, failed: 2, rejected: 0, refused: 3 },
        { date: '2026-10-30', completed: 2, failed: 0, rejected: 0, refused: 0 },
      ],
    });
  });

  it('nothing read gives empty figures', () => {
    expect(summarizeToolExecutions([])).toEqual({ total: 0, byStatus: {}, byTool: [], timeSeries: [] });
  });
});

describe('shownExecutionError', () => {
  const end = (status: string, over: object = {}) => ({ status, errorCode: null, error: null, ...over }) as Parameters<typeof shownExecutionError>[1];

  it('gives the reason of a request that ended without completing', () => {
    expect(shownExecutionError(null, end('rejected'))).toBe('the approval was denied, so it did not run');
    expect(shownExecutionError(null, end('expired'))).toBe('the approval expired, so it did not run');
    expect(shownExecutionError(null, end('failed', { errorCode: 'device_offline' }))).toBe('device_offline');
    expect(shownExecutionError(null, end('failed', { errorCode: 'device_offline', error: 'No route' }))).toBe('No route');
  });

  it('keeps the text of the call when there is one', () => {
    expect(shownExecutionError('own', null)).toBe('own');
    expect(shownExecutionError(null, undefined)).toBeNull();
    expect(shownExecutionError('own', end('rejected'))).toBe('own');
    expect(shownExecutionError(null, end('completed'))).toBeNull();
    expect(shownExecutionError(null, end('executing'))).toBeNull();
  });
});
