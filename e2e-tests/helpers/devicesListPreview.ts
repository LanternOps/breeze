import type { Page } from '@playwright/test';
import { expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Shared by the Devices list specs (devices-list-v2.spec.ts, devices-list.spec.ts): switching the
// per-partner preview `device_list_v2` on with a direct row in partner_feature_previews (the admin API
// needs a platform-admin session with MFA, which the seeded user does not have), running SQL against
// the stack's Postgres container, and waiting out the API's 60 s cache of a partner's grants.

const dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEVICE_LIST_PREVIEW_KEY = 'device_list_v2';
/** seed-fixtures.sql device whose org/site the seeded rows copy. */
export const TEMPLATE_AGENT_ID = 'e2e-macos-agent';
export const DEVICES_LIST_TESTID = 'devices-list-v2';
/** `agent_id` prefixes of every devices-list spec's seed; the preview row outlives them all. */
const SEED_PREFIX_PATTERNS = ['e2e-listv2-%', 'e2e-list-%'];

function pgContainer(): string {
  if (process.env.E2E_PG_CONTAINER) return process.env.E2E_PG_CONTAINER;
  const file = process.env.E2E_STACK_FILE ?? path.resolve(dirname, '../..', '.breeze-stack.json');
  if (existsSync(file)) {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data.pgContainer) return data.pgContainer;
  }
  return 'breeze-postgres';
}

/** Runs `statement` in one transaction at system scope (RLS is forced on these tables). */
export function sql(statement: string): void {
  execFileSync('docker', ['exec', '-i', pgContainer(), 'psql', '-U', 'breeze', '-d', 'breeze',
    '-v', 'ON_ERROR_STOP=1', '-f', '-'], {
    encoding: 'utf8',
    input: `BEGIN; SELECT set_config('breeze.scope','system',true);\n${statement}\nCOMMIT;`,
  });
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

export const PARTNER_OF_TEMPLATE = `
  SELECT o.partner_id FROM devices d JOIN organizations o ON o.id = d.org_id
  WHERE d.agent_id = '${TEMPLATE_AGENT_ID}' LIMIT 1`;

export function hashParams(page: Page): URLSearchParams {
  const hash = new URL(page.url()).hash.replace(/^#/, '');
  return new URLSearchParams(hash);
}

/** Reloads /devices until the preview list mounts (the API caches a partner's grants for 60 s). */
export async function waitForPreviewList(page: Page, listTestId: string = DEVICES_LIST_TESTID): Promise<void> {
  await expect
    .poll(
      async () => {
        await page.goto('/devices');
        await page.getByTestId('devices-heading').waitFor();
        return page.getByTestId(`${listTestId}-table`).isVisible({ timeout: 5_000 }).catch(() => false);
      },
      { timeout: 90_000, intervals: [2_000, 5_000, 10_000] },
    )
    .toBe(true);
}

/**
 * Removes the preview row once no devices-list spec's seed rows remain. Spec files run in parallel
 * workers and share the one row (its key is the partner and feature), so the first spec to finish must
 * not switch the preview off under the other.
 */
export function removePreviewIfUnused(): void {
  const patterns = SEED_PREFIX_PATTERNS.map((p) => `agent_id LIKE '${p}'`).join(' OR ');
  sql(`
    DELETE FROM partner_feature_previews
    WHERE feature_key = '${DEVICE_LIST_PREVIEW_KEY}' AND partner_id = (${PARTNER_OF_TEMPLATE})
      AND NOT EXISTS (SELECT 1 FROM devices WHERE ${patterns});
  `);
}
