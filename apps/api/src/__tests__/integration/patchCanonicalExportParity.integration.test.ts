import './setup';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { Hono } from 'hono';
import { db as appDb, withDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
} from '../../db/schema';
import { partnerConfigurationRoutes } from '../../routes/partnerApi/configuration';
import { tryNormalizePatchInlineSettings } from '../../services/configPolicyPatching';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const appRule = {
  source: 'third_party',
  packageId: 'Example.App',
  action: 'block',
} as const;

const meaningfulMirror = {
  autoApproveDeferralDays: 7,
  apps: [appRule],
};

/**
 * #8188 (W04): the exact key set of an exported patch feature. The policy-level
 * approval keys (autoApprove, autoApproveSeverities, autoApproveDeferralDays,
 * apps) are retired — approval and per-app rules live on the Update Ring — so
 * the SQL projection, PATCH_NORMALIZED_MATERIAL_KEYS and the HTTP DTO must all
 * carry exactly these keys. Every value comes from the relational
 * config_policy_patch_settings row; the inline mirror contributes nothing.
 */
const EXPECTED_PATCH_EXPORT_KEYS = [
  'exclusiveWindowsUpdate',
  'offlineBehavior',
  'rebootAllowDeferral',
  'rebootDeferralMinutes',
  'rebootDelayMinutes',
  'rebootMaxDeferrals',
  'rebootPolicy',
  'rebootPromptBody',
  'rebootPromptButton',
  'rebootPromptTitle',
  'rebootSuspendBitLocker',
  'scheduleDayOfMonth',
  'scheduleDayOfWeek',
  'scheduleFrequency',
  'scheduleTime',
  'sources',
].sort();

const RETIRED_PATCH_EXPORT_KEYS = ['apps', 'autoApprove', 'autoApproveSeverities', 'autoApproveDeferralDays'];

