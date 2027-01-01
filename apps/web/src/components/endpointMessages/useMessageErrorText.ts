import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

/** What an error code of the message routes and of a delivery means, in words. Undefined for a code this build does not know. */
export function useMessageErrorText(): (code: string) => string | undefined {
  const { t } = useTranslation('devices');
  return useCallback(
    (code) =>
      /^\w+$/.test(code)
        // i18n-dynamic: code is a runtime API token
        ? t(/* i18n-dynamic */ `endpointMessages.errors.${code}`, { defaultValue: '' }) || undefined
        : undefined,
    [t],
  );
}
