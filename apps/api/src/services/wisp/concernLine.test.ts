import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConcernSubjectKind } from '@breeze/shared';

/** services/wisp/concernLine.ts — the one line every unprompted Wisp post is made of. */
const h = vi.hoisted(() => ({ resolve: vi.fn(), createEntityResolver: vi.fn(), captureException: vi.fn() }));

vi.mock('./entityRefs', () => ({
  createEntityResolver: (ctx: unknown) => h.createEntityResolver(ctx),
  isResolveFailure: (r: object) => 'reason' in r,
}));
vi.mock('../sentry', () => ({ captureException: (...a: unknown[]) => h.captureException(...a) }));

import { byUrgency, concernLine, concernNudgeTitle, concernSubjectNames, cutAtWord, joinForLockScreen, LOCK_SCREEN_BODY_MAX } from './concernLine';
import type { GrantCeiling } from './grantAuthority';

const ceiling = { grantId: 'g1' } as GrantCeiling;
const about = (id: string, kind: ConcernSubjectKind) => ({ id, subject: { kind, id: `subject-${id}` } });

beforeEach(() => {
  h.resolve.mockReset();
  h.captureException.mockReset();
  h.createEntityResolver.mockReset().mockReturnValue(h.resolve);
});

describe('cutAtWord', () => {
  it('leaves text that fits alone', () => {
    expect(cutAtWord('Disk is full', 12)).toBe('Disk is full');
  });
  it('cuts back to the last whole word and drops the punctuation left hanging', () => {
    expect(cutAtWord('Nightly backup failed twice', 20)).toBe('Nightly backup…');
    expect(cutAtWord('Backup failed, retry pending', 16)).toBe('Backup failed…');
  });
  it('keeps the last word when the cut falls exactly at its end', () => {
    expect(cutAtWord('Nightly backup failed', 15)).toBe('Nightly backup…');
  });
  it('cuts one long word where it falls, by code point', () => {
    expect(cutAtWord('🙂🙂🙂🙂🙂🙂', 4)).toBe('🙂🙂🙂…');
  });
});

describe('concernLine', () => {
  it('names the subject, then the first sentence of the problem', () => {
    expect(concernLine({ summary: 'Disk is 94% full. Imaging exports write there tonight.' }, 'NW-FS-01')).toBe('NW-FS-01: Disk is 94% full');
  });
  it('a dot inside a version number does not end the sentence', () => {
    expect(concernLine({ summary: 'Agent v0.127.0 uses 2.5 GB of memory. Restart it.' }, 'PC-1')).toBe('PC-1: Agent v0.127.0 uses 2.5 GB of memory');
  });
  it('does not repeat a name the summary already leads with, whatever its case', () => {
    expect(concernLine({ summary: 'nw-fs-01 is 94% full.' }, 'NW-FS-01')).toBe('nw-fs-01 is 94% full');
  });
  it('web-10 does not lead with web-1', () => {
    expect(concernLine({ summary: 'web-10 answers for it while it reboots.' }, 'web-1')).toBe('web-1: web-10 answers for it while it reboots');
  });
  it('with no name it is the problem alone, cut at a word', () => {
    const line = concernLine({ summary: `${'Memory pressure '.repeat(8)}all day` }, undefined);
    expect(line).toBe(`${'Memory pressure '.repeat(5)}Memory…`);
    expect([...line].length).toBeLessThanOrEqual(90);
  });
});

describe('concernNudgeTitle (#12942)', () => {
  it('names the subject, then the problem, and cuts at a word within a push title', () => {
    const title = concernNudgeTitle({ summary: 'Disk C: is 94% full and imaging exports fail tonight. Update 2026-11-30 08:00Z: 95%.' }, 'NW-FS-01');
    expect(title).toBe('Wisp: NW-FS-01: Disk C: is 94% full and imaging exports…');
    expect([...title].length).toBeLessThanOrEqual(60);
  });

  it('leaves out a dated update after the first sentence, and works without a name', () => {
    expect(concernNudgeTitle({ summary: 'Disk spikes recurring. Update 2026-11-30 08:00Z: new spike.' }, undefined)).toBe('Wisp: Disk spikes recurring');
  });
});

describe('byUrgency', () => {
  it('sorts highest severity first, then the most recently updated', () => {
    const c = (id: string, severity: 'info' | 'medium' | 'high', hour: number) => ({ id, severity, updatedAt: `2026-12-21T0${hour}:00:00.000Z` });
    expect([c('info', 'info', 9), c('old', 'high', 1), c('medium', 'medium', 8), c('new', 'high', 2)].sort(byUrgency).map((x) => x.id))
      .toEqual(['new', 'old', 'medium', 'info']);
  });
});

describe('joinForLockScreen', () => {
  it('joins whole lines while they fit, and stops at the first that does not', () => {
    const filler = 'x'.repeat(LOCK_SCREEN_BODY_MAX - 'one · '.length);
    expect(joinForLockScreen(['one', 'two', 'three'])).toBe('one · two · three');
    expect(joinForLockScreen(['one', filler])).toBe(`one · ${filler}`);
    expect(joinForLockScreen(['one', `${filler}x`, 'three'])).toBe('one');
  });
  it('cuts a first line that is too long on its own', () => {
    const body = joinForLockScreen([`${'word '.repeat(40)}end`]);
    expect([...body].length).toBeLessThanOrEqual(LOCK_SCREEN_BODY_MAX);
    expect(body.endsWith('word…')).toBe(true);
  });
});

describe('concernSubjectNames', () => {
  it('names device and organization subjects through the ceiling, and never looks up another kind', async () => {
    h.resolve.mockImplementation(async (ref: { kind: string }) => ({ label: `a ${ref.kind}` }));
    const names = await concernSubjectNames(ceiling, [about('a', 'device'), about('b', 'org'), about('c', 'ticket')], 'wisp_test');
    expect([...names]).toEqual([['a', 'a device'], ['b', 'a organization']]);
    expect(h.createEntityResolver).toHaveBeenCalledWith({ ceiling });
    expect(h.resolve.mock.calls.map(([ref]) => ref)).toEqual([
      { kind: 'device', id: 'subject-a' }, { kind: 'organization', id: 'subject-b' },
    ]);
  });
  it('reads nothing when no subject may be named', async () => {
    expect((await concernSubjectNames(ceiling, [about('a', 'ticket')], 'wisp_test')).size).toBe(0);
    expect(h.createEntityResolver).not.toHaveBeenCalled();
  });
  it('a refused or failed lookup leaves that line without a name and the others with theirs', async () => {
    const boom = new Error('read failed');
    h.resolve
      .mockResolvedValueOnce({ reason: 'outside_ceiling' })
      .mockRejectedValueOnce(boom)
      .mockResolvedValueOnce({ label: 'PC-3' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const names = await concernSubjectNames(ceiling, [about('refused', 'device'), about('failed', 'device'), about('ok', 'device')], 'wisp_test');
      expect([...names]).toEqual([['ok', 'PC-3']]);
      expect(concernLine({ summary: 'Disk is full.' }, names.get('refused'))).toBe('Disk is full');
      // A refusal is an answer; only the failed read is reported.
      expect(h.captureException).toHaveBeenCalledTimes(1);
      expect(h.captureException).toHaveBeenCalledWith(boom, undefined, { grantId: 'g1', concernId: 'failed', area: 'wisp_test' });
    } finally {
      warn.mockRestore();
    }
  });
});
