/** CIPP web entry: setup page (connection, sync, tech controls). */
import { CippSetupPage } from './cippSetupPage';

export function defineCippElements(): void {
  if (!customElements.get('cipp-setup-page')) {
    customElements.define('cipp-setup-page', CippSetupPage);
  }
}

defineCippElements();

export { CippSetupPage } from './cippSetupPage';
