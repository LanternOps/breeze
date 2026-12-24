/** Hudu passwords page: password metadata + on-demand reveal (never cached). */
import { parseExtensionHostApiV1, type ExtensionHostApiV1 } from '@breeze/extension-web-sdk';

export class HuduPasswordsPage extends HTMLElement {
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
    const list = this.querySelector('[data-passwords]') as HTMLElement | null;
    if (!list) return;
    try {
      const res = await this.#fetch('/passwords');
      if (!res.ok) return;
      const rows = await res.json();
      list.innerHTML = '';
      for (const p of Array.isArray(rows) ? rows : []) {
        const li = document.createElement('li');
        const label = `${String(p.name ?? '')}${p.username ? ` (${String(p.username)})` : ''}`;
        li.textContent = label;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = 'Reveal';
        btn.setAttribute('data-reveal', String(p.hudu_password_id ?? ''));
        li.append(btn);
        list.append(li);
      }
      if (!list.children.length) {
        const li = document.createElement('li');
        li.textContent = 'No passwords synced yet.';
        list.append(li);
      }
    } catch {
      /* leave list as-is */
    }
  }

  connectedCallback() {
    this.innerHTML = `
      <section data-hudu-passwords>
        <h2>Passwords</h2>
        <p>Password metadata only — values are fetched from Hudu on demand and never cached.</p>
        <p><button type="button" data-action="deep-sync">Run deep sync</button></p>
        <ul data-passwords></ul>
        <p data-reveal-output></p>
      </section>`;

    this.#load();

    this.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest('[data-action], [data-reveal]');
      if (!btn) return;
      const output = this.querySelector('[data-reveal-output]') as HTMLElement | null;
      if (btn.hasAttribute('data-reveal')) {
        const id = btn.getAttribute('data-reveal') ?? '';
        const res = await this.#fetch(`/passwords/${id}/reveal`);
        const data = await res.json();
        if (output) {
          output.textContent = res.ok
            ? `Revealed: ${String(data.name ?? '')} / ${String(data.username ?? '')} (password fetched live, not cached)`
            : `Failed to reveal: ${data.error ?? 'unknown error'}`;
        }
        return;
      }
      if (btn.getAttribute('data-action') === 'deep-sync') {
        const res = await this.#fetch('/sync/deep', { method: 'POST' });
        const data = await res.json();
        if (output) output.textContent = `Deep synced: ${data.passwords ?? '?'} passwords.`;
        this.#load();
      }
    });
  }
}