// Mirror corpus: before #8188 these cases pinned SQL/TS parity of the mirror's
// apps/deferral salvage. The projection no longer reads the mirror for patch,
// so they now pin that no mirror shape — valid, invalid, oversized, carrying
// retired or forbidden keys — reaches the export or changes its key set.
const parityCases: Array<{ name: string; mirror: unknown; serializedMirror?: string }> = [
  { name: 'null uses schema defaults', mirror: null },
  { name: 'empty object uses schema defaults', mirror: {} },
  {
    name: 'unknown keys are stripped without invalidating the document',
    mirror: { ...meaningfulMirror, unknown: 'discard me' },
  },
  {
    name: 'JSON 2.0 satisfies the integer constraint',
    mirror: { ...meaningfulMirror, autoApproveDeferralDays: 2.0 },
    serializedMirror: JSON.stringify({ ...meaningfulMirror }).replace(
      '"autoApproveDeferralDays":7',
      '"autoApproveDeferralDays":2.0',
    ),
  },
  {
    name: 'valid optional app fields survive projection',
    mirror: {
      apps: [{ ...appRule, displayName: '', pinnedVersion: 'unused-but-valid' }],
    },
  },
  {
    name: 'a provider-backed source may be combined with a providerless source',
    mirror: { ...meaningfulMirror, sources: ['os', 'drivers'] },
  },
  {
    name: 'enabled auto-approval accepts a non-empty valid severity list',
    mirror: {
      ...meaningfulMirror,
      autoApprove: true,
      autoApproveSeverities: ['critical'],
    },
  },
  {
    name: 'a valid pin rule retains its pinned version',
    mirror: {
      ...meaningfulMirror,
      apps: [{ ...appRule, action: 'pin', pinnedVersion: '2.0' }],
    },
  },
  {
    name: 'inclusive numeric and collection boundaries remain valid',
    mirror: {
      autoApproveDeferralDays: 60,
      scheduleDayOfMonth: 28,
      apps: Array.from({ length: 200 }, (_, index) => ({
        ...appRule,
        packageId: `Example.App.${index}`,
      })),
    },
  },
  { name: 'a non-object document is invalid', mirror: [] },
  { name: 'sources must be an array', mirror: { ...meaningfulMirror, sources: 'os' } },
  { name: 'sources cannot be empty', mirror: { ...meaningfulMirror, sources: [] } },
  { name: 'sources reject unknown values', mirror: { ...meaningfulMirror, sources: ['unknown'] } },
  {
    name: 'providerless-only sources fail whole-document refinement',
    mirror: { ...meaningfulMirror, sources: ['firmware', 'drivers'] },
  },
  { name: 'autoApprove must be boolean', mirror: { ...meaningfulMirror, autoApprove: 'true' } },
  {
    name: 'autoApproveSeverities must be an array',
    mirror: { ...meaningfulMirror, autoApproveSeverities: null },
  },
  {
    name: 'autoApproveSeverities reject unknown values',
    mirror: { ...meaningfulMirror, autoApproveSeverities: ['urgent'] },
  },
  {
    name: 'enabled auto-approval without severities fails whole-document refinement',
    mirror: { ...meaningfulMirror, autoApprove: true, autoApproveSeverities: [] },
  },
  {
    name: 'autoApproveDeferralDays must be numeric',
    mirror: { ...meaningfulMirror, autoApproveDeferralDays: '2' },
  },
  {
    name: 'autoApproveDeferralDays must be integral',
    mirror: { ...meaningfulMirror, autoApproveDeferralDays: 2.5 },
  },
  {
    name: 'autoApproveDeferralDays rejects values below zero',
    mirror: { ...meaningfulMirror, autoApproveDeferralDays: -1 },
  },
  {
    name: 'autoApproveDeferralDays rejects values above sixty',
    mirror: { ...meaningfulMirror, autoApproveDeferralDays: 61 },
  },
  { name: 'apps must be an array', mirror: { ...meaningfulMirror, apps: {} } },
  {
    name: 'apps reject more than two hundred entries',
    mirror: {
      ...meaningfulMirror,
      apps: Array.from({ length: 201 }, (_, index) => ({
        ...appRule,
        packageId: `Example.App.${index}`,
      })),
    },
  },
  { name: 'app entries must be objects', mirror: { ...meaningfulMirror, apps: ['bad'] } },
  {
    name: 'app source rejects unknown values',
    mirror: { ...meaningfulMirror, apps: [{ ...appRule, source: 'os' }] },
  },
  {
    name: 'app packageId cannot be empty',
    mirror: { ...meaningfulMirror, apps: [{ ...appRule, packageId: '' }] },
  },
  {
    name: 'app packageId rejects more than 256 characters',
    mirror: { ...meaningfulMirror, apps: [{ ...appRule, packageId: 'x'.repeat(257) }] },
  },
  {
    name: 'app displayName must be a string when present',
    mirror: { ...meaningfulMirror, apps: [{ ...appRule, displayName: null }] },
  },
  {
    name: 'app displayName rejects more than 255 characters',
    mirror: { ...meaningfulMirror, apps: [{ ...appRule, displayName: 'x'.repeat(256) }] },
  },
  {
    name: 'app action rejects unknown values',
    mirror: { ...meaningfulMirror, apps: [{ ...appRule, action: 'allow' }] },
  },
  {
    name: 'pin action requires pinnedVersion',
    mirror: { ...meaningfulMirror, apps: [{ ...appRule, action: 'pin' }] },
  },
  {
    name: 'pinnedVersion must be a string even for block rules',
    mirror: { ...meaningfulMirror, apps: [{ ...appRule, pinnedVersion: 1 }] },
  },
  {
    name: 'pinnedVersion cannot be empty even for block rules',
    mirror: { ...meaningfulMirror, apps: [{ ...appRule, pinnedVersion: '' }] },
  },
  {
    name: 'pinnedVersion rejects more than 64 characters even for block rules',
    mirror: { ...meaningfulMirror, apps: [{ ...appRule, pinnedVersion: 'x'.repeat(65) }] },
  },
  {
    name: 'scheduleFrequency rejects unknown values',
    mirror: { ...meaningfulMirror, scheduleFrequency: 'hourly' },
  },
  {
    name: 'scheduleFrequency must be a string',
    mirror: { ...meaningfulMirror, scheduleFrequency: null },
  },
  {
    name: 'scheduleTime must match the HH:mm contract',
    mirror: { ...meaningfulMirror, scheduleTime: '2:00' },
  },
  {
    name: 'scheduleTime must be a string',
    mirror: { ...meaningfulMirror, scheduleTime: 200 },
  },
  {
    name: 'scheduleDayOfWeek rejects unknown values',
    mirror: { ...meaningfulMirror, scheduleDayOfWeek: 'monday' },
  },
  {
    name: 'scheduleDayOfWeek must be a string',
    mirror: { ...meaningfulMirror, scheduleDayOfWeek: null },
  },
  {
    name: 'scheduleDayOfMonth must be numeric',
    mirror: { ...meaningfulMirror, scheduleDayOfMonth: '2' },
  },
  {
    name: 'scheduleDayOfMonth must be integral',
    mirror: { ...meaningfulMirror, scheduleDayOfMonth: 2.5 },
  },
  {
    name: 'scheduleDayOfMonth rejects values below one',
    mirror: { ...meaningfulMirror, scheduleDayOfMonth: 0 },
  },
  {
    name: 'scheduleDayOfMonth rejects values above twenty-eight',
    mirror: { ...meaningfulMirror, scheduleDayOfMonth: 29 },
  },
  {
    name: 'rebootPolicy rejects unknown values',
    mirror: { ...meaningfulMirror, rebootPolicy: 'sometimes' },
  },
  {
    name: 'rebootPolicy must be a string',
    mirror: { ...meaningfulMirror, rebootPolicy: null },
  },
  {
    name: 'exclusiveWindowsUpdate must be boolean',
    mirror: { ...meaningfulMirror, exclusiveWindowsUpdate: 1 },
  },
  {
    name: 'rebootSuspendBitLocker must be boolean',
    mirror: { ...meaningfulMirror, rebootSuspendBitLocker: 'yes' },
  },
  {
    name: 'rebootDelayMinutes must be numeric',
    mirror: { ...meaningfulMirror, rebootDelayMinutes: '15' },
  },
  {
    name: 'rebootDelayMinutes must be integral',
    mirror: { ...meaningfulMirror, rebootDelayMinutes: 15.5 },
  },
  {
    name: 'rebootDelayMinutes rejects values below one',
    mirror: { ...meaningfulMirror, rebootDelayMinutes: 0 },
  },
  {
    name: 'rebootDelayMinutes rejects values above fourteen forty',
    mirror: { ...meaningfulMirror, rebootDelayMinutes: 1441 },
  },
  {
    name: 'rebootMaxDeferrals must be numeric',
    mirror: { ...meaningfulMirror, rebootMaxDeferrals: '3' },
  },
  {
    name: 'rebootMaxDeferrals must be integral',
    mirror: { ...meaningfulMirror, rebootMaxDeferrals: 2.5 },
  },
  {
    name: 'rebootMaxDeferrals rejects values below zero',
    mirror: { ...meaningfulMirror, rebootMaxDeferrals: -1 },
  },
  {
    name: 'rebootMaxDeferrals rejects values above ten',
    mirror: { ...meaningfulMirror, rebootMaxDeferrals: 11 },
  },
  {
    name: 'rebootDeferralMinutes rejects values below five',
    mirror: { ...meaningfulMirror, rebootDeferralMinutes: 4 },
  },
  {
    name: 'rebootDeferralMinutes rejects values above fourteen forty',
    mirror: { ...meaningfulMirror, rebootDeferralMinutes: 1441 },
  },
  {
    name: 'rebootAllowDeferral must be boolean',
    mirror: { ...meaningfulMirror, rebootAllowDeferral: 'yes' },
  },
  {
    name: 'deferral enabled with a zero budget fails whole-document refinement',
    mirror: { ...meaningfulMirror, rebootAllowDeferral: true, rebootMaxDeferrals: 0 },
  },
  {
    name: 'a deferral budget past the seven-day agent ceiling fails whole-document refinement',
    mirror: {
      ...meaningfulMirror,
      rebootAllowDeferral: true, rebootMaxDeferrals: 10, rebootDeferralMinutes: 1440,
    },
  },
  {
    name: 'a deferral budget inside the ceiling stays valid',
    mirror: {
      ...meaningfulMirror,
      rebootAllowDeferral: true, rebootMaxDeferrals: 6, rebootDeferralMinutes: 1440,
    },
  },
  {
    name: 'the warning delay counts toward the ceiling',
    mirror: {
      ...meaningfulMirror,
      rebootDelayMinutes: 1440,
      rebootAllowDeferral: true, rebootMaxDeferrals: 7, rebootDeferralMinutes: 1440,
    },
  },
  {
    name: 'exact duplicate app identities fail whole-document refinement',
    mirror: { ...meaningfulMirror, apps: [appRule, appRule] },
  },
  {
    name: 'custom and third_party share a case-insensitive canonical app identity',
    mirror: {
      ...meaningfulMirror,
      apps: [
        appRule,
        { source: 'custom', packageId: 'example.app', action: 'pin', pinnedVersion: '2.0' },
      ],
    },
  },
  {
    name: 'packageId counts UTF-16 code units at the inclusive boundary',
    mirror: { ...meaningfulMirror, apps: [{ ...appRule, packageId: '😀'.repeat(128) }] },
  },
  {
    name: 'packageId rejects 258 UTF-16 code units even when PostgreSQL sees 129 characters',
    mirror: { ...meaningfulMirror, apps: [{ ...appRule, packageId: '😀'.repeat(129) }] },
  },
  {
    name: 'displayName counts UTF-16 code units at the inclusive boundary',
    mirror: { ...meaningfulMirror, apps: [{ ...appRule, displayName: `${'😀'.repeat(127)}a` }] },
  },
  {
    name: 'displayName rejects 256 UTF-16 code units even when PostgreSQL sees 128 characters',
    mirror: { ...meaningfulMirror, apps: [{ ...appRule, displayName: '😀'.repeat(128) }] },
  },
  {
    name: 'pinnedVersion counts UTF-16 code units at the inclusive boundary',
    mirror: {
      ...meaningfulMirror,
      apps: [{ ...appRule, action: 'pin', pinnedVersion: '😀'.repeat(32) }],
    },
  },
  {
    name: 'pinnedVersion rejects 66 UTF-16 code units even when PostgreSQL sees 33 characters',
    mirror: {
      ...meaningfulMirror,
      apps: [{ ...appRule, action: 'pin', pinnedVersion: '😀'.repeat(33) }],
    },
  },
  {
    name: 'JavaScript lowercasing keeps Turkish dotted capital I distinct from ASCII i',
    mirror: {
      ...meaningfulMirror,
      apps: [
        { ...appRule, packageId: 'İ' },
        { ...appRule, source: 'custom', packageId: 'i' },
      ],
    },
  },
  {
    name: 'raw JSON underflow follows JavaScript IEEE-754 semantics',
    mirror: { ...meaningfulMirror, autoApproveDeferralDays: 0 },
    serializedMirror: JSON.stringify(meaningfulMirror).replace(
      '"autoApproveDeferralDays":7',
      '"autoApproveDeferralDays":1e-400',
    ),
  },
  {
    name: 'raw JSON precision rounds before integer validation like JavaScript',
    mirror: { ...meaningfulMirror, autoApproveDeferralDays: 1 },
    serializedMirror: JSON.stringify(meaningfulMirror).replace(
      '"autoApproveDeferralDays":7',
      '"autoApproveDeferralDays":1.0000000000000001',
    ),
  },
  {
    name: 'unknown forbidden keys are stripped before the final DTO',
    mirror: { ...meaningfulMirror, password: 'hunter2' },
  },
  {
    name: 'forbidden keys in an invalid document disappear with whole-document fallback',
    mirror: { ...meaningfulMirror, apps: [{ action: 'block' }], apiKey: 'sk-live-never-export' },
  },
];

