/**
 * #15461: what the assistant answers, asks approval for and pins for a software
 * deployment that runs at once, at a time, or in an old maintenance window.
 * Written before `policy_window` came to the tool; none of it may change.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Database } from '../db';
import { buildImpactSummary } from './actionIntents/intentService';
import { computeEffectDigestOutcome } from './actionIntents/effectDigest';
import { checkGuardrails } from './aiGuardrails';
import { buildApprovalCardDetail } from './approvalCardDetail';
import { softwareToolSchemas } from './aiToolSchemasSoftware';
import { fingerprintSoftwareInstallMethodDependency, fingerprintSoftwareVersionDependency } from './softwareDependencyIdentity';

const TOOL = 'manage_software_deployments';
const ID = '00000000-0000-4000-8000-000000000001';
const SCHEDULES = [
  ['no schedule type', {}],
  ['immediate', { scheduleType: 'immediate' }],
  ['scheduled', { scheduleType: 'scheduled', scheduledAt: '2030-01-01T00:00:00.000Z' }],
  ['maintenance', { scheduleType: 'maintenance', maintenanceWindowId: ID }],
] as const;

const version = { id: ID, catalogId: ID, version: '1.0.0', downloadUrl: 'https://example.invalid/a.msi' };
const catalog = { id: ID, name: 'Reader' };
const method = { id: ID, catalogId: ID, platform: 'windows', kind: 'winget', packageId: 'Example.Reader', enabled: true };

/** Answers the reads of the digest in order, whatever their shape. */
function database(...answers: unknown[][]): Database {
  const chain = (rows: unknown[]): unknown => new Proxy({}, {
    get: (_t, prop) => (prop === 'then' ? (done: (v: unknown) => unknown) => done(rows) : () => chain(rows)),
  });
  return { select: () => chain(answers.shift() ?? []) } as unknown as Database;
}
const hashOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

describe.each(SCHEDULES)('a deployment with %s', (_label, schedule) => {
  const create = { action: 'create', softwareVersionId: ID, deviceIds: [ID], ...schedule };

  it('is taken by the schema', () => {
    expect(softwareToolSchemas.manage_software_deployments.safeParse(create).success).toBe(true);
  });

  it('asks for the same approval, in the same words', () => {
    const check = checkGuardrails(TOOL, create);
    expect(check).toMatchObject({ tier: 3, requiresApproval: true, approvalScope: 'supervised' });
    expect(buildImpactSummary(TOOL, create, check)).toBe(
      'Runs "Manage software deployments: create". There is no plain-language summary of this action, so check its arguments before approving.',
    );
    expect(buildApprovalCardDetail(TOOL, 'create', create)).toBeNull();
  });

  it('pins the same digest, so an approval from before an update stays good', async () => {
    const ofVersion = await computeEffectDigestOutcome(TOOL, create, database([{ version, catalog }]));
    expect(ofVersion).toEqual({
      kind: 'pinned', digest: hashOf({ kind: 'version', fingerprint: fingerprintSoftwareVersionDependency(version as never, catalog as never) }),
    });
    const { softwareVersionId: _version, ...rest } = create;
    const ofCatalog = await computeEffectDigestOutcome(TOOL, { ...rest, catalogId: ID }, database([catalog], [method]));
    expect(ofCatalog).toEqual({
      kind: 'pinned',
      digest: hashOf({
        kind: 'catalog', versionMode: 'latest', requestedVersion: null,
        methods: [fingerprintSoftwareInstallMethodDependency(method as never, catalog as never)],
      }),
    });
  });
});
