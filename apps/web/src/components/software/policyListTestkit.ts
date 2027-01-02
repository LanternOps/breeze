// For tests of the list of software policies: it draws each policy as a table
// row and as a phone card, so a test looks in the table.
import { fireEvent, screen, within } from "@testing-library/react";

const TABLE = "software-policies-table";
export const policyTable = () => within(screen.getByTestId(TABLE));
export const findPolicy = async (name: string) => within(await screen.findByTestId(TABLE)).findByText(name);
export const queryPolicy = (name: string) => {
  const table = screen.queryByTestId(TABLE);
  return table ? within(table).queryByText(name) : null;
};

/** The button of an action shown in the row itself. */
export const inlineAction = (action: string, id: string) => policyTable().getByTestId(`software-policies-inline-${action}-${id}`);
export const findInlineAction = async (action: string, id: string) =>
  within(await screen.findByTestId(TABLE)).findByTestId(`software-policies-inline-${action}-${id}`);

/** Opens the menu of a policy; its items are then on screen. */
export function openPolicyMenu(id: string): void {
  fireEvent.click(policyTable().getByTestId(`software-policies-menu-${id}`));
}
/** Presses an action in the menu of a policy. */
export function pressPolicyAction(action: string, id: string): void {
  openPolicyMenu(id);
  fireEvent.click(screen.getByTestId(`software-policies-action-${action}-${id}`));
}
