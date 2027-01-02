// The list of update rings as a test uses it. A ring is drawn twice, in the table and in a phone's card: these take the table's.
import { fireEvent, screen, within } from '@testing-library/react';

export const ringRow = (id: string): Promise<HTMLElement> => screen.findByTestId(`update-rings-table-row-${id}`);

export const editButton = async (id: string): Promise<HTMLElement> =>
  within(await ringRow(id)).getByTestId(`update-rings-inline-edit-${id}`);

/** Opens the menu of the ring and gives its Delete. */
export async function deleteItem(id: string): Promise<HTMLElement> {
  fireEvent.click(within(await ringRow(id)).getByTestId(`update-rings-menu-${id}`));
  return screen.findByTestId(`update-rings-action-delete-${id}`);
}
