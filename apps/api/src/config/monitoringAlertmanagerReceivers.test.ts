import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

// apps/api/src/config -> repo root is 4 levels up (same as composeBindMounts.test.ts).
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

/**
 * Why this test exists (#13320)
 * -----------------------------
 * Every receiver in the stock `monitoring/alertmanager.yml` used to post to
 * `http://api:3001/webhooks/alerts`, a path the API never served (it mounts its
 * webhook routers under `/api/v1/webhooks/...`, none of them `/alerts`). Alerts
 * fired and showed in the Alertmanager UI, but nothing was delivered and nothing
 * said so.
 *
 * The API does not receive Alertmanager webhooks at all, so any webhook target
 * whose host is the compose `api` service is a dead target. The allowlist is
 * empty on purpose: add an entry only together with the API route it targets.
 */
const API_HOSTS = new Set(['api', 'breeze-api', 'localhost', '127.0.0.1', '[::1]', 'host.docker.internal']);
const ALLOWED_API_WEBHOOK_URLS: string[] = [];

interface Receiver {
  name: string;
  webhook_configs?: Array<{ url?: string; url_file?: string }>;
}
interface Route {
  receiver?: string;
  routes?: Route[];
}
interface AlertmanagerConfig {
  route?: Route;
  receivers?: Receiver[];
}

const config = load(
  readFileSync(path.join(REPO_ROOT, 'monitoring/alertmanager.yml'), 'utf8'),
) as AlertmanagerConfig;

describe('monitoring/alertmanager.yml receivers (#13320)', () => {
  it('has no webhook receiver pointing at the API service', () => {
    const offenders: string[] = [];
    for (const receiver of config.receivers ?? []) {
      for (const hook of receiver.webhook_configs ?? []) {
        // url_file hides the target in a mounted file this test cannot read.
        if (hook.url_file) offenders.push(`${receiver.name}: url_file is not checkable`);
        if (!hook.url) continue;
        let host = '';
        try {
          host = new URL(hook.url).hostname;
        } catch {
          offenders.push(`${receiver.name}: unparseable url ${hook.url}`);
          continue;
        }
        const deadPath = hook.url.includes('/webhooks/alerts');
        if ((API_HOSTS.has(host) || deadPath) && !ALLOWED_API_WEBHOOK_URLS.includes(hook.url)) {
          offenders.push(`${receiver.name}: ${hook.url}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('routes only to receivers that are defined', () => {
    const defined = new Set((config.receivers ?? []).map((r) => r.name));
    const used: Array<string | undefined> = [];
    const walk = (r?: Route) => {
      if (!r) return;
      used.push(r.receiver);
      (r.routes ?? []).forEach(walk);
    };
    walk(config.route);
    for (const name of used) {
      expect(defined.has(name as string)).toBe(true);
    }
  });

  it('routes the Watchdog heartbeat to its own receiver', () => {
    const route = (config.route?.routes ?? []).find(
      (r) => JSON.stringify(r).includes('Watchdog'),
    ) as { receiver?: string } | undefined;
    expect(route?.receiver).toBe('watchdog');
    expect((config.receivers ?? []).some((r) => r.name === 'watchdog')).toBe(true);
  });
});
