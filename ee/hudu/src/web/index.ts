/** Hudu web entry: setup page, docs page, passwords page. */
import { HuduSetupPage } from './huduSetupPage';
import { HuduDocsPage } from './huduDocsPage';
import { HuduPasswordsPage } from './huduPasswordsPage';

export function defineHuduElements(): void {
  if (!customElements.get('hudu-setup-page')) {
    customElements.define('hudu-setup-page', HuduSetupPage);
  }
  if (!customElements.get('hudu-docs-page')) {
    customElements.define('hudu-docs-page', HuduDocsPage);
  }
  if (!customElements.get('hudu-passwords-page')) {
    customElements.define('hudu-passwords-page', HuduPasswordsPage);
  }
}

defineHuduElements();

export { HuduSetupPage } from './huduSetupPage';
export { HuduDocsPage } from './huduDocsPage';
export { HuduPasswordsPage } from './huduPasswordsPage';
