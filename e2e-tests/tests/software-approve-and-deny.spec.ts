import type { Page, Response } from '@playwright/test';
import { test, expect } from '../fixtures';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearRefreshState } from '../test-helpers';

// Software Inventory: approve some titles and deny others (feature #15430).
//
// Data: each test makes an organization of its own under the seeded partner, with
// one site, one device copied from the seeded Windows device, and that device's
// titles. The default lists belong to the whole organization and other specs fill
// those of the seeded one, so sharing it would race. At the end the test deletes
// its rows and retires the organization (`deleted_at`, as the trust-center specs
// do: the audit log keeps referring to it).
//
// What the stack needs:
//   - the seeded admin, with access to every organization of the partner;
//   - no software policy assigned to the whole partner: it would decide the
//     device too, and the first Deny would then ask a question;
//   - Redis, and API and worker of this version. A fresh stack needs no wait. One
//     that was just updated refuses an answer that goes on `approved` for some
//     minutes ("Some servers are still being updated"), and `answer` below tries again.

const directory = path.dirname(fileURLToPath(import.meta.url));
const SEEDED_WINDOWS_DEVICE_ID = 'e65460f3-413c-4599-a9a6-90ee71bbc4ff';
const VENDOR = 'E2E Answer Vendor';
const OTHER_POLICY = 'E2E Other Policy';
const NOT_READY = 'SOFTWARE_LIST_ANSWERS_NOT_READY';

function pgContainer(): string {
  if (process.env.E2E_PG_CONTAINER) return process.env.E2E_PG_CONTAINER;
  const descriptor = process.env.E2E_STACK_FILE ?? path.resolve(directory, '../..', '.breeze-stack.json');
  if (existsSync(descriptor)) {
    const stack = JSON.parse(readFileSync(descriptor, 'utf8')) as { pgContainer?: string };
    if (stack.pgContainer) return stack.pgContainer;
  }
  return 'breeze-postgres';
}

/** Runs `sql` in one transaction under system scope (forced RLS would otherwise match zero rows). */
function psqlSystem(sql: string): string {
  return execFileSync(
    'docker',
    ['exec', '-i', pgContainer(), 'psql', '-U', 'breeze', '-d', 'breeze', '-q', '-At', '-F', '|', '-v', 'ON_ERROR_STOP=1', '-f', '-'],
    { input: `BEGIN;\nSELECT set_config('breeze.scope', 'system', true);\n${sql}\nCOMMIT;`, encoding: 'utf8' },
  )
    // `set_config` prints its value (`system`) as the first row of the output.
    .replace(/^system\n?/, '')
    .trim();
}

interface Place { orgId: string; orgName: string; deviceId: string }

/** An organization with one device that reports `titles`, and no software policy. */
function makePlace(titles: readonly string[]): Place {
  const orgId = randomUUID();
  const siteId = randomUUID();
  const deviceId = randomUUID();
  const orgName = `E2E Answers ${orgId.slice(0, 8)}`;
  psqlSystem(`
    INSERT INTO organizations (id, partner_id, name, slug, status, currency_code)
    SELECT '${orgId}', o.partner_id, '${orgName}', 'e2e-answers-${orgId.slice(0, 8)}', 'active', 'USD'
    FROM devices d JOIN organizations o ON o.id = d.org_id WHERE d.id = '${SEEDED_WINDOWS_DEVICE_ID}';
    INSERT INTO sites (id, org_id, name, timezone) VALUES ('${siteId}', '${orgId}', 'E2E Answers Site', 'UTC');
    INSERT INTO devices (id, org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status, last_seen_at)
    SELECT '${deviceId}', '${orgId}', '${siteId}', 'e2e-answers-${deviceId}', 'e2e-answers', os_type, os_version, architecture, agent_version, 'online', now()
    FROM devices WHERE id = '${SEEDED_WINDOWS_DEVICE_ID}';
    INSERT INTO software_inventory (device_id, org_id, name, version, vendor, last_seen)
    SELECT '${deviceId}', '${orgId}', title, '1.0.0', '${VENDOR}', now()
    FROM unnest(ARRAY[${titles.map((title) => `'${title}'`).join(', ')}]) AS title;
  `);
  return { orgId, orgName, deviceId };
}

function removePlace({ orgId, deviceId }: Place) {
  psqlSystem(`
    DELETE FROM configuration_policies WHERE org_id = '${orgId}';
    DELETE FROM software_policy_audit WHERE org_id = '${orgId}';
    DELETE FROM software_compliance_status WHERE device_id = '${deviceId}';
    DELETE FROM software_policies WHERE org_id = '${orgId}';
    DELETE FROM software_inventory WHERE device_id = '${deviceId}';
    DELETE FROM devices WHERE id = '${deviceId}';
    DELETE FROM sites WHERE org_id = '${orgId}';
  `);
  // On its own: the deletes hold the partner's export lock shared, and this needs it exclusive.
  psqlSystem(`UPDATE organizations SET deleted_at = now() WHERE id = '${orgId}';`);
}

