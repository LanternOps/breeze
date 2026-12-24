/** Hudu setup page: connect Hudu, browse docs and passwords natively. */
export class HuduSetupPage extends HTMLElement {
  connectedCallback() {
    this.innerHTML = `
      <section data-hudu-setup>
        <h2>Hudu integration</h2>
        <p>Docs and passwords show natively in Breeze. Values are fetched on demand, never cached.</p>
        <form id="hudu-connection-form">
          <label>Hudu base URL <input name="baseUrl" type="url" required placeholder="https://your-hudu.example"></label>
          <label>Hudu API key <input name="apiKey" type="password" required autocomplete="off"></label>
          <label>Sync interval (minutes) <input name="syncIntervalMinutes" type="number" min="10" max="1440" value="60"></label>
          <button type="submit">Save connection</button>
          <button type="button" data-action="sync">Run sync now</button>
        </form>
        <p data-hudu-status></p>
        <h3>Docs</h3>
        <ul data-hudu-docs></ul>
        <h3>Passwords</h3>
        <ul data-hudu-passwords></ul>
      </section>`;

    this.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = new FormData(e.target as HTMLFormElement);
      const res = await fetch('/api/v1/ext/hudu/connection', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: String(form.get('baseUrl')),
          apiKey: String(form.get('apiKey')),
          syncIntervalMinutes: Number(form.get('syncIntervalMinutes') ?? 60),
        }),
      });
      this.querySelector('[data-hudu-status]').textContent = res.ok ? 'Connection saved.' : 'Save failed.';
    });

    this.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest('[data-action]');
      if (!btn) return;
      if (btn.getAttribute('data-action') === 'sync') {
        const res = await fetch('/api/v1/ext/hudu/sync', { method: 'POST' });
        const data = await res.json();
        this.querySelector('[data-hudu-status]').textContent = `Synced: ${data.companies_seen ?? '?'} companies.`;
      }
    });

    // Load native lists.
    void (async () => {
      const [docs, passwords] = await Promise.all([
        fetch('/api/v1/ext/hudu/docs').then((r) => r.json()).catch(() => []),
        fetch('/api/v1/ext/hudu/passwords').then((r) => r.json()).catch(() => []),
      ]);
      const docList = this.querySelector('[data-hudu-docs]');
      for (const d of docs ?? []) {
        const li = document.createElement('li');
        li.textContent = d.name;
        docList.appendChild(li);
      }
      const pwList = this.querySelector('[data-hudu-passwords]');
      for (const p of passwords ?? []) {
        const li = document.createElement('li');
        li.textContent = `${p.name}${p.username ? ` (${p.username})` : ''}`;
        pwList.appendChild(li);
      }
    })();
  }
}
