/** CIPP controls page: fire tech commands at a tenant, review results. */
import { parseExtensionHostApiV1, type ExtensionHostApiV1 } from '@breeze/extension-web-sdk';

export class CippControlsPage extends HTMLElement {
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
    const list = this.querySelector('[data-controls]') as HTMLElement | null;
    if (!list) return;
    try {
      const res = await this.#fetch('/controls');
      if (!res.ok) return;
      const rows = await res.json();
      list.innerHTML = '';
      for (const row of Array.isArray(rows) ? rows : []) {
        const li = document.createElement('li');
        li.textContent = `${String(row.command ?? '')} → ${String(row.status ?? '')} (${String(row.created_at ?? '')})`;
        list.append(li);
      }
      if (!list.children.length) {
        const li = document.createElement('li');
        li.textContent = 'No commands run yet.';
        list.append(li);
      }
    } catch {
      /* leave the list as-is */
    }
  }

  connectedCallback() {
    this.innerHTML = `
      <section data-cipp-controls>
        <h2>Tech controls</h2>
        <p>Fire a CIPP-API command at a tenant. Commands are recorded for review.</p>
        <form id="cipp-control-form">
          <label>Command
            <select name="command">
              <option value="ListTenants">ListTenants</option>
              <option value="ListTenantLicenses">ListTenantLicenses</option>
              <option value="ListGroups">ListGroups</option>
              <option value="ListDevices">ListDevices</option>
              <option value="ListMFAUsers">ListMFAUsers</option>
            </select>
          </label>
          <label>Params (JSON) <input name="params" type="text" placeholder='{"tenantFilter": "dovetechnow.com"}'></label>
          <button type="submit">Run command</button>
        </form>
        <ul data-controls></ul>
        <p data-status></p>
      </section>`;

    this.#load();

    this.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = new FormData(e.target as HTMLFormElement);
      let params: Record<string, unknown> = {};
      try {
        params = JSON.parse(String(form.get('params') ?? '{}'));
      } catch {
        const status = this.querySelector('[data-status]') as HTMLElement | null;
        if (status) status.textContent = 'Params must be valid JSON.';
        return;
      }
      const res = await this.#fetch('/controls/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: String(form.get('command')), params }),
      });
      const data = await res.json();
      const status = this.querySelector('[data-status]') as HTMLElement | null;
      if (status) status.textContent = data.ok ? 'Command recorded.' : `Failed: ${data.error ?? 'unknown error'}`;
      this.#load();
    });
  }
}
