import { DevicesPage } from './DevicesPage';

const LIST = 'devices-list-v2';

/** A hand-entered asset in the Devices list. A row of this kind has the id `manual:<asset id>`. */
export class ManualAssetsPage extends DevicesPage {
  row = (id: string) => this.page.getByTestId(`${LIST}-table-row-manual:${id}`);
  // The phone cards have the same buttons under the same ids, so they are looked up in the row of the table.
  /** The name of the asset opens its edit dialog. */
  open = (id: string) => this.row(id).getByTestId(`device-${id}-open-manual`);
  menu = (id: string) => this.row(id).getByTestId(`${LIST}-menu-manual:${id}`);
  deleteAction = (id: string) => this.page.getByTestId(`${LIST}-action-delete-manual-manual:${id}`);

  /** Delete is in the menu of the row and asks first. Returns the status of the answer. */
  async deleteRow(id: string): Promise<number> {
    await this.menu(id).click();
    await this.deleteAction(id).click();
    const [response] = await Promise.all([
      this.page.waitForResponse((r) => r.url().includes(`/devices/manual/${id}`) && r.request().method() === 'DELETE'),
      this.page.getByTestId('confirm-bulk-delete-manual').click(),
    ]);
    return response.status();
  }
}
