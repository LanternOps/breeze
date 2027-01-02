import type { Page } from '@playwright/test';
import { expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Shared by the Devices list specs (devices-list-v2.spec.ts, devices-list.spec.ts): running SQL against
// the stack's Postgres container, pinning the org switcher, and opening the new list. The new list is the
// default on /devices since #13852 W3a4 (the per-partner preview `device_list_v2` is retired), so there is
// nothing to switch on. The file keeps its name from when it did.

const dirname = path.dirname(fileURLToPath(import.meta.url));

/** seed-fixtures.sql device whose org/site the seeded rows copy. */
export const TEMPLATE_AGENT_ID = 'e2e-macos-agent';
export const DEVICES_LIST_TESTID = 'devices-list-v2';

export function pgContainer(): string {
  if (process.env.E2E_PG_CONTAINER) return process.env.E2E_PG_CONTAINER;
  const file = process.env.E2E_STACK_FILE ?? path.resolve(dirname, '../..', '.breeze-stack.json');
  if (existsSync(file)) {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data.pgContainer) return data.pgContainer;
  }
  return 'breeze-postgres';
}

/**
 * Runs a transaction again that Postgres ends for a deadlock: it has written nothing. The jobs of the stack work
 * on the same rows, a device and the topology of its site for instance. `run` is an `execFileSync` with
 * `stdio: 'pipe'`, so that the error carries what psql said.
 */
export function againAfterDeadlock<T>(run: () => T): T {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return run();
    } catch (err) {
      if (attempt === 3 || !String((err as { stderr?: unknown }).stderr).includes('deadlock detected')) throw err;
    }
  }
}

/** Runs `statement` in one transaction at system scope (RLS is forced on these tables). */
export function sql(statement: string): void {
  againAfterDeadlock(() => execFileSync('docker', ['exec', '-i', pgContainer(), 'psql', '-U', 'breeze', '-d', 'breeze',
    '-v', 'ON_ERROR_STOP=1', '-f', '-'], {
    encoding: 'utf8',
    stdio: 'pipe',
    input: `BEGIN; SELECT set_config('breeze.scope','system',true);\n${statement}\nCOMMIT;`,
  }));
}

/**
 * The SQL that deletes a spec's own devices (`where` picks them from `devices`), with what the background jobs can
 * write for any device at any time: posture snapshots (every hour) and dynamic group memberships. The rows are
 * locked first, so that a job cannot write another one in between. Other rows of the spec go before this.
 */
export function deleteDevices(where: string): string {
  const own = `(SELECT id FROM devices WHERE ${where})`;
  return `
    DO $lock$ BEGIN PERFORM 1 FROM devices WHERE ${where} FOR UPDATE; END $lock$;
    DELETE FROM security_posture_snapshots WHERE device_id IN ${own};
    DELETE FROM group_membership_log WHERE device_id IN ${own};
    DELETE FROM device_group_memberships WHERE device_id IN ${own};
    DELETE FROM devices WHERE ${where};`;
}

/** Runs `query` at system scope and returns its single value (the last line psql prints). */
export function sqlValue(query: string): string {
  const out = execFileSync('docker', ['exec', '-i', pgContainer(), 'psql', '-U', 'breeze', '-d', 'breeze',
    '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-f', '-'], {
    encoding: 'utf8',
    input: `BEGIN; SELECT set_config('breeze.scope','system',true);\n${query}\nCOMMIT;`,
  });
  const lines = out.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines[lines.length - 1] ?? '';
}

/**
 * Pins the org switcher to the template device's organization (where the specs seed their rows)
 * before the app boots. A fresh session otherwise lands on the user's first organization by name,
 * which on a stack with more than one organization need not be that one (#14049).
 */
export async function pinTemplateOrg(page: Page): Promise<string> {
  const orgId = sqlValue(`SELECT org_id FROM devices WHERE agent_id = '${TEMPLATE_AGENT_ID}' LIMIT 1;`);
  if (!/^[0-9a-f-]{36}$/i.test(orgId)) throw new Error(`No organization found for template device ${TEMPLATE_AGENT_ID}`);
  await page.addInitScript((id: string) => {
    let stored: { state?: Record<string, unknown>; version?: number } = {};
    try { stored = JSON.parse(localStorage.getItem('breeze-org') ?? '{}'); } catch { /* fresh */ }
    localStorage.setItem('breeze-org', JSON.stringify({
      state: { ...stored.state, currentOrgId: id, lastOrgId: id, allOrgs: false },
      version: stored.version ?? 0,
    }));
  }, orgId);
  return orgId;
}

export function hashParams(page: Page): URLSearchParams {
  const hash = new URL(page.url()).hash.replace(/^#/, '');
  return new URLSearchParams(hash);
}

/** Opens /devices (the new list is the default) and waits for its table. */
export async function waitForDevicesList(page: Page, listTestId: string = DEVICES_LIST_TESTID): Promise<void> {
  await page.goto('/devices');
  await page.getByTestId('devices-heading').waitFor();
  await expect(page.getByTestId(`${listTestId}-table`)).toBeVisible({ timeout: 15_000 });
}
