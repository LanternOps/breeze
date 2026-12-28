import { AI_AGENT_TOOL_ALLOWLIST_MAX, type AgentToolCatalogDto, type AgentToolOperationDto } from '@breeze/shared';

/**
 * #13113 / #13237 — a catalog with MORE in-ceiling mutating operations than the
 * allowlist bound, built from `AI_AGENT_TOOL_ALLOWLIST_MAX` so the fixture
 * follows the constant. Five capabilities of `MAX / 4` mutating operations
 * each, plus a read-only operation per tool that must never count: ticking the
 * first four capabilities reaches exactly the bound, the fifth would pass it.
 */
export const CAP_FIXTURE_CAPABILITIES = ['cap_a', 'cap_b', 'cap_c', 'cap_d', 'cap_e'] as const;
export type CapFixtureCapability = (typeof CAP_FIXTURE_CAPABILITIES)[number];

if (!Number.isInteger(AI_AGENT_TOOL_ALLOWLIST_MAX / 4)) {
  throw new Error(
    `allowlistCap.fixtures: AI_AGENT_TOOL_ALLOWLIST_MAX (${AI_AGENT_TOOL_ALLOWLIST_MAX}) must divide by 4 so four capabilities reach the bound exactly`,
  );
}
export const CAP_FIXTURE_OPS_PER_CAPABILITY = AI_AGENT_TOOL_ALLOWLIST_MAX / 4;

export function capFixtureOpKey(capability: string, index: number): string {
  return `tool_${capability}:op_${index}`;
}

/** Every mutating operation key of one capability, in catalog order. */
export function capFixtureKeys(capability: string): string[] {
  return Array.from({ length: CAP_FIXTURE_OPS_PER_CAPABILITY }, (_, i) => capFixtureOpKey(capability, i));
}

/**
 * `tones` overrides a capability's tone (default `standard`), so a test can
 * make one of them high-impact without hard-coding which one the picker asks
 * about: the picker reads `tone` from the catalog.
 */
export function buildCapFixtureCatalog(
  tones: Partial<Record<CapFixtureCapability, 'standard' | 'high'>> = {},
): AgentToolCatalogDto {
  return {
    capabilities: CAP_FIXTURE_CAPABILITIES.map((id) => ({ id, tone: tones[id] ?? ('standard' as const) })),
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
    // Every capability is a preset capability for triage, so all five render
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