/** Names of the stored rules of the organization's Default Blocklist: what it denies, and what it holds as approved. */
function storedBlocklist(orgId: string): { denied: string; approved: string } {
  const [denied = '', approved = ''] = psqlSystem(`
    SELECT (SELECT coalesce(string_agg(r->>'name', ',' ORDER BY r->>'name'), '') FROM jsonb_array_elements(coalesce(rules->'software', '[]'::jsonb)) r),
           (SELECT coalesce(string_agg(r->>'name', ',' ORDER BY r->>'name'), '') FROM jsonb_array_elements(coalesce(rules->'approved', '[]'::jsonb)) r)
    FROM software_policies WHERE org_id = '${orgId}' AND name = 'Default Blocklist';
  `).split('|');
  return { denied, approved };
}

/** What the configuration policies that link the organization's Default Blocklist are assigned to, one per line. */
function blocklistAssignments(orgId: string): string {
  return psqlSystem(`
    SELECT c.name, c.status, a.level, a.target_id
    FROM software_policies p
    JOIN config_policy_feature_links l ON l.feature_type = 'software_policy' AND l.feature_policy_id = p.id
    JOIN configuration_policies c ON c.id = l.config_policy_id
    JOIN config_policy_assignments a ON a.config_policy_id = c.id
    WHERE p.org_id = '${orgId}' AND p.name = 'Default Blocklist';
  `);
}

/** Everything a Deny could write for the organization, as one text to compare. */
function storedPolicies(orgId: string): string {
  return psqlSystem(`
    SELECT 'policy', name, mode, is_active, enforce_mode, rules::text, approval_generation FROM software_policies WHERE org_id = '${orgId}' ORDER BY id;
    SELECT 'configuration', c.name, l.feature_type, l.feature_policy_id, a.level, a.target_id, a.priority
    FROM configuration_policies c
    LEFT JOIN config_policy_feature_links l ON l.config_policy_id = c.id
    LEFT JOIN config_policy_assignments a ON a.config_policy_id = c.id
    WHERE c.org_id = '${orgId}' ORDER BY c.id, l.id, a.id;
  `);
}

/** The id of a title's row in the list, as its test ids carry it. */
const rowId = (title: string) => JSON.stringify([title, VENDOR]);
// The list draws each title in the table and again in the phone cards.
const badge = (page: Page, title: string) => page.getByTestId(`software-title-status-${rowId(title)}`).first();

/** Opens the inventory with the session scoped to the test's organization (the answers are off in the all-organizations view). */
async function openInventory(page: Page, { orgId, orgName }: Place) {
  // The first-run tour opens 1.5 s after load in a fresh context, and its card lies over the switcher's list.
  await page.addInitScript(() => localStorage.setItem('breeze-onboarding-complete', 'true'));
  await page.goto('/software-inventory');
  const trigger = page.getByTestId('org-switcher-trigger');
  await expect(trigger).toBeVisible({ timeout: 15_000 });
  await trigger.click();
  const search = page.getByTestId('org-switcher-search');
  if (await search.isVisible().catch(() => false)) await search.fill(orgName);
  await page.getByTestId(`org-option-${orgId}`).or(page.getByTestId(`org-recent-${orgId}`)).first().click();
  await expect(trigger).toHaveAttribute('data-scope', 'org');
  await expect(page.getByTestId('org-switcher-label')).toHaveText(orgName);
}

/** Chooses Approve or Deny in the title's row menu and gives the server's response. */
async function choose(page: Page, action: 'approve' | 'deny', title: string): Promise<Response> {
  await page.getByTestId(`software-titles-menu-${rowId(title)}`).first().click();
  const response = page.waitForResponse(
    (res) => res.request().method() === 'POST' && new URL(res.url()).pathname.endsWith(`/software-inventory/${action}`),
  );
  await page.getByTestId(`software-titles-action-${action}-${rowId(title)}`).click();
  return response;
}

/** An answer that is saved. On a stack that was just updated the server may refuse it for some minutes. */
async function answer(page: Page, action: 'approve' | 'deny', title: string) {
  const giveUpAt = Date.now() + 240_000;
  for (;;) {
    const response = await choose(page, action, title);
    const body = await response.text();
    const notReady = response.status() === 409 && body.includes(NOT_READY);
    if (!notReady || Date.now() > giveUpAt) {
      // 201: the answer made the organization's first default list.
      expect([200, 201], body).toContain(response.status());
      return;
    }
    await page.waitForTimeout(15_000);
  }
}

