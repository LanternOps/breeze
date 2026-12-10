/**
 * An in-memory map with a fixed entry cap and a per-entry time to live.
 *
 * For process-local bookkeeping keyed on values the caller does not control
 * (warn-once debounce state, small caches): the map can never hold more than
 * `maxEntries` keys, however many distinct keys arrive, and an entry stops
 * being visible `ttlMs` after it was last written.
 *
 * Eviction order is the order of the last write. A JavaScript Map iterates in
 * insertion order and `set` re-inserts, so the first entry is always the
 * oldest write: pruning stops at the first live entry, and when the map is
 * full of live entries the oldest one makes room.
 */
export interface BoundedTtlMapOptions {
  maxEntries: number;
  ttlMs: number;
  /** Clock override for tests. */
  now?: () => number;
}

interface Entry<V> {
  value: V;
  writtenAt: number;
}

export class BoundedTtlMap<K, V> {
  private readonly entries = new Map<K, Entry<V>>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: BoundedTtlMapOptions) {
    if (!Number.isInteger(options.maxEntries) || options.maxEntries < 1) {
      throw new Error('BoundedTtlMap: maxEntries must be a positive integer');
    }
    if (!Number.isFinite(options.ttlMs) || options.ttlMs <= 0) {
      throw new Error('BoundedTtlMap: ttlMs must be a positive number');
    }
    this.maxEntries = options.maxEntries;
    this.ttlMs = options.ttlMs;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: K): V | undefined {
    return this.liveEntry(key)?.value;
  }

  has(key: K): boolean {
    return this.liveEntry(key) !== undefined;
  }

  private liveEntry(key: K): Entry<V> | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.writtenAt >= this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  set(key: K, value: V): this {
    const now = this.now();
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      this.pruneAt(now);
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next();
        if (oldest.done) break;
        this.entries.delete(oldest.value);
      }
    }
    this.entries.set(key, { value, writtenAt: now });
    return this;
  }

  delete(key: K): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  /** Remove every expired entry. */
  prune(): void {
    this.pruneAt(this.now());
  }

  private pruneAt(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now - entry.writtenAt < this.ttlMs) break;
      this.entries.delete(key);
    }
  }
}
