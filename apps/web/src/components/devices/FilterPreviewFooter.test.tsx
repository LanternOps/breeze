import '@/lib/i18n';

import { render, screen, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';

import { FilterPreviewFooter } from './FilterPreviewFooter';
import { fetchWithAuth } from '../../stores/auth';
import { ListOptionsOrgContext, listOptionsOrgId } from './listOptionsOrg';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn()
}));

const fetchMock = vi.mocked(fetchWithAuth);

function okResponse(totalCount: number) {
  return { ok: true, status: 200, json: async () => ({ data: { totalCount } }) } as unknown as Response;
}

function group(...conditions: FilterConditionGroup['conditions']): FilterConditionGroup {
  return { operator: 'AND', conditions };
}

async function flushDebounce() {
  await act(async () => {
    vi.advanceTimersByTime(400);
  });
  // let the awaited fetch + json resolve
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('FilterPreviewFooter (#9857)', () => {
  it('site chip with no site ticked: no request, neutral hint, no count', async () => {
    fetchMock.mockResolvedValue(okResponse(0));
    render(<FilterPreviewFooter group={group({ field: 'siteId', operator: 'in', value: [] })} />);
    await flushDebounce();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('filter-preview-hint')).toHaveTextContent('Pick a value to see matching devices');
    expect(screen.queryByTestId('filter-preview-count')).toBeNull();
  });

  it('group chip with an empty string value is also treated as awaiting a value', async () => {
    fetchMock.mockResolvedValue(okResponse(0));
    render(<FilterPreviewFooter group={group({ field: 'groupId', operator: 'equals', value: '' })} />);
    await flushDebounce();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('filter-preview-hint')).toBeInTheDocument();
  });

  it('keeps the count once a value is chosen, with a singular form for one match', async () => {
    fetchMock.mockResolvedValue(okResponse(1));
    render(<FilterPreviewFooter group={group({ field: 'siteId', operator: 'in', value: ['site-1'] })} />);
    await flushDebounce();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('filter-preview-count')).toHaveTextContent('~1 device matches');
    expect(screen.queryByTestId('filter-preview-hint')).toBeNull();
  });

  it('uses the plural form for several matches', async () => {
    fetchMock.mockResolvedValue(okResponse(7));
    render(<FilterPreviewFooter group={group({ field: 'siteId', operator: 'in', value: ['a', 'b'] })} />);
    await flushDebounce();

    expect(screen.getByTestId('filter-preview-count')).toHaveTextContent('~7 devices match');
  });

  it('value-less operators (isNull) still preview', async () => {
    fetchMock.mockResolvedValue(okResponse(4));
    render(<FilterPreviewFooter group={group({ field: 'siteId', operator: 'isNull', value: '' })} />);
    await flushDebounce();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('filter-preview-count')).toHaveTextContent('~4 devices match');
  });
});

describe('FilterPreviewFooter state transitions', () => {
  it('aborts an in-flight preview and drops the count when the value is cleared, then refetches when set again', async () => {
    let firstSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_url, init) => {
      firstSignal = (init as RequestInit).signal ?? undefined;
      return new Promise<Response>(() => {}); // never resolves: stays in flight
    });
    const filled = group({ field: 'siteId', operator: 'in', value: ['site-1'] });
    const { rerender } = render(<FilterPreviewFooter group={filled} />);
    await flushDebounce();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('filter-preview-count')).toHaveTextContent('…counting');

    rerender(<FilterPreviewFooter group={group({ field: 'siteId', operator: 'in', value: [] })} />);
    await flushDebounce();
    expect(firstSignal?.aborted).toBe(true);
    expect(screen.getByTestId('filter-preview-hint')).toBeInTheDocument();
    expect(screen.queryByTestId('filter-preview-count')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(okResponse(2));
    rerender(<FilterPreviewFooter group={group({ field: 'siteId', operator: 'in', value: ['site-2'] })} />);
    await flushDebounce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('filter-preview-count')).toHaveTextContent('~2 devices match');
  });
});

