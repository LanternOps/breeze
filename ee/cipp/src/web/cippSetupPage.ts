/** CIPP setup page: connect CIPP-API, test, sync, run tech controls. */
export class CippSetupPage extends HTMLElement {
  connectedCallback() {
    this.innerHTML = `
      <section data-cipp-setup>
        <h2>CIPP integration</h2>
        <p>Connect a CIPP-API instance. Users import as licensed or privileged only.</p>
        <form id="cipp-connection-form">
          <label>CIPP-API base URL <input name="baseUrl" type="url" required placeholder="https://m365manager.dove.services"></label>
          <label>CIPP-API key <input name="apiKey" type="password" required autocomplete="off"></label>
          <label>Sync interval (minutes) <input name="syncIntervalMinutes" type="number" min="10" max="1440" value="60"></label>
          <button type="submit">Save connection</button>
          <button type="button" data-action="test">Test connection</button>
          <button type="button" data-action="sync">Run sync now</button>
        </form>
        <p data-cipp-status></p>
      </section>`;

    this.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = new FormData(e.target as HTMLFormElement);
      const res = await fetch('/api/v1/ext/cipp/connection', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: String(form.get('baseUrl')),
          apiKey: String(form.get('apiKey')),
          syncIntervalMinutes: Number(form.get('syncIntervalMinutes') ?? 60),
        }),
      });
      this.querySelector('[data-cipp-status]').textContent = res.ok ? 'Connection saved.' : 'Save failed.';
    });

    this.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest('[data-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      if (action === 'test') {
        const form = new FormData(this.querySelector('form') as HTMLFormElement);
        const res = await fetch('/api/v1/ext/cipp/connection/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ baseUrl: String(form.get('baseUrl')) }),
        });
        const data = await res.json();
        this.querySelector('[data-cipp-status]').textContent = `Connected: ${data.tenants ?? '?'} tenants.`;
      }
      if (action === 'sync') {
        const res = await fetch('/api/v1/ext/cipp/sync', { method: 'POST' });
        const data = await res.json();
        this.querySelector('[data-cipp-status]').textContent = `Synced: ${data.users_imported ?? '?'} users.`;
      }
    });
  }
}