runDb('patch export carries exactly the relational keys, never the retired approval keys or the raw mirror', async () => {
  const db = getTestDb();
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [policy] = await db.insert(configurationPolicies).values({
    orgId: org.id,
    name: 'Patch canonical export parity',
    status: 'active',
  }).returning();
  if (!policy) throw new Error('patch parity policy insert failed');
  const [link] = await db.insert(configPolicyFeatureLinks).values({
    configPolicyId: policy.id,
    featureType: 'patch',
    inlineSettings: {},
  }).returning();
  if (!link) throw new Error('patch parity link insert failed');
  await db.insert(configPolicyAssignments).values({
    configPolicyId: policy.id,
    level: 'organization',
    targetId: org.id,
  });
  await db.execute(sql`
    INSERT INTO public.config_policy_patch_settings (feature_link_id)
    VALUES (${link.id}::uuid)
  `);

  // The relational row holds column defaults, which equal the schema defaults.
  const expectedSettings = tryNormalizePatchInlineSettings({}).settings;
  expect(Object.keys(expectedSettings).sort()).toEqual(EXPECTED_PATCH_EXPORT_KEYS);

  const app = configurationExportApp(partner.id, org.id);

  for (const testCase of parityCases) {
    const serialized = testCase.serializedMirror ?? JSON.stringify(testCase.mirror);
    await db.execute(sql`
      UPDATE public.config_policy_feature_links
      SET inline_settings = ${serialized}::jsonb
      WHERE id = ${link.id}::uuid
    `);

    // The SQL projection itself: exact key membership.
    const projected = await db.execute(sql`
      SELECT public.breeze_partner_export_policy_settings_pre_patch(
        ${link.id}::uuid, 'patch', ${serialized}::jsonb
      ) AS settings
    `) as unknown as Array<{ settings: Record<string, unknown> }>;
    expect.soft(Object.keys(projected[0]!.settings).sort(), `${testCase.name}: SQL projection keys`)
      .toEqual(EXPECTED_PATCH_EXPORT_KEYS);

    const response = await app.request('/configuration-policies');
    expect(response.status, `${testCase.name}: ${await response.clone().text()}`).toBe(200);
    const body = await response.json() as {
      data: Array<{ features: Array<{ type: string; settings: Record<string, unknown> }> }>;
      blocked?: unknown[];
    };
    // A key-set mismatch between the projection and
    // PATCH_NORMALIZED_MATERIAL_KEYS fails the whole policy closed.
    expect.soft(body.blocked ?? [], `${testCase.name}: blocked`).toEqual([]);
    const actual = body.data[0]?.features.find((feature) => feature.type === 'patch')?.settings;
    expect.soft(Object.keys(actual ?? {}).sort(), `${testCase.name}: DTO keys`).toEqual(EXPECTED_PATCH_EXPORT_KEYS);
    expect.soft(actual, `${testCase.name}: DTO values`).toEqual(expectedSettings);
    const dto = JSON.stringify(body);
    for (const key of RETIRED_PATCH_EXPORT_KEYS) {
      expect.soft(dto, `${testCase.name}: retired key ${key}`).not.toContain(`"${key}"`);
    }
    expect.soft(dto, `${testCase.name}: raw mirror key`).not.toContain('__breezePatchInlineMirror');
    expect.soft(dto, `${testCase.name}: raw forbidden values`).not.toMatch(/hunter2|sk-live-never-export|Example\.App/u);
  }
});

