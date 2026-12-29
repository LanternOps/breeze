import { sql } from 'drizzle-orm';
import { db } from '../db';

/**
 * CIPP user fields that have no native Contacts column, stored as
 * contact custom fields. Field definitions are partner-wide (one set per
 * partner), created idempotently on first sync.
 */
export const CIPP_USER_CUSTOM_FIELDS: { key: string; label: string; type: 'text' | 'boolean' }[] = [
  { key: 'cipp_user_id', label: 'CIPP User ID', type: 'text' },
  { key: 'cipp_user_type', label: 'CIPP User Type', type: 'text' },
  { key: 'cipp_usage_location', label: 'Usage Location', type: 'text' },
  { key: 'cipp_licenses', label: 'Assigned Licenses', type: 'text' },
  { key: 'cipp_mfa_enabled', label: 'MFA Enabled', type: 'boolean' },
  { key: 'cipp_is_admin', label: 'CIPP Admin', type: 'boolean' },
];

export async function ensureCippCustomFields(partnerId: string): Promise<void> {
  for (const field of CIPP_USER_CUSTOM_FIELDS) {
    await db.execute(sql`INSERT INTO custom_field_definitions
        (partner_id, org_id, scope, field_key, name, type, created_at, updated_at)
      VALUES (${partnerId}, NULL, 'contact', ${field.key}, ${field.label}, ${field.type}, now(), now())
      ON CONFLICT (partner_id, field_key) WHERE partner_id IS NOT NULL DO NOTHING`);
  }
}

export async function setCippCustomFieldValue(
  orgId: string,
  contactId: string,
  fieldKey: string,
  value: string | boolean | null,
): Promise<void> {
  if (value === null || value === undefined) return;
  const textValue = typeof value === 'boolean' ? String(value) : value;
  await db.execute(sql`INSERT INTO contact_custom_field_values
      (org_id, contact_id, field_key, value, updated_at)
    VALUES (${orgId}, ${contactId}, ${fieldKey}, ${textValue}, now())
    ON CONFLICT (contact_id, field_key)
    DO UPDATE SET value = EXCLUDED.value, updated_at = now()`);
}

/**
 * CIPP tenant facts (from ListTenants) stored as org custom fields, populated
 * for the org mapped to each CIPP tenant on every sync. Field definitions are
 * partner-wide (one set per partner), created idempotently on first sync.
 */
export const CIPP_ORG_CUSTOM_FIELDS: { key: string; label: string; type: 'text' | 'boolean' }[] = [
  { key: 'cipp_customer_id', label: 'CIPP Customer ID', type: 'text' },
  { key: 'cipp_delegated_privilege_status', label: 'Delegated Privilege Status', type: 'text' },
  { key: 'cipp_excluded', label: 'Tenant Excluded', type: 'boolean' },
  { key: 'cipp_initial_domain', label: 'Initial Domain', type: 'text' },
  { key: 'cipp_partner_assignment_mode', label: 'Partner Assignment Mode', type: 'text' },
  { key: 'cipp_relationship_count', label: 'Partner Relationship Count', type: 'text' },
  { key: 'cipp_relationship_end', label: 'Relationship End', type: 'text' },
  { key: 'cipp_known_partners', label: 'Known Partners', type: 'text' },
  { key: 'cipp_last_refresh', label: 'Last Refresh', type: 'text' },
];

export async function ensureCippOrgCustomFields(partnerId: string): Promise<void> {
  for (const field of CIPP_ORG_CUSTOM_FIELDS) {
    await db.execute(sql`INSERT INTO custom_field_definitions
        (partner_id, org_id, scope, field_key, name, type, created_at, updated_at)
      VALUES (${partnerId}, NULL, 'org', ${field.key}, ${field.label}, ${field.type}, now(), now())
      ON CONFLICT (partner_id, field_key) WHERE partner_id IS NOT NULL DO NOTHING`);
  }
}

export async function setCippOrgCustomFieldValue(
  orgId: string,
  fieldKey: string,
  value: string | boolean | null,
): Promise<void> {
  if (value === null || value === undefined) return;
  const textValue = typeof value === 'boolean' ? String(value) : value;
  await db.execute(sql`INSERT INTO org_custom_field_values
      (org_id, field_key, value, updated_at)
    VALUES (${orgId}, ${fieldKey}, ${textValue}, now())
    ON CONFLICT (org_id, field_key)
    DO UPDATE SET value = EXCLUDED.value, updated_at = now()`);
}
