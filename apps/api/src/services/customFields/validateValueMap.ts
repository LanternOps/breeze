import { loadVisibleCustomFieldDefinitions, type CustomFieldValueWrite } from './queries';
import { validateCustomFieldValue, type CustomFieldValueRejection } from './validateValue';

export type CustomFieldMapRejection = {
  fieldKey: string;
  reason: CustomFieldValueRejection | 'unknown_field' | 'not_applicable_to_device';
};

export type CustomFieldMapResult =
  | {
      ok: true;
      /**
       * Coerced values keyed by `field_key`. Still the shape every caller uses
       * to echo the request back and to name `changedFields` in the audit.
       */
      values: Record<string, string | number | boolean | null>;
      /**
       * The same values resolved against their matched definition, ready for
       * `persistDeviceCustomFieldValues` (#3257 W05). Carried here rather than
       * re-looked-up per caller: this function already holds the matched
       * `VisibleCustomFieldDefinition`, and a second lookup would open a second
       * system DB context per PATCH.
       */
      writes: CustomFieldValueWrite[];
    }
  | { ok: false; rejected: CustomFieldMapRejection[] };

export const INVALID_CUSTOM_FIELD_VALUE_MESSAGE =
  'One or more custom field values are invalid for their definition';

/**
 * Validate and coerce a whole custom-field map for ONE device, against the
 * bounded (org + partner-wide) set of visible definitions.
 *
 * All-or-nothing by design: shared by both `PATCH /devices/:id/custom-fields`
 * and `PATCH /devices/:id`. A single PATCH is one operator action, not a bulk
 * load — the importer (#3257) applies partially instead, because a 30-column
 * row IS a bulk load.
 *
 * `deviceOsType` mirrors the `not_applicable_to_device` gate scriptWriteBack.ts
 * already applies for a definition scoped to specific `deviceTypes` — a null
 * (unknown) osType is treated as non-matching, same as scriptWriteBack.
 *
 * `storedValues` is the device's `custom_fields` projection: a value sent back
 * unchanged stays valid when its definition has become stricter.
 */
export async function validateCustomFieldMap(
  orgId: string,
  deviceOsType: string | null,
  updates: Record<string, unknown>,
  storedValues?: unknown,
): Promise<CustomFieldMapResult> {
  const definitions = await loadVisibleCustomFieldDefinitions(orgId);
  const byKey = new Map(definitions.map((d) => [d.fieldKey, d]));
  const stored = (storedValues !== null && typeof storedValues === 'object' ? storedValues : {}) as Record<string, unknown>;
  const rejected: CustomFieldMapRejection[] = [];
  const values: Record<string, string | number | boolean | null> = {};
  const writes: CustomFieldValueWrite[] = [];

  for (const [fieldKey, raw] of Object.entries(updates)) {
    const definition = byKey.get(fieldKey);
    if (!definition) {
      rejected.push({ fieldKey, reason: 'unknown_field' });
      continue;
    }
    if (
      Array.isArray(definition.deviceTypes) &&
      definition.deviceTypes.length > 0 &&
      (deviceOsType === null || !definition.deviceTypes.includes(deviceOsType))
    ) {
      rejected.push({ fieldKey, reason: 'not_applicable_to_device' });
      continue;
    }
    const result = validateCustomFieldValue(definition, raw, stored[fieldKey]);
    if (!result.ok) {
      rejected.push({ fieldKey, reason: result.reason });
      continue;
    }
    values[fieldKey] = result.value;
    writes.push({
      definitionId: definition.id,
      fieldKey,
      type: definition.type,
      value: result.value,
    });
  }

  if (rejected.length > 0) {
    return { ok: false, rejected };
  }
  return { ok: true, values, writes };
}
