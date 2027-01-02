import { useCallback, useEffect, useState } from 'react';
import { useHashParam } from '@/lib/useHashParam';
import { useLinkNotFound } from './LinkNotFound';

/**
 * The form of one record of a list. The record is named in the address, so a
 * reload opens its form again; the form of a new one is not, nor is what was
 * typed. An open form keeps the record it was opened with.
 */
export function useFormInAddress<T extends { id: string }>(key: string, { records, listed, mayEdit }: {
  records: readonly T[];
  /** The records on screen were read, and no read of them runs or failed. */
  listed: boolean;
  mayEdit: boolean;
}) {
  const [id, setId] = useHashParam(key);
  const [form, setForm] = useState<{ record: T | null } | null>(null);
  const linked = mayEdit ? records.find((record) => record.id === id) : undefined;
  useEffect(() => {
    if (linked) setForm((open) => open ?? { record: linked });
  }, [linked]);
  const openForm = useCallback((record: T | null) => {
    setForm({ record });
    setId(record?.id ?? '');
  }, [setId]);
  const closeForm = useCallback(() => {
    setForm(null);
    setId('');
  }, [setId]);
  const clear = useCallback(() => setId(''), [setId]);
  const [notFound, dismissNotFound] = useLinkNotFound({
    id: mayEdit ? id : '', found: form !== null || linked !== undefined, listed, clear,
  });
  return { form, openForm, closeForm, notFound, dismissNotFound };
}