// #14387: the footer counts the conditions the list applies
// (withoutIncompleteConditions), never a half-built one beside them.
describe('FilterPreviewFooter: the same conditions as the list', () => {
  const sentBody = (call = 0) => JSON.parse(String((fetchMock.mock.calls[call]![1] as RequestInit).body));

  it('leaves a condition with no value out of the request (a "Site is" row beside a complete one)', async () => {
    fetchMock.mockResolvedValue(okResponse(5));
    render(<FilterPreviewFooter group={group(
      { field: 'status', operator: 'equals', value: 'online' },
      { field: 'siteId', operator: 'equals', value: '' },
    )} />);
    await flushDebounce();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentBody().conditions).toEqual(group({ field: 'status', operator: 'equals', value: 'online' }));
    expect(screen.getByTestId('filter-preview-count')).toHaveTextContent('~5 devices match');
  });

  it('leaves blank text, NaN and half-filled ranges out, at any depth, as the list does', async () => {
    fetchMock.mockResolvedValue(okResponse(2));
    render(<FilterPreviewFooter group={group(
      { field: 'hostname', operator: 'equals', value: '   ' },
      { field: 'metrics.cpuPercent', operator: 'greaterThan', value: Number.NaN },
      { field: 'lastSeenAt', operator: 'withinLast', value: { amount: Number.NaN, unit: 'days' } },
      { operator: 'OR', conditions: [
        { field: 'siteId', operator: 'in', value: [] },
        { field: 'osType', operator: 'equals', value: 'linux' },
      ] },
    )} />);
    await flushDebounce();

    expect(sentBody().conditions).toEqual(group(
      { operator: 'OR', conditions: [{ field: 'osType', operator: 'equals', value: 'linux' }] },
    ));
  });

  it('with nothing complete left, asks nothing and shows the hint, nested groups included', async () => {
    fetchMock.mockResolvedValue(okResponse(0));
    render(<FilterPreviewFooter group={group(
      { field: 'hostname', operator: 'contains', value: '   ' },
      { operator: 'OR', conditions: [{ field: 'siteId', operator: 'in', value: [] }] },
    )} />);
    await flushDebounce();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('filter-preview-hint')).toBeInTheDocument();
    expect(screen.queryByTestId('filter-preview-count')).toBeNull();
  });

  it('asks again only when a complete condition changes, not when a half-built one does', async () => {
    fetchMock.mockResolvedValue(okResponse(3));
    const online = { field: 'status', operator: 'equals', value: 'online' } as const;
    const { rerender } = render(<FilterPreviewFooter group={group(online, { field: 'hostname', operator: 'equals', value: '' })} />);
    await flushDebounce();
    rerender(<FilterPreviewFooter group={group(online, { field: 'hostname', operator: 'equals', value: ' ' })} />);
    await flushDebounce();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a value-less operator still counts as complete', async () => {
    fetchMock.mockResolvedValue(okResponse(4));
    render(<FilterPreviewFooter group={group(
      { field: 'siteId', operator: 'isNotNull', value: '' },
      { field: 'isHeadless', operator: 'equals', value: false },
    )} />);
    await flushDebounce();
    expect(sentBody().conditions.conditions).toHaveLength(2);
  });
});

