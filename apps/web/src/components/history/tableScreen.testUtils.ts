import { screen, waitFor, within } from '@testing-library/react';

type Queries = ReturnType<typeof within>;

/**
 * `screen`, but inside the one table of the page. Each row of a `HistoryTable`
 * also stands in the DOM as a card, so `screen` finds every cell twice.
 */
export const tableScreen = new Proxy({} as Queries, {
  get: (_, query: keyof Queries & string) => (...args: unknown[]) => {
    const ask = (name: string) => {
      const queries = within(screen.getByRole('table')) as unknown as Record<string, (...args: unknown[]) => unknown>;
      return queries[name]!(...args);
    };
    return query.startsWith('find') ? waitFor(() => ask(query.replace(/^find/, 'get'))) : ask(query);
  },
});
