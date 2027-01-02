import { useCallback, useEffect, useState, type JSX, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import { fetchAndApplyPreferences, useAuthStore } from '@/stores/auth';
import { ErrorState } from './ErrorState';
import { LoadingState, type LoadingStateProps } from './LoadingState';
import { StateRegion } from './StateRegion';

export interface PermissionsRegionProps {
  /** What the region holds, for screen readers. */
  label: string;
  /** True while what the person may see is not decided. Defaults to: their permissions are not known. */
  pending?: boolean;
  layout?: LoadingStateProps['layout'];
  rows?: number;
  size?: 'sm' | 'md';
  className?: string;
  /** The loading state has `<testId>-loading`, the error `<testId>-error`. */
  testId: string;
  /** What is there, or the refusal, once it is decided. */
  children: ReactNode;
}

/**
 * The place of something that depends on what the person may do: loading while
 * that is being read, an error with Retry when it could not be read, and only
 * then the content or its refusal. The shell reads the permissions once in a
 * session (`ensureSessionPermissions`), so a place that still waits asks itself.
 *
 * Not in `./index`: every part there works without the signed-in person.
 */
export function PermissionsRegion({
  label,
  pending: pendingHere,
  layout = 'block',
  rows,
  size,
  className,
  testId,
  children,
}: PermissionsRegionProps): JSX.Element {
  const { t } = useTranslation('common');
  const unread = usePermissions().permissions === undefined;
  const pending = pendingHere ?? unread;
  const [failed, setFailed] = useState(false);
  const read = useCallback(async () => {
    setFailed(false);
    await fetchAndApplyPreferences();
    setFailed(true); // seen only while they are still not known
  }, []);
  const asks = pending && unread;
  useEffect(() => {
    // From the store: the first render of a page that hydrates has no person yet.
    if (asks && useAuthStore.getState().user?.permissions === undefined) void read();
  }, [asks, read]);

  return (
    <StateRegion label={label} className={className}>
      {!pending ? children : asks && failed ? (
        <ErrorState title={t('stateParts.error.permissions')} onRetry={() => void read()} size={size} testId={`${testId}-error`} />
      ) : (
        <LoadingState layout={layout} rows={rows} testId={`${testId}-loading`} />
      )}
    </StateRegion>
  );
}
