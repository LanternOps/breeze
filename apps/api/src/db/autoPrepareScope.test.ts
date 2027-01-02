import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// #13913: which pools automatic statement preparation reaches.
//
// IN: the request pool in db/index.ts — the one drizzle instance given the
// admission callback. Root, system and read-only contexts, every transaction
// and savepoint, and the worker process (which imports the same module) all
// run on it.
// OUT, by construction:
//   - the audit-admin pool (db/auditAdminPool.ts): its own drizzle instance,
//     created without the callback (asserted at runtime below);
//   - the migration client (db/autoMigrate.ts), ensureAppRole, the extension
//     migrator's reserved connection (extensions/builtinExtensions.ts ->
//     extensions/migrator.ts) and every other raw `postgres()` client: they are
//     not drizzle sessions, so nothing ever consults the callback for them.
// The source scan pins that shape so a new drizzle instance or a second
// installer is a deliberate change.

const SRC = path.resolve(__dirname, '..');

function productionSources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      productionSources(full, out);
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

const rel = (file: string) => path.relative(SRC, file).split(path.sep).join('/');

describe('automatic preparation scope (#13913)', () => {
  const files = productionSources(SRC).map((file) => ({ file: rel(file), text: readFileSync(file, 'utf8') }));

  it('only db/index.ts creates drizzle instances with the callback, and only two drizzle instances exist', () => {
    const drizzleCalls = files.filter(({ text }) => /\bdrizzle\(/.test(text.replace(/\/\/.*$/gm, ''))).map((f) => f.file);
    expect(drizzleCalls.sort()).toEqual(['db/auditAdminPool.ts', 'db/index.ts']);
    const installers = files.filter(({ text }) => text.includes('installProcessAutoPrepareAdmission(')).map((f) => f.file);
    expect(installers.sort()).toEqual(['db/autoPrepare.ts', 'db/index.ts']);
    const passesCallback = files.filter(({ text }) => /\bautoPrepare:\s*\S/.test(text)).map((f) => f.file);
    expect(passesCallback).toEqual(['db/index.ts']);
  });

  it('counting starts only in the API and worker boot sequences', () => {
    const starters = files
      .filter(({ text }) => /startAutoPrepareCounting\(/.test(text.replace(/\/\/.*$/gm, '')))
      .map((f) => f.file)
      .filter((f) => f !== 'db/autoPrepare.ts');
    expect(starters.sort()).toEqual(['index.ts', 'worker.ts']);
  });

  describe('the audit-admin pool never gets the callback', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.resetModules();
    });

    it('with DB_AUTO_PREPARE=on its drizzle session has no autoPrepare option', async () => {
      vi.stubEnv('DB_AUTO_PREPARE', 'on');
      vi.stubEnv('AUDIT_ADMIN_DATABASE_URL', 'postgres://audit:x@127.0.0.1:1/none');
      vi.resetModules();
      const { getAuditAdminDb, closeAuditAdminPool } = await import('./auditAdminPool');
      const auditDb = getAuditAdminDb() as unknown as { session: { options: Record<string, unknown> } };
      expect(auditDb.session.options).not.toHaveProperty('autoPrepare', expect.anything());
      expect(auditDb.session.options.autoPrepare).toBeUndefined();
      await closeAuditAdminPool();
    });
  });
});