runDb('existing reserved-marker collisions and incomplete patch material fail closed before export', async () => {
  const db = getTestDb();
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [policy] = await db.insert(configurationPolicies).values({
    orgId: org.id,
    name: 'Reserved marker export containment',
    status: 'active',
  }).returning();
  if (!policy) throw new Error('reserved marker policy insert failed');
  await db.insert(configPolicyAssignments).values({
    configPolicyId: policy.id,
    level: 'organization',
    targetId: org.id,
  });

  const app = configurationExportApp(partner.id, org.id);
  const expectBlocked = async (forbiddenValue?: string) => {
    const response = await app.request('/configuration-policies');
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json() as {
      data: unknown[];
      blocked?: Array<Record<string, unknown>>;
    };
    expect(body.data).toEqual([]);
    expect(body.blocked).toEqual([{
      resource: 'configuration-policies',
      id: policy.id,
      orgId: org.id,
      reason: 'secret_detected',
      fieldPaths: ['features'],
    }]);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('__breezePatchInlineMirror');
    if (forbiddenValue) expect(serialized).not.toContain(forbiddenValue);
  };

  for (const featureType of [
    'security', 'software_policy', 'peripheral_control',
    'warranty', 'helper', 'vulnerability',
  ] as const) {
    const [link] = await db.insert(configPolicyFeatureLinks).values({
      configPolicyId: policy.id,
      featureType,
      inlineSettings: {
        nested: { __breezePatchInlineMirror: `attacker-${featureType}` },
      },
    }).returning();
    if (!link) throw new Error(`${featureType} marker link insert failed`);
    await expectBlocked(`attacker-${featureType}`);
    await db.delete(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.id, link.id));
  }

  const [collisionLink] = await db.insert(configPolicyFeatureLinks).values({
    configPolicyId: policy.id,
    featureType: 'patch',
    inlineSettings: {
      nested: { __breezePatchInlineMirror: 'patch-collision-secret' },
    },
  }).returning();
  if (!collisionLink) throw new Error('patch collision link insert failed');
  await db.execute(sql`
    INSERT INTO public.config_policy_patch_settings (feature_link_id)
    VALUES (${collisionLink.id}::uuid)
  `);
  await expectBlocked('patch-collision-secret');
  await db.delete(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.id, collisionLink.id));

  const [incompleteLink] = await db.insert(configPolicyFeatureLinks).values({
    configPolicyId: policy.id,
    featureType: 'patch',
    inlineSettings: {},
  }).returning();
  if (!incompleteLink) throw new Error('incomplete patch link insert failed');
  await expectBlocked();
});

