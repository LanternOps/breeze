import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** What it does to real queues: `__tests__/integration/retiredQueues.integration.test.ts`. */
const h = vi.hoisted(() => ({
  opened: [] as string[],
  closed: [] as string[],
  failQueue: null as string | null,
  /** Answers of `exists`, first the look before the cleanup. */
  leftovers: [] as number[],
}));

vi.mock('bullmq', () => ({
  Queue: class {
    constructor(public name: string) { h.opened.push(name); }
    get client() {
      return h.failQueue === this.name
        ? Promise.reject(new Error('redis down'))
        : Promise.resolve({ exists: async () => h.leftovers.shift() ?? 0 });
    }
    toKey(type: string) { return `bull:${this.name}:${type}`; }
    async getRepeatableJobs() { return []; }
    async getJobCountByTypes() { return 7; }
    async obliterate() { throw new Error('Cannot obliterate non-paused queue'); }
    async close() { h.closed.push(this.name); }
  },
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: () => ({}) }));

import { RETIRED_QUEUES, cleanupRetiredQueues, initializeRetiredQueueCleanup, shutdownRetiredQueueCleanup } from './retiredQueues';

const NAMES = RETIRED_QUEUES.map(({ name }) => name);

beforeEach(() => {
  h.opened = [];
  h.closed = [];
  h.failQueue = null;
  h.leftovers = [];
});

describe('retired BullMQ queues', () => {
  it('lists the deleted drift report and the five queues nobody reads, each with a reason', () => {
    expect(NAMES).toEqual([
      'portal-identity-reconcile',
      'invoice-events', 'quote-events', 'catalog-events', 'time-entry-events', 'agreement-events',
    ]);
    for (const q of RETIRED_QUEUES) expect(q.reason.length, q.name).toBeGreaterThan(10);
  });

  it('no other code names one of them', () => {
    const root = resolve(__dirname, '../../../..');
    const naming: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!['node_modules', 'dist', '__tests__'].includes(entry.name)) walk(path);
        } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.test.ts') && !path.endsWith('jobs/retiredQueues.ts')) {
          const text = readFileSync(path, 'utf8');
          if (NAMES.some((name) => text.includes(`'${name}'`) || text.includes(`"${name}"`))) naming.push(path.slice(root.length + 1));
        }
      }
    };
    for (const dir of ['apps/api/src', 'ee', 'packages']) walk(join(root, dir));
    expect(naming).toEqual([]);
  });

  it('a Redis failure on one queue is reported, never thrown, and every queue is closed', async () => {
    h.failQueue = 'invoice-events';
    const result = await cleanupRetiredQueues();
    expect(result).toHaveLength(NAMES.length);
    expect(result).toContainEqual({ queue: 'invoice-events', repeatablesRemoved: 0, jobsRemoved: 0, error: 'redis down' });
    expect(result.filter(({ error }) => error)).toHaveLength(1);
    expect(h.closed).toEqual(NAMES);
  });
});

describe('a cleanup step that fails', () => {
  it('is fine when another process has emptied the queue meanwhile', async () => {
    h.leftovers = [1, 0];
    expect((await cleanupRetiredQueues())[0]).toEqual({ queue: NAMES[0], repeatablesRemoved: 0, jobsRemoved: 7 });
  });

  it('is reported when something is left', async () => {
    h.leftovers = [1, 1];
    expect((await cleanupRetiredQueues())[0]).toEqual({
      queue: NAMES[0], repeatablesRemoved: 0, jobsRemoved: 0, error: 'Cannot obliterate non-paused queue',
    });
  });
});

describe('the cleanup loop', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(async () => {
    await shutdownRetiredQueueCleanup();
    vi.useRealTimers();
  });

  it('does not hold up the start, runs again every hour, and stops at shutdown', async () => {
    expect(initializeRetiredQueueCleanup()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.opened).toEqual(NAMES);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(h.opened).toHaveLength(2 * NAMES.length);
    await shutdownRetiredQueueCleanup();
    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
    expect(h.opened).toHaveLength(2 * NAMES.length);
  });
});
