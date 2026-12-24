/** Hudu docs page: KB articles + procedures, synced as metadata. */
import { parseExtensionHostApiV1, type ExtensionHostApiV1 } from '@breeze/extension-web-sdk';

export class HuduDocsPage extends HTMLElement {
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
    const docsList = this.querySelector('[data-docs]') as HTMLElement | null;
    const procsList = this.querySelector('[data-procedures]') as HTMLElement | null;
    if (!docsList && !procsList) return;
    try {
      const [docsRes, procsRes] = await Promise.all([
        this.#fetch('/docs').catch(() => null),
        this.#fetch('/procedures').catch(() => null),
      ]);
      if (docsList && docsRes?.ok) {
        const docs = await docsRes.json();
        docsList.innerHTML = '';
        for (const d of Array.isArray(docs) ? docs : []) {
          const li = document.createElement('li');
          li.textContent = `${String(d.name ?? '')}${d.company_id ? ` (company ${String(d.company_id)})` : ''}`;
          docsList.append(li);
        }
        if (!docsList.children.length) {
          const li = document.createElement('li');
          li.textContent = 'No documents synced yet.';
          docsList.append(li);
        }
      }
      if (procsList && procsRes?.ok) {
        const procs = await procsRes.json();
        procsList.innerHTML = '';
        for (const p of Array.isArray(procs) ? procs : []) {
          const li = document.createElement('li');
          li.textContent = `${String(p.name ?? '')}${p.company_id ? ` (company ${String(p.company_id)})` : ''}`;
          procsList.append(li);
        }
        if (!procsList.children.length) {
          const li = document.createElement('li');
          li.textContent = 'No procedures synced yet.';
          procsList.append(li);
        }
      }
    } catch {
      /* leave lists as-is */
    }
  }

  connectedCallback() {
    this.innerHTML = `
      <section data-hudu-docs>
        <h2>Knowledge base</h2>
        <p>Articles and procedures from Hudu, synced as metadata. Passwords stay on demand — see the Passwords tab.</p>
        <p>
          <button type="button" data-action="sync">Run sync</button>
          <button type="button" data-action="deep-sync">Run deep sync</button>
        </p>
        <h3>Articles</h3>
        <ul data-docs></ul>
        <h3>Procedures</h3>
        <ul data-procedures></ul>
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
        if (status) status.textContent = `Synced: ${data.docs_imported ?? '?'} docs, ${data.passwords_imported ?? '?'} passwords.`;
        this.#load();
      }
      if (action === 'deep-sync') {
        const res = await this.#fetch('/sync/deep', { method: 'POST' });
        const data = await res.json();
        if (status) status.textContent = `Deep synced: ${data.articles ?? '?'} articles, ${data.passwords ?? '?'} passwords, ${data.assets ?? '?'} assets, ${data.procedures ?? '?'} procedures.`;
        this.#load();
      }
    });
  }
}
