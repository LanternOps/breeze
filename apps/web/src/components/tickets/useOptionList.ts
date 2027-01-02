import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';

export interface OptionList<T> {
  /** null until it is read, and for a person who may not read it. */
  rows: T[] | null;
  /** Given while the last read counts as failed (`ReadFailedLine`): reads again. */
  readAgain?: () => Promise<void>;
}

/**
 * The choices of a ticket's field, read once: the people or the categories. A null
 * path reads nothing. A refusal is no failure: the field is then text for this person.
 */
export function useOptionList<T extends { id: string }>(path: string | null): OptionList<T> {
  const [rows, setRows] = useState<T[] | null>(null);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);
  const read = useCallback(async () => {
    const mine = ++seq.current;
    if (path === null) return;
    let next: T[] | null = null;
    let refused = false;
    try {
      const res = await fetchWithAuth(path);
      refused = [401, 403, 404].includes(res.status);
      const body: unknown = res.ok ? await res.json() : null;
      const list = Array.isArray(body) ? body : (body as { data?: unknown } | null)?.data;
      if (Array.isArray(list)) next = (list as T[]).filter((row) => row.id);
    } catch {
      // Said by the field (`readAgain`).
    }
    if (mine !== seq.current) return;
    if (next) setRows(next);
    setFailed(!next && !refused);
  }, [path]);
  useEffect(() => {
    void read();
    return () => { seq.current += 1; };
  }, [read]);
  return { rows, readAgain: failed ? read : undefined };
}
