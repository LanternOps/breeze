import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { backupToolSchemas, VOLUME_ROOT_TARGET_REFUSAL } from './aiToolSchemasBackup';

// #12638: restore_snapshot's input schema refuses a volume-root targetPath,
// so the call is refused before an approval is ever asked for.
describe('restore_snapshot targetPath (#12638)', () => {
  const schema = backupToolSchemas.restore_snapshot!;
  const base = { snapshotId: '11111111-1111-4111-8111-111111111111', deviceId: '22222222-2222-4222-8222-222222222222' };

  it.each(['C:\\', '/', '\\\\?\\D:\\', '\\\\nas\\share'])('refuses %j', (targetPath) => {
    const result = schema.safeParse({ ...base, targetPath });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(VOLUME_ROOT_TARGET_REFUSAL.slice(0, 40));
  });

  it.each([undefined, 'D:\\Restored', '/var/restore'])('accepts %j', (targetPath) => {
    expect(schema.safeParse({ ...base, ...(targetPath ? { targetPath } : {}) }).success).toBe(true);
  });

  // #12671: the cases shared with the backup helper's tests. The tool can
  // never confirm, so every target any kind of device would need
  // confirmation for is refused; no ordinary folder is refused as a root. What
  // only macOS reads as a root is left to the handler, which knows the device (#12747).
  const vectors: Array<{ target: string; expect: Record<string, string> }> = JSON.parse(
    readFileSync(join(__dirname, '../../../../packages/shared/src/fixtures/restore-target-root-vectors.json'), 'utf8'),
  ).cases;

  const macOnly = (v: { expect: Record<string, string> }) =>
    v.expect.windows === 'not-root' && v.expect.posix === 'not-root' && v.expect.darwin !== 'not-root';
  it('leaves the macOS-only cases to the handler', () => {
    const cases = vectors.filter(macOnly);
    expect(cases.length).toBeGreaterThan(5);
    for (const { target } of cases) {
      const issues = JSON.stringify(schema.safeParse({ ...base, targetPath: target }).error?.issues ?? []);
      expect(issues, target).not.toContain(VOLUME_ROOT_TARGET_REFUSAL.slice(0, 40));
    }
  });

  it.each(vectors.filter((v) => !macOnly(v) && Object.values(v.expect).some((c) => c !== 'not-root')).map((v) => v.target))(
    'refuses shared case %j',
    (targetPath) => {
      const result = schema.safeParse({ ...base, targetPath });
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain(VOLUME_ROOT_TARGET_REFUSAL.slice(0, 40));
    },
  );

  it.each(vectors.filter((v) => Object.values(v.expect).every((c) => c === 'not-root')).map((v) => v.target))(
    'does not refuse shared folder case %j as a root',
    (targetPath) => {
      const result = schema.safeParse({ ...base, targetPath });
      expect(JSON.stringify(result.error?.issues ?? [])).not.toContain(VOLUME_ROOT_TARGET_REFUSAL.slice(0, 40));
    },
  );

  it('bounds targetPath at the schema (#12654)', () => {
    expect(schema.safeParse({ ...base, targetPath: `D:\\${'a'.repeat(4096 - 3)}` }).success).toBe(true);
    expect(schema.safeParse({ ...base, targetPath: `D:\\${'a'.repeat(4096)}` }).success).toBe(false);
    expect(schema.safeParse({ ...base, targetPath: `C:\\${' '.repeat(200_000)}x` }).success).toBe(false);
  });
});
