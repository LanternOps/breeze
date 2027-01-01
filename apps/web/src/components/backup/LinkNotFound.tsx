import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';

/**
 * Whether the address named a record that the list does not have. The id leaves
 * the address then; what was said stays until it is closed or another record is
 * opened. `listed`: the list on screen was read, and no read of it runs or failed.
 */
export function useLinkNotFound({ id, found, listed, clear }: {
  id: string;
  found: boolean;
  listed: boolean;
  clear: () => void;
}): [notFound: boolean, dismiss: () => void] {
  const [notFound, setNotFound] = useState(false);
  const missing = id !== '' && listed && !found;
  useEffect(() => {
    if (missing) {
      setNotFound(true);
      clear();
    } else if (found) setNotFound(false);
  }, [missing, found, clear]);
  return [notFound, () => setNotFound(false)];
}

export function LinkNotFound({ text, onClose, testId }: { text: string; onClose: () => void; testId: string }) {
  const { t } = useTranslation('common');
  return (
    <div
      role="status"
      data-testid={testId}
      className="flex items-start justify-between gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-left text-sm text-foreground"
    >
      <span>{text}</span>
      <button type="button" onClick={onClose} className="shrink-0 font-medium text-primary hover:text-primary/80">
        {t('actions.close')}
      </button>
    </div>
  );
}
