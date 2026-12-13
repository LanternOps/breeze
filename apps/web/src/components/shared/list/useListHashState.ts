// The list's transient state (filter, groups, search, sort, page, size, class)
// lives in window.location.hash so a view is linkable and survives reloads.
import { useCallback } from 'react';
import { LIST_PAGE_SIZES, type FilterConditionGroup, type ListPageSize } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from '../../../lib/hashParams';
import { replaceUrl } from '../../../lib/replaceUrl';
import { useHashState } from '../../../lib/useHashState';

export interface ListHashState {
  filter: FilterConditionGroup | null;
  groupIds: string[];
  search: string;
  sort: { key: string; dir: 'asc' | 'desc' } | null;
  page: number;
  pageSize: ListPageSize | null;
  cls: string | null;
}

export const EMPTY_LIST_HASH_STATE: ListHashState = {
  filter: null,
  groupIds: [],
  search: '',
  sort: null,
  page: 1,
  pageSize: null,
  cls: null,
};

export interface ListHashOptions {
  hashPrefix?: string;
  knownTabs?: readonly string[];
}

const MAX_PAGE_SIZE = 200;
const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

// Pure, isomorphic base64url (unpadded).
function toBase64Url(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!, b = bytes[i + 1], c = bytes[i + 2];
    out += B64URL_ALPHABET[a >> 2]! + B64URL_ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    if (b !== undefined) out += B64URL_ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)]!;
    if (c !== undefined) out += B64URL_ALPHABET[c & 63]!;
  }
  return out;
}

function fromBase64Url(s: string): string {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function encodeListFilter(group: FilterConditionGroup | null): string {
  if (!group || !Array.isArray(group.conditions) || group.conditions.length === 0) return '';
  return toBase64Url(JSON.stringify(group));
}

export function decodeListFilter(raw: string): FilterConditionGroup | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(fromBase64Url(raw));
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      !Array.isArray((parsed as { conditions?: unknown }).conditions)
    ) {
      return null;
    }
    return parsed as FilterConditionGroup;
  } catch {
    return null;
  }
}

function keyName(name: string, opts?: ListHashOptions): string {
  return opts?.hashPrefix ? `${opts.hashPrefix}.${name}` : name;
}

export function parseListHash(hash: string, opts?: ListHashOptions): ListHashState {
  const { params } = parseHashGrammar(hash, opts?.knownTabs ?? []);
  const get = (name: string): string | null => {
    const v = params[keyName(name, opts)];
    return v && v.length > 0 ? v.join(',') : null;
  };

  const filter = decodeListFilter(get('filters') ?? '');

  const groupRaw = params[keyName('group', opts)];
  const groupIds = groupRaw ? [...groupRaw] : [];

  const search = get('q') ?? '';

  let sort: ListHashState['sort'] = null;
  const sortRaw = get('sort');
  if (sortRaw) {
    const dot = sortRaw.lastIndexOf('.');
    const key = dot > 0 ? sortRaw.slice(0, dot) : '';
    const dir = dot > 0 ? sortRaw.slice(dot + 1) : '';
    if (key && (dir === 'asc' || dir === 'desc')) sort = { key, dir };
  }

  const pageRaw = get('page');
  const pageNum = pageRaw && /^\d+$/.test(pageRaw) ? Number(pageRaw) : 1;
  const page = Number.isSafeInteger(pageNum) && pageNum >= 1 ? pageNum : 1;

  let pageSize: ListPageSize | null = null;
  const sizeRaw = get('size');
  if (sizeRaw && /^\d+$/.test(sizeRaw)) {
    const n = Number(sizeRaw);
    if (n > MAX_PAGE_SIZE) pageSize = MAX_PAGE_SIZE as ListPageSize;
    else if ((LIST_PAGE_SIZES as readonly number[]).includes(n)) pageSize = n as ListPageSize;
  }

  return { filter, groupIds, search, sort, page, pageSize, cls: get('class') };
}

export function writeListHash(
  currentHash: string,
  state: ListHashState,
  opts?: ListHashOptions,
): string {
  const filterRaw = encodeListFilter(state.filter);
  const owned: Record<string, string[] | null> = {
    [keyName('filters', opts)]: filterRaw ? [filterRaw] : null,
    [keyName('group', opts)]: state.groupIds.length > 0 ? state.groupIds : null,
    [keyName('q', opts)]: state.search !== '' ? [state.search] : null,
    [keyName('sort', opts)]: state.sort ? [`${state.sort.key}.${state.sort.dir}`] : null,
    [keyName('page', opts)]: state.page > 1 ? [String(state.page)] : null,
    [keyName('size', opts)]: state.pageSize !== null ? [String(state.pageSize)] : null,
    [keyName('class', opts)]: state.cls ? [state.cls] : null,
  };
  return writeHashKeys(currentHash, owned, opts?.knownTabs ?? []);
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function useListHashState(opts?: ListHashOptions): {
  state: ListHashState;
  update(patch: Partial<ListHashState>): void;
} {
  const [state, setState] = useHashState<ListHashState>(EMPTY_LIST_HASH_STATE, (hash) =>
    parseListHash(hash, opts),
  );
  const prefix = opts?.hashPrefix;
  const tabs = opts?.knownTabs;

  const update = useCallback(
    (patch: Partial<ListHashState>) => {
      if (typeof window === 'undefined') return;
      const o: ListHashOptions = { hashPrefix: prefix, knownTabs: tabs };
      // The URL is the source of truth, so rapid successive updates never go stale.
      const current = parseListHash(window.location.hash, o);
      const next: ListHashState = { ...current, ...patch };
      const resets =
        !same(current.filter, next.filter) ||
        current.search !== next.search ||
        current.cls !== next.cls ||
        !same(current.groupIds, next.groupIds);
      if (resets) next.page = 1;

      const newHash = writeListHash(window.location.hash, next, o);
      if (newHash !== window.location.hash) {
        replaceUrl(window.location.pathname + window.location.search + newHash);
      }
      setState(next);
    },
    [prefix, tabs, setState],
  );

  return { state, update };
}
