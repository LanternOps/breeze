import { screen, within, type BoundFunctions, type queries } from '@testing-library/react';

type Queries = BoundFunctions<typeof queries>;

/**
 * The queries of `screen`, inside the table of the policy list only: the page
 * holds each cell twice (table and phone cards), and one is always hidden.
 * Asked anew each time, so a `findBy` waits for the table too.
 */
const table = () => within(screen.getByTestId('responsive-table-desktop'));
const later = async () => within(await screen.findByTestId('responsive-table-desktop'));

export const inTable: Pick<Queries, 'getByTestId' | 'getAllByTestId' | 'getByRole' | 'getByText' | 'findByTestId' | 'findAllByTestId' | 'findByText'> = {
  getByTestId: (id) => table().getByTestId(id),
  getAllByTestId: (id) => table().getAllByTestId(id),
  getByRole: (role, options) => table().getByRole(role, options),
  getByText: (text) => table().getByText(text),
  findByTestId: async (id) => (await later()).findByTestId(id),
  findAllByTestId: async (id) => (await later()).findAllByTestId(id),
  findByText: async (text) => (await later()).findByText(text),
} as never;

/** The rows of the table, by their test ids. */
export const ROW = /^config-policies-table-row-/;
