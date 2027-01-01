import { useCallback, useState } from 'react';

/**
 * Which fields of a card hold text that only the page has. For fields that compare their
 * value with the server's: between a save that went well and the read after it the two
 * still differ, and nothing is unsaved.
 *
 * `hold` as the person types, `release` as the save starts, and `hold` again when it
 * failed or was not sent because of what stands in the field. A field is unsaved while it
 * is held AND differs (the person can type the old value back in).
 */
export function useHeldEdits() {
  const [fields, setFields] = useState<readonly string[]>([]);
  const hold = useCallback((field: string) => setFields((s) => (s.includes(field) ? s : [...s, field])), []);
  const release = useCallback((field: string) => setFields((s) => (s.includes(field) ? s.filter((f) => f !== field) : s)), []);
  const isHeld = (field: string) => fields.includes(field);
  return { hold, release, isHeld };
}
