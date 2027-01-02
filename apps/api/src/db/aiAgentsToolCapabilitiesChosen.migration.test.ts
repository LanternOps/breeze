import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SLUG = '-ai-agents-tool-capabilities-chosen.sql';
const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

/**
 * Agent tool grants W2 (#13236): one additive column, a picker record with no
 * effect on authority. The file is found by slug so a pre-merge rename (to
 * sort after a migration that landed first) does not break this test.
 */
describe('ai-agents-tool-capabilities-chosen migration', () => {
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(SLUG));

  it('exists exactly once under the expected slug, with a date prefix the runner applies', () => {
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d{4}-\d{2}-\d{2}-\d{6}-ai-agents-tool-capabilities-chosen\.sql$/);
  });

  it('adds the column idempotently with an empty-array default', () => {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, files[0]!), 'utf8');
    expect(sql).toContain(
      "ALTER TABLE ai_agents ADD COLUMN IF NOT EXISTS tool_capabilities_chosen text[] NOT NULL DEFAULT '{}';",
    );
    expect(sql).toMatch(/COMMENT ON COLUMN ai_agents\.tool_capabilities_chosen IS/);
  });

  it('is DDL only: no inner transaction and no row writes', () => {
    const code = fs.readFileSync(path.join(MIGRATIONS_DIR, files[0]!), 'utf8').replace(/--.*$/gm, '');
    expect(code).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
    expect(code).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE)\b/i);
  });
});
