import { BasePage } from './BasePage';

/** Remote desktop in a browser tab (/remote/desktop/:deviceId). */
export class BrowserDesktopPage extends BasePage {
  async goto(deviceId: string) {
    await this.page.goto(`/remote/desktop/${deviceId}`);
  }

  /** One state of the page: disabled, checking, unsupported, ready, connecting, connected or ended. */
  state = (name: string) => this.page.getByTestId(`browser-desktop-${name}`);

  connect = () => this.page.getByTestId('browser-desktop-connect');
  connectAgain = () => this.page.getByTestId('browser-desktop-connect-again');
  back = () => this.page.getByTestId('browser-desktop-back');
}
