/** CIPP tenants page: connected tenants + deep data overview per tenant. */
import { parseExtensionHostApiV1, type ExtensionHostApiV1 } from '@breeze/extension-web-sdk';

export class CippTenantsPage extends HTMLElement {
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
    if (!status) return;
    try {
      const [tenantsRes, groupsRes, licensesRes, devicesRes, mfaRes] = await Promise.all([
        this.#fetch('/tenants').catch(() => null),
        this.#fetch('/groups').catch(() => null),
        this.#fetch('/licenses').catch(() => null),
        this.#fetch('/devices').catch(() => null),
        this.#fetch('/mfa').catch(() => null),
      ]);
      const tenants = tenantsRes?.ok ? await tenantsRes.json() : [];
      const groups = groupsRes?.ok ? await groupsRes.json() : [];
      const licenses = licensesRes?.ok ? await licensesRes.json() : [];
      const devices = devicesRes?.ok ? await devicesRes.json() : [];
      const mfa = mfaRes?.ok ? await mfaRes.json() : [];

      const byTenant = new Map<string, { groups: number; licenses: number; devices: number; mfa: number }>();
      const bump = (key: string, field: 'groups' | 'licenses' | 'devices' | 'mfa') => {
        const row = byTenant.get(key) ?? { groups: 0, licenses: 0, devices: 0, mfa: 0 };
        row[field] += 1;
        byTenant.set(key, row);
      };
      for (const g of groups) bump(String(g.tenant_id ?? ''), 'groups');
      for (const l of licenses) bump(String(l.tenant_id ?? ''), 'licenses');
      for (const d of devices) bump(String(d.tenant_id ?? ''), 'devices');
      for (const m of mfa) bump(String(m.tenant_id ?? ''), 'mfa');

      const list = this.querySelector('[data-tenants]') as HTMLElement | null;
      if (list) {
        list.innerHTML = '';
        for (const t of Array.isArray(tenants) ? tenants : []) {
          const name = String(t.displayName ?? t.initialDomainName ?? t.customerId ?? 'unknown');
          const stats = byTenant.get(String(t.customerId ?? '')) ?? { groups: 0, licenses: 0, devices: 0, mfa: 0 };
          const li = document.createElement('li');
          li.textContent = `${name} — groups: ${stats.groups}, licenses: ${stats.licenses}, devices: ${stats.devices}, mfa: ${stats.mfa}`;
          list.append(li);
        }
        if (!list.children.length) {
          const li = document.createElement('li');
          li.textContent = 'No tenants imported yet. Run a sync.';
          list.append(li);
        }
      }
      status.textContent = `Loaded ${Array.isArray(tenants) ? tenants.length : 0} tenants.`;
    } catch {
      status.textContent = 'Failed to load tenants.';
    }
  }

  connectedCallback() {
    this.innerHTML = `
      <section data-cipp-tenants>
        <h2>Tenants &amp; data</h2>
        <p>Tenants imported from CIPP, with deep data (groups, licenses, devices, MFA) synced per tenant.</p>
        <p>
          <button type="button" data-action="sync">Run sync</button>
          <button type="button" data-action="deep-sync">Run deep sync</button>
        </p>
        <ul data-tenants></ul>
        <p data-status></p>
      </section>`;

    this.#load();

    this.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest('[data-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      const status = this.querySelector('[data-status]') as HTMLElement | null;
      if (action === 'sync') {
        const res = await this.#fetch('/sync', { method: 'POST' });
        const data = await res.json();
        if (status) status.textContent = `Synced: ${data.users_imported ?? '?'} users.`;
        this.#load();
      }
      if (action === 'deep-sync') {
        const res = await this.#fetch('/sync/deep', { method: 'POST' });
        const data = await res.json();
        if (status) status.textContent = `Deep synced: ${data.groups ?? '?'} groups, ${data.licenses ?? '?'} licenses, ${data.devices ?? '?'} devices, ${data.mfa ?? '?'} mfa.`;
        this.#load();
      }
    });
  }
}