describe('FilterPreviewFooter: a failed preview', () => {
  it('drops the earlier number when the next preview is refused', async () => {
    fetchMock.mockResolvedValueOnce(okResponse(9));
    const { rerender } = render(<FilterPreviewFooter group={group({ field: 'status', operator: 'equals', value: 'online' })} />);
    await flushDebounce();
    expect(screen.getByTestId('filter-preview-count')).toHaveTextContent('~9 devices match');

    fetchMock.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'Invalid filter' }) } as unknown as Response);
    rerender(<FilterPreviewFooter group={group({ field: 'status', operator: 'equals', value: 'offline' })} />);
    await flushDebounce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/~9/)).toBeNull();
    expect(screen.getByTestId('filter-preview-count')).toHaveTextContent('');
  });

  it('drops the earlier number when the next preview fails on the network', async () => {
    fetchMock.mockResolvedValueOnce(okResponse(9));
    const { rerender } = render(<FilterPreviewFooter group={group({ field: 'status', operator: 'equals', value: 'online' })} />);
    await flushDebounce();

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    rerender(<FilterPreviewFooter group={group({ field: 'status', operator: 'equals', value: 'offline' })} />);
    await flushDebounce();
    expect(screen.queryByText(/~9/)).toBeNull();
  });

  it('drops the earlier number when the answer holds no count', async () => {
    fetchMock.mockResolvedValueOnce(okResponse(9));
    const { rerender } = render(<FilterPreviewFooter group={group({ field: 'status', operator: 'equals', value: 'online' })} />);
    await flushDebounce();

    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: {} }) } as unknown as Response);
    rerender(<FilterPreviewFooter group={group({ field: 'status', operator: 'equals', value: 'offline' })} />);
    await flushDebounce();
    expect(screen.queryByText(/~9/)).toBeNull();
  });
});

describe('FilterPreviewFooter: the organization it counts in (#14214)', () => {
  const online = group({ field: 'status', operator: 'equals', value: 'online' });

  it('counts in the organization of the list it is in, when the list is pinned to one', async () => {
    fetchMock.mockResolvedValue(okResponse(3));
    render(
      <ListOptionsOrgContext.Provider value="org-record">
        <FilterPreviewFooter group={online} />
      </ListOptionsOrgContext.Provider>,
    );
    await flushDebounce();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('/filters/preview');
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ orgIdOverride: 'org-record' });
  });

  it('counts over every organization in a list over all of them, while the switcher names one', async () => {
    fetchMock.mockResolvedValue(okResponse(3));
    render(
      <ListOptionsOrgContext.Provider value={listOptionsOrgId({ scope: 'all' }, 'org-switcher')}>
        <FilterPreviewFooter group={online} />
      </ListOptionsOrgContext.Provider>,
    );
    await flushDebounce();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ orgIdOverride: null });
  });

  it('outside a pinned list it names no organization, so the switcher\'s applies', async () => {
    fetchMock.mockResolvedValue(okResponse(3));
    render(<FilterPreviewFooter group={online} />);
    await flushDebounce();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![1]).not.toHaveProperty('orgIdOverride');
  });
});

describe('FilterPreviewFooter: a software version', () => {
  const version = (name: string, typed: string) => ({ field: 'software.version', operator: 'below', value: { name, version: typed } }) as const;

  it.each([['', ''], ['Example Browser', ''], ['Example Browser', '  '], ['', '12.1']])('asks nothing for the name "%s" and the version "%s"', async (name, typed) => {
    fetchMock.mockResolvedValue(okResponse(0));
    render(<FilterPreviewFooter group={group(version(name, typed))} />);
    await flushDebounce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('filter-preview-hint')).toBeInTheDocument();
  });

  it('asks once both are there', async () => {
    fetchMock.mockResolvedValue(okResponse(2));
    const { rerender } = render(<FilterPreviewFooter group={group(version('Example Browser', ''))} />);
    await flushDebounce();
    rerender(<FilterPreviewFooter group={group(version('Example Browser', '12.1'))} />);
    await flushDebounce();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('filter-preview-count')).toHaveTextContent('~2 devices match');
  });

  it('leaves one without a version out beside others, at any depth', async () => {
    fetchMock.mockResolvedValue(okResponse(5));
    const online = { field: 'status', operator: 'equals', value: 'online' } as const;
    render(<FilterPreviewFooter group={group(
      online, version('Example Browser', ''), { operator: 'OR', conditions: [version('Example Browser', '')] },
    )} />);
    await flushDebounce();
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body)).conditions).toEqual(group(online));
  });
});
