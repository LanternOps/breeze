import { sql } from 'drizzle-orm';
import { db } from '../db';

/**
 * CIPP user fields that have no native Contacts column, stored as
 * contact custom fields. Field definitions are org-scoped, created
 * idempotently on first sync for an org.
 */
export const CIPP_USER_CUSTOM_FIELDS: { key: string; label: string; type: 'text' | 'boolean' }[] = [
  { key: 'cipp_user_id', label: 'CIPP User ID', type: 'text' },
  { key: 'cipp_user_type', label: 'CIPP User Type', type: 'text' },
  { key: 'cipp_usage_location', label: 'Usage Location', type: 'text' },
  { key: 'cipp_licenses', label: 'Assigned Licenses', type: 'text' },
  { key: 'cipp_mfa_enabled', label: 'MFA Enabled', type: 'boolean' },
  { key: 'cipp_is_admin', label: 'CIPP Admin', type: 'boolean' },
];

export async function ensureCippCustomFields(orgId: string): Promise<void> {
  for (const field of CIPP_USER_CUSTOM_FIELDS) {
    await db.execute(sql`INSERT INTO custom_field_definitions
        (org_id, scope, field_key, label, field_type, is_active, created_at, updated_at)
      VALUES (${orgId}, 'contact', ${field.key}, ${field.label}, ${field.type}, true, now(), now())
      ON CONFLICT (org_id, scope, field_key) DO NOTHING`);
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
