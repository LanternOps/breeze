/**
 * #15461: an approval of a software deployment pins the package, and that the
 * devices wait for their own windows. Not the windows: a policy may change.
 */
import { describe, expect, it } from 'vitest';
import type { Database } from '../../db';
import { computeEffectDigestOutcome } from './effectDigest';

const ID = '00000000-0000-4000-8000-000000000001';
const version = { id: ID, catalogId: ID, version: '1.0.0', downloadUrl: 'https://example.invalid/a.msi' };
const catalog = { id: ID, name: 'Reader' };
const method = { id: ID, catalogId: ID, platform: 'windows', kind: 'winget', packageId: 'Example.Reader', enabled: true };

function database(...answers: unknown[][]): Database {
  const chain = (rows: unknown[]): unknown => new Proxy({}, {
    get: (_t, prop) => (prop === 'then' ? (done: (v: unknown) => unknown) => done(rows) : () => chain(rows)),
  });
  return { select: () => chain(answers.shift() ?? []) } as unknown as Database;
}
async function digest(args: Record<string, unknown>, ...answers: unknown[][]): Promise<string> {
  const outcome = await computeEffectDigestOutcome('manage_software_deployments', { action: 'create', deviceIds: [ID], ...args }, database(...answers));
  if (outcome.kind !== 'pinned') throw new Error(JSON.stringify(outcome));
  return outcome.digest;
}

describe.each([
  ['a version', { softwareVersionId: ID }, [[{ version, catalog }]], [[{ version: { ...version, downloadUrl: 'https://example.invalid/b.msi' }, catalog }]]],
  ['a catalog item', { catalogId: ID }, [[catalog], [method]], [[catalog], [{ ...method, packageId: 'Example.Other' }]]],
])('the digest of a deployment with policy_window for %s', (_label, target, reads, changed) => {
  const at = (scheduleType: string | undefined, rows = reads) => digest({ ...target, scheduleType }, ...rows);

  it('a change of the schedule type does', async () => {
    const approved = await at('policy_window');
    expect(await at('policy_window')).toBe(approved);
    for (const other of [undefined, 'immediate', 'scheduled', 'maintenance']) expect(await at(other), String(other)).not.toBe(approved);
  });

  it('a package change does', async () => {
    expect(await at('policy_window', changed)).not.toBe(await at('policy_window'));
  });
});
