/**
 * Contact-scoped custom field VALUES (#3843).
 *
 * The device axis already had a full vertical slice: definitions, a normalized
 * value table, a write path, a projection trigger and a UI. The contact and org
 * axes got their tables in 2027-02-28-220001-contacts-rich-fields.sql and
 * 2027-03-03-120300-cipp-import-domains-org-fields.sql, and were registered for
 * cascade, merge and export — but nothing read or wrote them. This module is the
 * contact half of that missing slice.
 *
 * Two differences from the device axis are deliberate and load-bearing:
 *
 *  - `contact_custom_field_values` carries ONE `value` text column, not the
 *    device table's four typed columns plus `definition_id` plus `source`. So a
 *    value is coerced by `validateCustomFieldValue` exactly as a device value
 *    is, then stored as its string form. A cleared field stores NULL, which is
 *    distinguishable from an absent row.
 *  - There is no `definition_id`, so the upsert target is (contact_id,
 *    field_key) — the unique index `contact_custom_field_values_contact_def_uq`.
 *    A definition renamed or retyped keeps its values; a definition DELETED
 *    leaves its values behind, which is the same behaviour the device axis has
 *    and why the list below filters by visible definitions rather than by
 *    whatever rows exist.
 *
 * Visibility follows `loadVisibleCustomFieldDefinitions` (#5199): an org-owned
 * definition, or a partner-wide one under this org's partner. That query runs in
 * the CALLER's DB context, so RLS is the tenant boundary and this predicate is
 * defence in depth. Do not call it without a context.
 */

import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { db } from '../../db';
import {
  contactCustomFieldValues,
  customFieldDefinitions,
  organizations,
} from '../../db/schema';
import { validateCustomFieldValue, type CustomFieldValidationTarget } from '../customFields/validateValue';

/** A contact-scope definition the org can see. */
export interface ContactCustomFieldDefinition {
  id: string;
  fieldKey: string;
  name: string;
  type: CustomFieldValidationTarget['type'];
  options: unknown;
  required: boolean;
}

/** One value as it goes out on the wire: the label the UI shows, and the value. */
export interface ContactCustomFieldValue {
  fieldKey: string;
  label: string;
  type: ContactCustomFieldDefinition['type'];
  value: string | null;
}

/** Whatever issues the upsert: the ambient `db` proxy, or a transaction handle. */
export type ContactCustomFieldExecutor = Pick<typeof db, 'insert' | 'delete'>;

/**
 * Contact-scope definitions visible to `orgId`, in the alphabetical order the
 * definitions page already uses (#7572), so a list renders in a stable order
 * without the caller re-sorting.
 */
export async function loadContactCustomFieldDefinitions(
  orgId: string,
): Promise<ContactCustomFieldDefinition[]> {
  const [org] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);

  const ownerCondition = org?.partnerId
    ? or(
        eq(customFieldDefinitions.orgId, orgId),
        and(
          isNull(customFieldDefinitions.orgId),
          eq(customFieldDefinitions.partnerId, org.partnerId),
        ),
      )
    : eq(customFieldDefinitions.orgId, orgId);

  const rows = await db
    .select({
      id: customFieldDefinitions.id,
      fieldKey: customFieldDefinitions.fieldKey,
      name: customFieldDefinitions.name,
      type: customFieldDefinitions.type,
      options: customFieldDefinitions.options,
      required: customFieldDefinitions.required,
    })
    .from(customFieldDefinitions)
    .where(and(ownerCondition, eq(customFieldDefinitions.scope, 'contact')));

  return rows
    .map((row) => ({
      id: row.id,
      fieldKey: row.fieldKey,
      name: row.name,
      type: row.type,
      options: row.options,
      required: row.required,
    }))
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) ||
        a.fieldKey.localeCompare(b.fieldKey),
    );
}

/** Stored values for a page of contacts, keyed by contact id. */
export async function loadContactCustomFieldValues(
  orgId: string,
  contactIds: string[],
): Promise<Map<string, Map<string, string | null>>> {
  const byContact = new Map<string, Map<string, string | null>>();
  if (contactIds.length === 0) return byContact;

  const rows = await db
    .select({
      contactId: contactCustomFieldValues.contactId,
      fieldKey: contactCustomFieldValues.fieldKey,
      value: contactCustomFieldValues.value,
    })
    .from(contactCustomFieldValues)
    .where(
      and(
        eq(contactCustomFieldValues.orgId, orgId),
        inArray(contactCustomFieldValues.contactId, contactIds),
      ),
    );

  for (const row of rows) {
    let bucket = byContact.get(row.contactId);
    if (!bucket) {
      bucket = new Map();
      byContact.set(row.contactId, bucket);
    }
    bucket.set(row.fieldKey, row.value);
  }
  return byContact;
}

