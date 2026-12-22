/**
 * The sections of `organizations.settings` that the organization settings page
 * edits through PATCH /orgs/organizations/:id/settings/:section. Sections with
 * a route of their own (flows, logForwarding, mtls, helper, connectionHealth)
 * and engine-owned keys are deliberately not in the list.
 */
export const ORG_SETTINGS_SECTIONS = [
  'security', 'notifications', 'defaults', 'aiApprovals', 'ml', 'branding',
] as const;
export type OrgSettingsSection = (typeof ORG_SETTINGS_SECTIONS)[number];

export function isOrgSettingsSection(value: string): value is OrgSettingsSection {
  return (ORG_SETTINGS_SECTIONS as readonly string[]).includes(value);
}

export type SettingsRecord = Record<string, unknown>;

export function isSettingsRecord(value: unknown): value is SettingsRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * JSON merge patch on one section: a named field replaces the stored one, a
 * block merges field by field, a list is replaced whole and `null` removes.
 * A block that ends up empty is not kept, so "inherit" leaves nothing behind;
 * `undefined` says that nothing of the section is left.
 */
export function mergeSettingsPatch(stored: unknown, patch: SettingsRecord): SettingsRecord | undefined {
  // A Map and fromEntries: an own `__proto__` key stays a plain key.
  const next = new Map<string, unknown>(isSettingsRecord(stored) ? Object.entries(stored) : []);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const merged = value === null
      ? undefined
      : isSettingsRecord(value) ? mergeSettingsPatch(next.get(key), value) : value;
    if (merged === undefined) next.delete(key);
    else next.set(key, merged);
  }
  return next.size === 0 ? undefined : Object.fromEntries(next);
}
