/**
 * Org-scoped custom field VALUES (#3843, org half).
 *
 * The device axis had the full vertical slice; the contact and org axes got
 * their tables in 2027-02-28-220001-contacts-rich-fields.sql and
 * 2027-03-03-120300-cipp-import-domains-org-fields.sql and were registered for
 * cascade, merge and export — but nothing read or wrote them. This is the org
 * half of that missing slice, mirroring services/contacts/customFields.ts.
 *
 * `org_custom_field_values` carries ONE `value` text column and no
 * `definition_id`, so a value is coerced by `validateCustomFieldValue` and
 * stored as its string form, and the upsert target is (org_id, field_key) — the
 * unique index `org_custom_field_values_org_def_uq`. A cleared field stores
 * NULL, which is distinguishable from an absent row.
 *
 * Visibility follows `loadVisibleCustomFieldDefinitions` (#5199): an
 * org-owned definition, or a partner-wide one under this org's partner. That
 * query runs in the CALLER's DB context, so RLS is the tenant boundary and this
 * predicate is defence in depth.
 */

import { and, eq, isNull, or } from 'drizzle-orm';
import { db } from '../../db';
import {
  customFieldDefinitions,
  orgCustomFieldValues,
  organizations,
} from '../../db/schema';
import { validateCustomFieldValue, type CustomFieldValidationTarget } from './validateValue';

/** An org-scope definition the org can see. */
export interface OrgCustomFieldDefinition {
  id: string;
  fieldKey: string;
  name: string;
  type: CustomFieldValidationTarget['type'];
  options: unknown;
  required: boolean;
}

/** One value as it goes out on the wire: the label the UI shows, and the value. */
export interface OrgCustomFieldValue {
  fieldKey: string;
  label: string;
  type: OrgCustomFieldDefinition['type'];
  value: string | null;
}

/** Whatever issues the upsert: the ambient `db` proxy, or a transaction handle. */
export type OrgCustomFieldExecutor = Pick<typeof db, 'insert' | 'delete'>;

/**
 * Org-scope definitions visible to `orgId`, alphabetically — the same stable
 * order the definitions page uses (#7572), so a detail row renders without the
 * caller re-sorting.
 */
export async function loadOrgCustomFieldDefinitions(
  orgId: string,
): Promise<OrgCustomFieldDefinition[]> {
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
    .where(and(ownerCondition, eq(customFieldDefinitions.scope, 'org')));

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

/** Stored values for one org, keyed by field key. */
export async function loadOrgCustomFieldValues(
  orgId: string,
): Promise<Map<string, string | null>> {
  const rows = await db
    .select({
      fieldKey: orgCustomFieldValues.fieldKey,
      value: orgCustomFieldValues.value,
    })
    .from(orgCustomFieldValues)
    .where(eq(orgCustomFieldValues.orgId, orgId));

  const byKey = new Map<string, string | null>();
  for (const row of rows) byKey.set(row.fieldKey, row.value);
  return byKey;
}

/**
 * The org's custom fields: every visible definition, in definition order, with
 * its stored value or null.
 *
 * A definition with no stored row comes back as `value: null` rather than being
 * omitted, so the UI can render an empty editor for it. A stored row whose
 * definition has since been deleted is DROPPED — a value with no definition has
 * no label, no type and no editor.
 */
export async function loadOrgCustomFields(
  orgId: string,
): Promise<OrgCustomFieldValue[]> {
  const [definitions, values] = await Promise.all([
    loadOrgCustomFieldDefinitions(orgId),
    loadOrgCustomFieldValues(orgId),
  ]);
  return definitions.map((definition) => ({
    fieldKey: definition.fieldKey,
    label: definition.name,
    type: definition.type,
    value: values.get(definition.fieldKey) ?? null,
  }));
}

/** A rejected write, so the route can answer 400 rather than 500. */
export class OrgCustomFieldError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly fieldKey?: string,
  ) {
    super(message);
    this.name = 'OrgCustomFieldError';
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
 * Upsert one org's custom-field values.
 *
 * `fields` is the whole intended set of keys the caller touched: a key present
 * with a null or empty value CLEARS that field (deleting the row), and a key
 * absent leaves the stored value alone. An unknown `fieldKey` — one with no
 * visible org-scope definition — is refused rather than stored, because a value
 * nothing can label or type is dead weight that would resurface the moment
 * someone guesses the same key.
 *
 * Runs in the caller's DB context; wrap in `withDbTransaction` when the caller
 * needs the write to roll back with the rest of the request.
 */
export async function writeOrgCustomFields(
  executor: OrgCustomFieldExecutor,
  orgId: string,
  fields: Array<{ fieldKey: string; value: unknown }>,
): Promise<string[]> {
  if (fields.length === 0) return [];

  const definitions = await loadOrgCustomFieldDefinitions(orgId);
  const byKey = new Map(definitions.map((definition) => [definition.fieldKey, definition]));

  const changed: string[] = [];
  for (const entry of fields) {
    const definition = byKey.get(entry.fieldKey);
    if (!definition) {
      throw new OrgCustomFieldError(
        `Unknown custom field '${entry.fieldKey}'`,
        'unknown_field',
        entry.fieldKey,
      );
    }

    const result = validateCustomFieldValue(definition, entry.value);
    if (!result.ok) {
      throw new OrgCustomFieldError(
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
        .delete(orgCustomFieldValues)
        .where(
          and(
            eq(orgCustomFieldValues.orgId, orgId),
            eq(orgCustomFieldValues.fieldKey, entry.fieldKey),
          ),
        );
    } else {
      await executor
        .insert(orgCustomFieldValues)
        .values({
          orgId,
          fieldKey: entry.fieldKey,
          value: String(result.value),
        })
        .onConflictDoUpdate({
          target: [orgCustomFieldValues.orgId, orgCustomFieldValues.fieldKey],
          set: { value: String(result.value), updatedAt: new Date() },
        });
    }
    changed.push(entry.fieldKey);
  }
  return changed;
}