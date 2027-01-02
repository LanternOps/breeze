import { useCallback, useState } from 'react';

/**
 * Which fields of a card hold text that only the page has. For fields that compare their
 * value with the server's: between a save that went well and the read after it the two
 * still differ, and nothing is unsaved.
 *
 * `hold` as the person types, `release` as the save starts, and `refuse` when it failed or
 * was not sent because of what stands in the field. A field is unsaved while it is held
 * AND differs (the person can type the old value back in); typing more in a refused field
 * leaves it refused until a save starts.
 */
export function useHeldEdits() {
  const [fields, setFields] = useState<Readonly<Record<string, 'typed' | 'refused'>>>({});
  const hold = useCallback((field: string) => setFields((s) => (field in s ? s : { ...s, [field]: 'typed' })), []);
  const refuse = useCallback((field: string) => setFields((s) => (s[field] === 'refused' ? s : { ...s, [field]: 'refused' })), []);
  const release = useCallback((field: string) => setFields((s) => {
    if (!(field in s)) return s;
    const { [field]: _released, ...rest } = s;
    return rest;
  }), []);
  const isHeld = (field: string) => field in fields;
  const isRefused = (field: string) => fields[field] === 'refused';
  return { hold, refuse, release, isHeld, isRefused };
}