// #3207. config_policy_patch_settings has no org_id and no partner_id: its
// tenancy is transitive (feature_link_id -> config_policy_feature_links ->
// configuration_policies, which carries org_id XOR partner_id). "Partner-wide
// works by inheritance" is therefore an assertion about a join, and the only
// way to know it holds is to export a partner-owned policy and look.
runDb('a partner-wide patch policy round-trips the reboot deferral settings', async () => {
  const db = getTestDb();
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [policy] = await db.insert(configurationPolicies).values({
    // org_id NULL + partner_id set == partner-wide (#1724 dual ownership).
    orgId: null,
    partnerId: partner.id,
    name: 'Partner-wide patch policy with deferral',
    status: 'active',
  }).returning();
  if (!policy) throw new Error('partner-wide policy insert failed');
  const [link] = await db.insert(configPolicyFeatureLinks).values({
    configPolicyId: policy.id,
    featureType: 'patch',
    inlineSettings: {},
  }).returning();
  if (!link) throw new Error('partner-wide patch link insert failed');
  await db.insert(configPolicyAssignments).values({
    configPolicyId: policy.id,
    level: 'organization',
    targetId: org.id,
  });
  await db.execute(sql`
    INSERT INTO public.config_policy_patch_settings
      (feature_link_id, reboot_allow_deferral, reboot_max_deferrals, reboot_deferral_minutes)
    VALUES (${link.id}::uuid, true, 2, 45)
  `);

  const response = await configurationExportApp(partner.id, org.id).request('/configuration-policies');
  expect(response.status, await response.clone().text()).toBe(200);
  const body = await response.json() as {
    data: Array<{ sourceScope?: string; features: Array<{ type: string; settings: Record<string, unknown> }> }>;
    blocked?: unknown[];
  };
  // A settings/allowlist mismatch fails CLOSED, so an empty `data` with a
  // populated `blocked` is the shape a missed PATCH_NORMALIZED_MATERIAL_KEYS
  // entry would produce — assert it did not happen rather than only checking
  // the keys of a row that never arrived.
  expect(body.blocked ?? []).toEqual([]);
  expect(body.data).toHaveLength(1);
  expect(body.data[0]!.sourceScope).toBe('partner');
  const patch = body.data[0]!.features.find((feature) => feature.type === 'patch')?.settings;
  expect(patch).toMatchObject({
    rebootAllowDeferral: true,
    rebootMaxDeferrals: 2,
    rebootDeferralMinutes: 45,
  });
});

