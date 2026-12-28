import type { Page } from '@playwright/test';

/** The Device groups card on a device's Details tab. */
export class DeviceGroupsCardPage {
  constructor(private page: Page) {}
  goto = (deviceId: string) => this.page.goto(`/devices/${deviceId}#details`);
  row = (groupId: string) => this.page.getByTestId(`device-group-row-${groupId}`);
  state = (groupId: string) => this.page.getByTestId(`device-group-state-${groupId}`);
  link = (groupId: string) => this.page.getByTestId(`device-group-link-${groupId}`);
}