/**
 * Attach `customFields` to each contact row: every visible definition, in
 * definition order, with its stored value or null.
 *
 * A definition with no stored row comes back as `value: null` rather than being
 * omitted, so the UI can render an empty editor for it instead of having to
 * know which fields exist. A stored row whose definition has since been deleted
 * is DROPPED, for the same reason the device axis drops it: a value with no
 * definition has no label, no type and no editor.
 */
export function attachContactCustomFields<T extends { id: string }>(
  rows: T[],
  definitions: ContactCustomFieldDefinition[],
  valuesByContact: Map<string, Map<string, string | null>>,
): Array<T & { customFields: ContactCustomFieldValue[] }> {
  return rows.map((row) => {
    const stored = valuesByContact.get(row.id);
    return {
      ...row,
      customFields: definitions.map((definition) => ({
        fieldKey: definition.fieldKey,
        label: definition.name,
        type: definition.type,
        value: stored?.get(definition.fieldKey) ?? null,
      })),
    };
  });
}

/** A rejected write, so the route can answer 400 rather than 500. */
export class ContactCustomFieldError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly fieldKey?: string,
  ) {
    super(message);
    this.name = 'ContactCustomFieldError';
  }
}

const REASON_MESSAGE: Record<string, string> = {
  invalid_type: 'is not a valid value for this field',
  out_of_range: 'is outside the allowed range',
  not_a_choice: 'is not one of the allowed choices',
  too_long: 'is too long',
  too_short: 'is too short',
  pattern_mismatch: 'does not match the required pattern',
  required: 'is required',
  invalid_date: 'is not a valid date',
};

/**
 * Upsert one contact's custom-field values.
 *
 * `fields` is the whole intended set of keys the caller touched: a key present
 * with a null or empty value CLEARS that field (deleting the row), and a key
 * absent leaves the stored value alone. An unknown `fieldKey` — one with no
 * visible contact-scope definition — is refused rather than stored, because a
 * value nothing can label or type is dead weight that would resurface the moment
 * someone guesses the same key.
 *
 * Runs in the caller's DB context; wrap in `withDbTransaction` when the caller
 * needs the write to roll back with the rest of the request.
 */
export async function writeContactCustomFields(
  executor: ContactCustomFieldExecutor,
  orgId: string,
  contactId: string,
  fields: Array<{ fieldKey: string; value?: unknown }>,
): Promise<string[]> {
  if (fields.length === 0) return [];

  const definitions = await loadContactCustomFieldDefinitions(orgId);
  const byKey = new Map(definitions.map((definition) => [definition.fieldKey, definition]));

  const changed: string[] = [];
  for (const entry of fields) {
    const definition = byKey.get(entry.fieldKey);
    if (!definition) {
      throw new ContactCustomFieldError(
        `Unknown custom field '${entry.fieldKey}'`,
        'unknown_field',
        entry.fieldKey,
      );
    }

    const result = validateCustomFieldValue(definition, entry.value);
    if (!result.ok) {
      throw new ContactCustomFieldError(
        `${definition.name} ${REASON_MESSAGE[result.reason] ?? 'is not valid'}`,
        result.reason,
        entry.fieldKey,
      );
    }

    // null and '' are both the caller clearing the field; the column stores
    // NULL either way, so the row goes away rather than holding an empty
    // string that would read back as a value.
    if (result.value === null || result.value === '') {
      await executor
        .delete(contactCustomFieldValues)
        .where(
          and(
            eq(contactCustomFieldValues.orgId, orgId),
            eq(contactCustomFieldValues.contactId, contactId),
            eq(contactCustomFieldValues.fieldKey, entry.fieldKey),
          ),
        );
    } else {
      await executor
        .insert(contactCustomFieldValues)
        .values({
          orgId,
          contactId,
          fieldKey: entry.fieldKey,
          value: String(result.value),
        })
        .onConflictDoUpdate({
          target: [contactCustomFieldValues.contactId, contactCustomFieldValues.fieldKey],
          set: { value: String(result.value), updatedAt: new Date() },
        });
    }
    changed.push(entry.fieldKey);
  }
  return changed;
}