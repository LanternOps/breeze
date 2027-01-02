/**
 * The string the API treats as "keep the stored secret" on write. Sending it
 * back unchanged preserves the stored value (`isMaskedSecret` in
 * `apps/api/src/services/notificationChannelSecrets.ts` accepts any run of
 * asterisks).
 */
export const MASKED_SECRET = '********';

/**
 * Turn a secret config value read from the API into a string an edit form can
 * hold and send back.
 *
 * The API never returns a stored secret. It returns a redaction marker object,
 * `{ redacted, hasSecret, masked }`, in its place. Copying that object into a
 * string form field shows "[object Object]", fails string validation on submit,
 * and can be stringified into a literal "[object Object]" that overwrites the
 * real secret (#4983). A configured secret becomes MASKED_SECRET so a save
 * leaves it untouched. An unset one becomes the empty string.
 */
export function formSecretValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object') {
    return (value as { hasSecret?: unknown }).hasSecret === true ? MASKED_SECRET : '';
  }
  return '';
}

/** Whether a value read from the API is the redaction marker object that it returns in place of a secret. */
export function isRedactedSecret(value: unknown): boolean {
  return value !== null && typeof value === 'object'
    && (value as { redacted?: unknown }).redacted === true && 'hasSecret' in value;
}

/**
 * Whether a value read from the API is the masked marker standing in for a
 * saved secret. Any run of asterisks counts, matching the API's own check, so
 * an older response's shorter marker is recognised too.
 */
export function isMaskedSecret(value: unknown): value is string {
  return typeof value === 'string' && /^\*+$/.test(value.trim());
}

/**
 * Whether a list entry read from the API is a saved secret entry. The API
 * masks each entry of a secret list (e.g. `notifications.webhooks`) as a
 * keyed marker, `********:<key>`, where the key names the stored entry
 * without revealing it. Send the entry back unchanged to keep it; leave it
 * out to remove it.
 */
export function isMaskedListEntry(value: unknown): value is string {
  return typeof value === 'string' && /^\*+(?::[0-9a-f]+)?$/.test(value.trim());
}
