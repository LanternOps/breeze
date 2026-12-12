import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { parseGroupTargetWarnings, parseGroupVerdicts, useGroupExecutionVerdicts } from './groupExecutionVerdicts';
import { fetchWithAuth } from '../stores/auth';

vi.mock('../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

describe('parseGroupVerdicts', () => {
  it('keeps every field of a summary and the policy effect', () => {
    const verdict = {
      groupId: 'g-1',
      execution: {
        source: 'refused', reason: 'refused_fields', fields: ['hostname'], causeGroupId: 'g-2',
        memberCount: 4, admitted: 1, proposed: 2, removalProposed: 3,
      },
      policyEffect: { skips: ['patch'], applies: ['monitoring'] },
    };
    expect(parseGroupVerdicts({ data: [verdict] })).toEqual([verdict]);
  });

  it('reads a refusal that names no deciding group', () => {
    const verdict = { groupId: 'g-1', execution: { source: 'refused', reason: 'unavailable', fields: [], memberCount: 2 } };
    expect(parseGroupVerdicts({ data: [verdict] })).toEqual([verdict]);
  });

  it('drops anything malformed', () => {
    expect(parseGroupVerdicts(null)).toEqual([]);
    expect(parseGroupVerdicts({ data: 'no' })).toEqual([]);
    expect(parseGroupVerdicts({
      data: [
        null,
        { groupId: 'g', execution: { source: 'other', memberCount: 1 } },
        { groupId: 'g', execution: { source: 'members' } },
        { execution: { source: 'members', memberCount: 1 } },
      ],
    })).toEqual([]);
  });

  it('keeps a refusal whose reason it does not know, without the reason', () => {
    expect(parseGroupVerdicts({ data: [{ groupId: 'g', execution: { source: 'refused', reason: 'new', memberCount: 0 } }] }))
      .toEqual([{ groupId: 'g', execution: { source: 'refused', memberCount: 0 } }]);
  });
});

describe('parseGroupTargetWarnings (#13871)', () => {
  it('reads the warnings of a save answer', () => {
    expect(parseGroupTargetWarnings({ id: 'a-1', warnings: ['Device group g-1 was excluded.'] })).toEqual(['Device group g-1 was excluded.']);
  });

  it('answers none when the field is absent, as from an API that does not send it', () => {
    expect(parseGroupTargetWarnings({ id: 'a-1' })).toEqual([]);
    expect(parseGroupTargetWarnings(null)).toEqual([]);
  });

  it('drops what is not a warning', () => {
    expect(parseGroupTargetWarnings({ warnings: 'one' })).toEqual([]);
    expect(parseGroupTargetWarnings({ warnings: ['kept', 3, '', null] })).toEqual(['kept']);
  });
});

describe('useGroupExecutionVerdicts', () => {
  const fetchMock = vi.mocked(fetchWithAuth);
  const answer = (init?: RequestInit) => {
    const { groupIds } = JSON.parse(String(init?.body)) as { groupIds: string[] };
    return new Response(JSON.stringify({
      data: groupIds.map((groupId) => ({ groupId, execution: { source: 'members', memberCount: 1 } })),
    }));
  };
  const down = () => new Response('{}', { status: 500 });

  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('asks in requests of at most 20 groups', async () => {
    fetchMock.mockImplementation(async (_url, init) => answer(init));
    const ids = Array.from({ length: 45 }, (_, i) => `g-${i}`);
    const { result } = renderHook(() => useGroupExecutionVerdicts(ids));
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).groupIds.length)).toEqual([20, 20, 5]);
    expect(result.current.verdictFor('g-44')).toBeDefined();
  });

  it('logs a failed answer, asks again when the selection changes, and counts that as pending', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockImplementation(async () => down());
    const { result, rerender } = renderHook(({ ids }) => useGroupExecutionVerdicts(ids), { initialProps: { ids: ['a'] } });
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(warn).toHaveBeenCalledWith(expect.any(String), 500);

    let release = () => {};
    fetchMock.mockImplementation(
      (_url, init) => new Promise<Response>((resolve) => { release = () => resolve(answer(init)); }),
    );
    rerender({ ids: ['a', 'b'] });
    expect(result.current.pending).toBe(true);
    rerender({ ids: ['a'] });
    expect(result.current.pending).toBe(true);
    await act(async () => release());
    await waitFor(() => expect(result.current.verdictFor('a')).toBeDefined());
    warn.mockRestore();
  });
});
