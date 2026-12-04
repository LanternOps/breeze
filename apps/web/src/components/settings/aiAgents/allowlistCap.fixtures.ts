import type { AgentToolCatalogDto, AgentToolOperationDto } from '@breeze/shared';

/**
 * #13113 — a catalog with MORE in-ceiling mutating operations than the
 * allowlist cap, shaped like the real one (the production catalog carries
 * several hundred). Four capabilities of 100 mutating operations each, plus a
 * read-only operation per tool that must never count: ticking the first three
 * capabilities reaches exactly 300, the fourth would pass it.
 */
export const CAP_FIXTURE_CAPABILITIES = ['cap_a', 'cap_b', 'cap_c', 'cap_d'] as const;
export const CAP_FIXTURE_OPS_PER_CAPABILITY = 100;

export function capFixtureOpKey(capability: string, index: number): string {
  return `tool_${capability}:op_${index}`;
}

/** Every mutating operation key of one capability, in catalog order. */
export function capFixtureKeys(capability: string): string[] {
  return Array.from({ length: CAP_FIXTURE_OPS_PER_CAPABILITY }, (_, i) => capFixtureOpKey(capability, i));
}

export function buildCapFixtureCatalog(): AgentToolCatalogDto {
  return {
    capabilities: CAP_FIXTURE_CAPABILITIES.map((id) => ({ id, tone: 'standard' as const })),
    tools: CAP_FIXTURE_CAPABILITIES.map((capability) => ({
      name: `tool_${capability}`,
      capability,
      tier: 3,
      readOnly: false,
      operations: [
        {
          key: `tool_${capability}:list`,
          action: 'list',
          tier: 1,
          readOnly: true,
          policyDecidable: false,
          actEligible: false,
          actRequiresAuthorizedScripts: false,
        } satisfies AgentToolOperationDto,
        ...capFixtureKeys(capability).map((key): AgentToolOperationDto => ({
          key,
          action: key.slice(key.indexOf(':') + 1),
          tier: 3,
          readOnly: false,
          policyDecidable: false,
          actEligible: false,
          actRequiresAuthorizedScripts: false,
        })),
      ],
    })),
    // Every capability is a preset capability for triage, so all four render
    // in the primary list rather than behind "More capabilities".
    presets: {
      triage: CAP_FIXTURE_CAPABILITIES.map((c) => capFixtureOpKey(c, 0)),
      patch: [],
      helpdesk: [],
      designer: [],
      research: [],
      troubleshoot: [],
    },
    unreachableTools: [],
  };
}
