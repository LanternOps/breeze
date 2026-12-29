import { describe, expect, it } from 'vitest';
import { getTableColumns } from 'drizzle-orm';
import { aiAgents } from '../db/schema';
import { getTenantExportPolicyRegistry } from './tenantExportPolicyRegistry';

/**
 * Agent tool grants W2 (#13236): `ai_agents.tool_capabilities_chosen` is a new
 * column on an org-cascade table, so it needs an export classification. It is
 * `text[]`, outside the json/jsonb/bytea types the registry forces into the
 * open-container bucket, and the live-schema check only asserts that a column
 * is classified, not how. This asserts the decision itself: `excludedOpen`,
 * the same bucket as `tool_allowlist`, so agent policy configuration stays
 * together. Without it, classifying the column `included` would pass every
 * other suite.
 */
describe('ai_agents.tool_capabilities_chosen export classification', () => {
  it('maps the Drizzle property to the SQL column, NOT NULL', () => {
    const columns = getTableColumns(aiAgents) as Record<string, { name: string; notNull: boolean }>;
    expect(columns.toolCapabilitiesChosen?.name).toBe('tool_capabilities_chosen');
    expect(columns.toolCapabilitiesChosen?.notNull).toBe(true);
  });

  it('is excludedOpen, exactly like tool_allowlist', () => {
    const cols = getTenantExportPolicyRegistry().ai_agents?.columns;
    const decision = cols?.tool_capabilities_chosen;
    expect(decision?.decision).toBe('exclude');
    expect(decision?.openContainerReviewed).toBe(true);
    // Same object as the tool_allowlist decision (EXCLUDED_OPEN), not the
    // sensitive-material bucket that shares `decision: 'exclude'`.
    expect(decision).toEqual(cols?.tool_allowlist);
    expect(decision?.rationale).toMatch(/^Open-ended container content/);
  });
});
