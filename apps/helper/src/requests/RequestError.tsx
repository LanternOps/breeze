import { useT } from '../i18n/uiContext';
import { usePartnerName } from '../shell/identity';
import type { RequestErrorKind } from './requestsStore';

/**
 * Why a send, reply or read did not go through, in plain words, announced to
 * assistive technology as it appears. The draft is never cleared by an error.
 */
export function RequestError({ kind }: { kind: RequestErrorKind | null }) {
  const t = useT();
  const partner = usePartnerName();
  if (!kind) return null;
  const text =
    kind === 'service_off'
      ? partner
        ? t('requests.error.service_off', { partnerName: partner })
        : t('requests.error.service_offGeneric')
      : kind === 'gone'
        ? t('requests.thread.gone')
        : t(`requests.error.${kind}`);
  return (
    <p className="ws-request-error" role="alert">
      {text}
    </p>
  );
}
