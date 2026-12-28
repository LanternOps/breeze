/**
 * Key-id classification for stored sealed values, shared by the rotation
 * verify pass and the transient-holder report. Reads only the visible prefix
 * of each sealed value; never opens one and never returns any part of the
 * ciphertext.
 */

/** Label for an `enc:v1:` value, which carries no key id (global key). */
export const V1_KEY_LABEL = '(v1, no key id)';
/** Label for a value under the MFA column's own key (`mfa:v1:`). */
export const OWN_MFA_KEY_LABEL = '(own MFA key)';

const SEALED_TOKEN = /(?:enc:v1:|enc:v[23]:([A-Za-z0-9._-]+):|mfa:v1:)/g;

/**
 * The distinct key labels of every sealed value inside `value` (a string, or
 * any JSON shape whose string leaves may be sealed), in first-seen order.
 */
export function sealedKeyIds(value: unknown): string[] {
  const text = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
  const seen: string[] = [];
  for (const match of text.matchAll(SEALED_TOKEN)) {
    const label = match[0].startsWith('mfa:')
      ? OWN_MFA_KEY_LABEL
      : match[0].startsWith('enc:v1:')
        ? V1_KEY_LABEL
        : match[1]!;
    if (!seen.includes(label)) seen.push(label);
  }
  return seen;
}

/**
 * Whether a value under `label` still needs a key other than the active one.
 * In a column with its own key (`ownKey`), every general-key value is
 * outstanding, including one under the active key id: the column should not
 * depend on the general key at all.
 */
export function isOutstandingKeyId(label: string, activeKeyId: string, ownKeyColumn = false): boolean {
  if (label === OWN_MFA_KEY_LABEL) return false;
  if (ownKeyColumn) return true;
  return label !== activeKeyId;
}
