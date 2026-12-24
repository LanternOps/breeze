/** Hudu web entry: setup page, docs, passwords. */
import { HuduSetupPage } from './huduSetupPage';

export function defineHuduElements(): void {
  if (!customElements.get('hudu-setup-page')) {
    customElements.define('hudu-setup-page', HuduSetupPage);
  }
}

defineHuduElements();

export { HuduSetupPage } from './huduSetupPage';
