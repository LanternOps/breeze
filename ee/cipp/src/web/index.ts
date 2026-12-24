/** CIPP web entry: setup page, tenants page, controls page. */
import { CippSetupPage } from './cippSetupPage';
import { CippTenantsPage } from './cippTenantsPage';
import { CippControlsPage } from './cippControlsPage';

export function defineCippElements(): void {
  if (!customElements.get('cipp-setup-page')) {
    customElements.define('cipp-setup-page', CippSetupPage);
  }
  if (!customElements.get('cipp-tenants-page')) {
    customElements.define('cipp-tenants-page', CippTenantsPage);
  }
  if (!customElements.get('cipp-controls-page')) {
    customElements.define('cipp-controls-page', CippControlsPage);
  }
}

defineCippElements();

export { CippSetupPage } from './cippSetupPage';
export { CippTenantsPage } from './cippTenantsPage';
export { CippControlsPage } from './cippControlsPage';
