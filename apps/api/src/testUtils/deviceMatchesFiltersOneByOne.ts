/**
 * A deviceMatchesFilters stand-in for unit tests that mock the filter engine
 * with a single-filter `deviceMatchesFilter` mock: it keeps the real
 * function's contract (every filter answered, an error kept against its own
 * key) and asks `single` for each answer, in input order.
 */
export function deviceMatchesFiltersOneByOne(
  single: (deviceId: string, filter: never, options: never) => unknown,
) {
  return async (deviceId: string, filters: ReadonlyArray<{ key: string; filter: unknown }>, options?: unknown) => {
    const matched = new Set<string>();
    const failed = new Map<string, unknown>();
    for (const { key, filter } of filters) {
      try {
        if (await single(deviceId, filter as never, options as never)) matched.add(key);
      } catch (error) {
        failed.set(key, error);
      }
    }
    return { matched, failed };
  };
}
