import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery } from '@breeze/shared';
import {
  HANDOFF_STORAGE_PREFIX,
  HANDOFF_TTL_MS,
  LEGACY_DEPLOY_HASH_MAX_IDS,
  SelectionHandoffError,
  deployHandoffPath,
  deployDevicesPath,
  parseDeployHash,
  putSelection,
  takeSelection,
} from './selectionHandoff';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const QUERY: DeviceListQuery = {
  scope: { orgIds: ['org-1'] },
  class: 'agent',
  filter: { operator: 'AND', conditions: [{ field: 'software.installed', operator: 'contains', value: 'chrome' }] },
  search: 'web',
  page: 3,
  pageSize: 50,
};

describe('selectionHandoff', () => {
  beforeEach(() => window.sessionStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it('putSelection writes the selection to sessionStorage under a new nonce', () => {
    const nonce = putSelection({ mode: 'ids', ids: [uuid(1), uuid(2)] });
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    const raw = window.sessionStorage.getItem(`${HANDOFF_STORAGE_PREFIX}${nonce}`);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw!).selection).toEqual({ mode: 'ids', ids: [uuid(1), uuid(2)] });
  });

  it('gives each selection its own nonce', () => {
    const a = putSelection({ mode: 'ids', ids: [uuid(1)] });
    const b = putSelection({ mode: 'ids', ids: [uuid(1)] });
    expect(a).not.toBe(b);
  });

  it('takeSelection reads a selection once and deletes it', () => {
    const nonce = putSelection({ mode: 'ids', ids: [uuid(1)] });
    expect(takeSelection(nonce)).toEqual({ mode: 'ids', ids: [uuid(1)] });
    expect(window.sessionStorage.getItem(`${HANDOFF_STORAGE_PREFIX}${nonce}`)).toBeNull();
    expect(takeSelection(nonce)).toBeNull();
  });

  it('carries 600 ticked ids as 600, in order', () => {
    const ids = Array.from({ length: 600 }, (_, i) => uuid(i + 1));
    const nonce = putSelection({ mode: 'ids', ids });
    const taken = takeSelection(nonce);
    expect(taken).toEqual({ mode: 'ids', ids });
    expect(taken?.mode === 'ids' && taken.ids.length).toBe(600);
  });

  it('carries a matching selection as its captured query and exclusions, unchanged', () => {
    const nonce = putSelection({ mode: 'matching', query: QUERY, excluded: [`agent:${uuid(9)}`] });
    expect(takeSelection<DeviceListQuery>(nonce)).toEqual({
      mode: 'matching',
      query: QUERY,
      excluded: [`agent:${uuid(9)}`],
    });
  });

  it('returns null for an unknown, malformed or expired nonce', () => {
    expect(takeSelection('0'.repeat(32))).toBeNull();
    expect(takeSelection('../../etc')).toBeNull();
    const now = 1_000_000;
    const nonce = putSelection({ mode: 'ids', ids: [uuid(1)] }, now);
    expect(takeSelection(nonce, now + HANDOFF_TTL_MS + 1)).toBeNull();
    // An expired entry is deleted when it is read.
    expect(window.sessionStorage.getItem(`${HANDOFF_STORAGE_PREFIX}${nonce}`)).toBeNull();
  });

  it('returns null for an entry whose shape is not a selection', () => {
    const nonce = 'a'.repeat(32);
    window.sessionStorage.setItem(`${HANDOFF_STORAGE_PREFIX}${nonce}`, JSON.stringify({ v: 1, at: Date.now(), selection: { mode: 'ids', ids: [1, 2] } }));
    expect(takeSelection(nonce)).toBeNull();
    window.sessionStorage.setItem(`${HANDOFF_STORAGE_PREFIX}${nonce}`, '{not json');
    expect(takeSelection(nonce)).toBeNull();
  });

  it('drops expired entries when it writes a new one', () => {
    const now = 5_000_000;
    const old = putSelection({ mode: 'ids', ids: [uuid(1)] }, now);
    putSelection({ mode: 'ids', ids: [uuid(2)] }, now + HANDOFF_TTL_MS + 1);
    expect(window.sessionStorage.getItem(`${HANDOFF_STORAGE_PREFIX}${old}`)).toBeNull();
  });

  it('throws SelectionHandoffError when the browser refuses the write', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    expect(() => putSelection({ mode: 'ids', ids: [uuid(1)] })).toThrow(SelectionHandoffError);
  });

  it('deployHandoffPath points the deploy wizard at the nonce', () => {
    expect(deployHandoffPath('ab'.repeat(16))).toBe(`/software#deploy=@${'ab'.repeat(16)}`);
  });

  describe('parseDeployHash', () => {
    it('reads a reference', () => {
      const nonce = 'c'.repeat(32);
      expect(parseDeployHash(`#deploy=@${nonce}`)).toEqual({ kind: 'ref', nonce });
    });

    it('reads the ids of an old link, up to 200', () => {
      const ids = Array.from({ length: LEGACY_DEPLOY_HASH_MAX_IDS }, (_, i) => uuid(i + 1));
      expect(LEGACY_DEPLOY_HASH_MAX_IDS).toBe(200);
      expect(parseDeployHash(`#deploy=${ids.join(',')}`)).toEqual({ kind: 'ids', ids });
      expect(parseDeployHash('deploy=dev-a,dev-b')).toEqual({ kind: 'ids', ids: ['dev-a', 'dev-b'] });
    });

    it('carries the organization of the devices, and reads it back', () => {
      const path = deployDevicesPath(['dev-a', 'dev-b'], 'org-1');
      expect(path).toBe('/software#deploy=dev-a,dev-b&org=org-1');
      expect(parseDeployHash(path.slice(path.indexOf('#')))).toEqual({ kind: 'ids', ids: ['dev-a', 'dev-b'], orgId: 'org-1' });
      expect(deployDevicesPath(['dev-a'])).toBe('/software#deploy=dev-a');
      expect(parseDeployHash('#deploy=&org=org-1')).toBeNull();
    });

    it('is null for any other hash or an empty one', () => {
      expect(parseDeployHash('')).toBeNull();
      expect(parseDeployHash('#deployments')).toBeNull();
      expect(parseDeployHash('#deploy=')).toBeNull();
      expect(parseDeployHash('#deploy=@')).toBeNull();
    });
  });
});