test.describe('Software Inventory: approve and deny', () => {
  test.beforeEach(clearRefreshState);

  test('approve one title, deny another, both statuses stay after a reload', async ({ authedPage: page }) => {
    test.setTimeout(360_000);
    const approved = 'E2E Approved Title';
    const denied = 'E2E Denied Title';
    const place = makePlace([approved, denied]);
    try {
      await openInventory(page, place);
      await expect(badge(page, approved)).toHaveText('No Policy', { timeout: 15_000 });
      await expect(badge(page, denied)).toHaveText('No Policy');

      await answer(page, 'approve', approved);
      await expect(badge(page, approved)).toHaveText('Allowed', { timeout: 15_000 });
      await answer(page, 'deny', denied);
      await expect(badge(page, denied)).toHaveText('Blocked', { timeout: 15_000 });

      await page.reload();
      await expect(badge(page, approved)).toHaveText('Allowed', { timeout: 15_000 });
      await expect(badge(page, denied)).toHaveText('Blocked');
      expect(storedBlocklist(place.orgId)).toEqual({ denied, approved });
      expect(blocklistAssignments(place.orgId)).toBe(`Default Blocklist Config|active|organization|${place.orgId}`);
    } finally {
      removePlace(place);
    }
  });

  test('a denied wildcard over an approved title reads blocked', async ({ authedPage: page }) => {
    test.setTimeout(360_000);
    const title = 'E2E Wildcard Reader';
    const wildcard = 'E2E Wildcard*';
    const place = makePlace([title]);
    try {
      psqlSystem(`
        INSERT INTO software_policies (org_id, name, mode, rules)
        VALUES ('${place.orgId}', 'Default Blocklist', 'blocklist', '{"software":[{"name":"${wildcard}"}]}'::jsonb);
      `);
      await openInventory(page, place);
      await expect(badge(page, title)).toHaveText('Blocked', { timeout: 15_000 });

      await answer(page, 'approve', title);
      // Saved, and named by the message, but the denial wins.
      await expect(page.getByTestId('toast').filter({ hasText: wildcard })).toBeVisible({ timeout: 15_000 });
      expect(storedBlocklist(place.orgId)).toEqual({ denied: wildcard, approved: title });
      await page.reload();
      await expect(badge(page, title)).toHaveText('Blocked', { timeout: 15_000 });
    } finally {
      removePlace(place);
    }
  });

  test('a Deny that takes over asks, and Cancel changes nothing', async ({ authedPage: page }) => {
    test.setTimeout(120_000);
    const title = 'E2E Takeover Title';
    const place = makePlace([title]);
    try {
      // Another policy decides the device, at the organization with priority 10.
      // The Default Blocklist is assigned there with priority 0, so a Deny would take the device over.
      psqlSystem(`
        WITH policy AS (
          INSERT INTO software_policies (org_id, name, mode, rules)
          VALUES ('${place.orgId}', '${OTHER_POLICY}', 'audit', '{"software":[]}'::jsonb) RETURNING id
        ), configuration AS (
          INSERT INTO configuration_policies (org_id, name, status)
          VALUES ('${place.orgId}', 'E2E Other Configuration', 'active') RETURNING id
        ), link AS (
          INSERT INTO config_policy_feature_links (config_policy_id, feature_type, feature_policy_id)
          SELECT configuration.id, 'software_policy', policy.id FROM configuration, policy
        )
        INSERT INTO config_policy_assignments (config_policy_id, level, target_id, priority)
        SELECT id, 'organization', '${place.orgId}', 10 FROM configuration;
      `);
      const before = storedPolicies(place.orgId);
      expect(before).toContain(OTHER_POLICY);

      await openInventory(page, place);
      await expect(badge(page, title)).toHaveText('No Policy', { timeout: 15_000 });
      const denials: string[] = [];
      page.on('request', (request) => {
        const { pathname } = new URL(request.url());
        if (request.method() === 'POST' && /\/software-inventory\/(deny|bulk)$/.test(pathname)) denials.push(pathname);
      });
      const response = await choose(page, 'deny', title);
      expect(response.status(), await response.text()).toBe(409);

      const question = page.getByTestId('software-list-question');
      await expect(question).toBeVisible({ timeout: 15_000 });
      await expect(question).toContainText('Default Blocklist');
      await expect(page.getByTestId('software-list-question-displaced')).toContainText(OTHER_POLICY);
      await page.getByTestId('software-list-question-cancel').click();
      await expect(question).toBeHidden();

      expect(storedPolicies(place.orgId)).toBe(before);
      await page.reload();
      await expect(badge(page, title)).toHaveText('No Policy', { timeout: 15_000 });
      // Only the one that asked: none left the page after Cancel.
      expect(denials).toHaveLength(1);
    } finally {
      removePlace(place);
    }
  });
});