// #8030. Same join, three nullable text columns: set text exports verbatim, an
// unset column exports as null, and neither trips the exact-key check that
// fails the whole policy closed.
runDb('a partner-wide patch policy round-trips the restart-prompt text', async () => {
  const db = getTestDb();
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [policy] = await db.insert(configurationPolicies).values({
    orgId: null,
    partnerId: partner.id,
    name: 'Partner-wide patch policy with prompt text',
    status: 'active',
  }).returning();
  if (!policy) throw new Error('partner-wide policy insert failed');
  const [link] = await db.insert(configPolicyFeatureLinks).values({
    configPolicyId: policy.id,
    featureType: 'patch',
    inlineSettings: {},
  }).returning();
  if (!link) throw new Error('partner-wide patch link insert failed');
  await db.insert(configPolicyAssignments).values({
    configPolicyId: policy.id,
    level: 'organization',
    targetId: org.id,
  });
  await db.execute(sql`
    INSERT INTO public.config_policy_patch_settings
      (feature_link_id, reboot_prompt_title, reboot_prompt_body)
    VALUES (${link.id}::uuid, 'Neustart geplant', 'Neustart in {{countdown}}.')
  `);

  const response = await configurationExportApp(partner.id, org.id).request('/configuration-policies');
  expect(response.status, await response.clone().text()).toBe(200);
  const body = await response.json() as {
    data: Array<{ features: Array<{ type: string; settings: Record<string, unknown> }> }>;
    blocked?: unknown[];
  };
  expect(body.blocked ?? []).toEqual([]);
  expect(body.data).toHaveLength(1);
  const patch = body.data[0]!.features.find((feature) => feature.type === 'patch')?.settings;
  expect(patch).toMatchObject({
    rebootPromptTitle: 'Neustart geplant',
    rebootPromptBody: 'Neustart in {{countdown}}.',
    rebootPromptButton: null,
  });
});

function configurationExportApp(partnerId: string, orgId: string): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('partnerApiPrincipal', {
      partnerServicePrincipalId: crypto.randomUUID(),
      keyId: crypto.randomUUID(),
      partnerId,
      name: 'Patch export parity integration test',
      scopes: ['configuration:read'],
      accessibleOrgIds: [orgId],
      rateLimit: 600,
    });
    await withDbAccessContext({
      scope: 'partner',
      orgId: null,
      accessibleOrgIds: [orgId],
      accessiblePartnerIds: [partnerId],
      currentPartnerId: partnerId,
      userId: null,
    }, async () => {
      await appDb.execute(sql`
        SELECT public.breeze_partner_export_lock_partners_shared(ARRAY[${partnerId}::uuid])
      `);
      await next();
    });
  });
  app.route('/', partnerConfigurationRoutes);
  return app;
}
