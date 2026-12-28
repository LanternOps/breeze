/** CIPP client mapping page: organization -> CIPP tenant -> Hudu company.
 *
 * Shows pairs auto-matched by domain equality (cipp_tenant_links.tenant_domain
 * = hudu_company_links.domain) plus explicit manual pins stored in
 * cipp_client_mappings. A tech can pin a pair by hand; syncs refresh the
 * underlying links hourly. */
import { parseExtensionHostApiV1, type ExtensionHostApiV1 } from '@breeze/extension-web-sdk';

export class CippMappingsPage extends HTMLElement {
  #hostApi: ExtensionHostApiV1 | null = null;

  set hostApi(value: unknown) {
    try {
      this.#hostApi = parseExtensionHostApiV1(value);
    } catch {
      this.#hostApi = null;
    }
  }

  get hostApi(): ExtensionHostApiV1 | null {
    return this.#hostApi;
  }

  async #fetch(path: string, init?: RequestInit): Promise<Response> {
    if (this.#hostApi) return this.#hostApi.fetch(path, init);
    return fetch(path, init);
  }

  async #load() {
    const status = this.querySelector('[data-status]') as HTMLElement | null;
    const list = this.querySelector('[data-mappings]') as HTMLElement | null;
    if (!list) return;
    try {
      const res = await this.#fetch('/client-mappings');
      if (!res.ok) {
        if (status) status.textContent = 'Failed to load client mappings.';
        return;
      }
      const data = await res.json() as { auto?: unknown[]; pins?: unknown[] };
      const auto = Array.isArray(data.auto) ? data.auto : [];
      const pins = Array.isArray(data.pins) ? data.pins : [];
      list.innerHTML = '';
      const addRow = (m: Record<string, unknown>, source: string) => {
        const li = document.createElement('li');
        const cipp = String(m.cipp_tenant_id ?? '');
        const hudu = String(m.hudu_company_id ?? '');
        const domain = String(m.cipp_tenant_domain ?? m.hudu_company_domain ?? '');
        const huduName = String(m.hudu_company_name ?? '');
        li.textContent = `CIPP ${cipp}${domain ? ` (${domain})` : ''} -> Hudu ${hudu}${huduName ? ` (${huduName})` : ''} [${source}]`;
        list.append(li);
      };
      for (const m of pins) addRow(m as Record<string, unknown>, 'manual');
      for (const m of auto) addRow(m as Record<string, unknown>, 'domain');
      if (!list.children.length) {
        const li = document.createElement('li');
        li.textContent = 'No client mappings yet. Run a sync to match tenants to Hudu companies by domain, or pin a pair below.';
        list.append(li);
      }
      if (status) status.textContent = `Loaded ${pins.length} manual pin(s) and ${auto.length} domain match(es).`;
    } catch {
      if (status) status.textContent = 'Failed to load client mappings.';
    }
  }

  connectedCallback() {
    this.innerHTML = `
      <section data-cipp-mappings>
        <h2>Client mapping</h2>
        <p>Map each Breeze organization to its CIPP tenant and its Hudu company.
           Pairs auto-match by domain; pin a pair manually when domains differ.</p>
        <ul data-mappings></ul>
        <p>
          <label>CIPP tenant id <input type="text" data-field="cippTenantId"></label>
          <label>CIPP tenant domain <input type="text" data-field="cippTenantDomain"></label>
          <label>Hudu company id <input type="text" data-field="huduCompanyId"></label>
          <label>Hudu company name <input type="text" data-field="huduCompanyName"></label>
          <button type="button" data-action="pin">Pin mapping</button>
        </p>
        <p data-status></p>
      </section>`;

    this.#load();

    this.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest('[data-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      const status = this.querySelector('[data-status]') as HTMLElement | null;
      const field = (name: string) => {
        const el = this.querySelector(`[data-field="${name}"]`) as HTMLInputElement | null;
        return el?.value.trim() ?? '';
      };
      if (action === 'pin') {
        const body: Record<string, string> = {
          cippTenantId: field('cippTenantId'),
          huduCompanyId: field('huduCompanyId'),
        };
        if (field('cippTenantDomain')) body.cippTenantDomain = field('cippTenantDomain');
        if (field('huduCompanyName')) body.huduCompanyName = field('huduCompanyName');
        if (!body.cippTenantId || !body.huduCompanyId) {
          if (status) status.textContent = 'Enter a CIPP tenant id and a Hudu company id to pin.';
          return;
        }
        const res = await this.#fetch('/client-mappings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (status) status.textContent = res.ok ? 'Pinned.' : `Pin failed (${res.status}).`;
        this.#load();
      }
    });
  }
}
