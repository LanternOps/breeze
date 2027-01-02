import { beforeEach, describe, expect, it, vi } from 'vitest';

const { selectResults, insertValues, insertRow, captureException, resolveOverride } = vi.hoisted(() => ({
  selectResults: [] as unknown[][],
  insertValues: vi.fn(),
  insertRow: vi.fn(),
  captureException: vi.fn(),
  resolveOverride: vi.fn(),
}));

vi.mock('../db', () => ({
  withSystemDbAccessContext: (fn: () => Promise<unknown>) => fn(),
  db: {
    select: () => ({
      from: () => {
        const rows = selectResults.shift() ?? [];
        const grouped = { groupBy: () => Promise.resolve(rows) };
        return Object.assign(Promise.resolve(rows), grouped, { where: () => grouped });
      },
    }),
    insert: () => ({
      values: (row: { lookupName: string }) => {
        insertValues(row);
        return { onConflictDoUpdate: () => insertRow(row) };
      },
    }),
  },
}));
vi.mock('./sentry', () => ({ captureException }));
vi.mock('./cpeResolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./cpeResolver')>();
  return {
    ...actual,
    resolve: (...args: Parameters<typeof actual.resolve>) => {
      resolveOverride(args[0]);
      return actual.resolve(...args);
    },
  };
});

import { refreshResolutionCache } from './cpeResolution';

const CHROME = { id: 'p-chrome', normalizedName: 'chrome', normalizedVendor: 'google', cpe: 'cpe:2.3:a:google:chrome:*:*:*:*:*:*:*:*' };
const key = (name: string, vendor: string | null = 'google llc') => ({ lookupName: name.toLowerCase(), lookupVendor: vendor, sampleName: name });

describe('refreshResolutionCache - one name that cannot be resolved', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});

  beforeEach(() => {
    vi.clearAllMocks();
    insertRow.mockResolvedValue(undefined);
    resolveOverride.mockImplementation((name: string) => {
      if (name.startsWith('Broken')) throw new TypeError(`cannot read ${name}`);
    });
    selectResults.length = 0;
  });

  it('goes on with the other names and reports the failures once', async () => {
    const long = `Broken ${'x'.repeat(400)}`;
    selectResults.push([CHROME], [key(long, 'v'.repeat(200)), key('Broken Two'), key('Google Chrome')], []);

    const counts = await refreshResolutionCache();

    expect(counts).toEqual({ curated: 1, exact: 0, fuzzy: 0, none: 0 });
    // A name that failed keeps the row it had: nothing is written for it.
    expect(insertValues.mock.calls.map(([row]) => row.lookupName)).toEqual(['google chrome']);
    expect(insertValues.mock.calls[0]![0]).toMatchObject({ softwareProductId: 'p-chrome' });

    expect(log).toHaveBeenCalledTimes(1);
    const [message, details] = log.mock.calls[0]!;
    expect(message).toContain('2 of 3');
    for (const value of Object.values(details as Record<string, string>)) expect(value.length).toBeLessThanOrEqual(100);
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it('logs no failure when every name resolves', async () => {
    selectResults.push([CHROME], [key('Google Chrome')], []);
    await refreshResolutionCache();
    expect(log).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it('still fails the run on a database error', async () => {
    selectResults.push([CHROME], [key('Google Chrome'), key('Another App')], []);
    insertRow.mockRejectedValueOnce(new Error('connection lost'));
    await expect(refreshResolutionCache()).rejects.toThrow('connection lost');
    expect(insertValues).toHaveBeenCalledTimes(1);
  });
});
