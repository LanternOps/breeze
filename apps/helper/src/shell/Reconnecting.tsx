import { useT } from '../i18n/uiContext';

/**
 * A personal tab waiting for the signed-in person's credential (#13240 W04,
 * spec §4). It comes back by itself; the phone line shows only when the
 * support number is known.
 */
export function Reconnecting({ partnerName, phone }: { partnerName: string | null; phone: string | null }) {
  const t = useT();
  return (
    <div className="ws-reconnecting" role="status" data-testid="reconnecting">
      <span className="helper-spinner" aria-hidden="true" />
      <p className="ws-reconnecting-title">
        {partnerName ? t('reconnecting.title', { partnerName }) : t('reconnecting.titleGeneric')}
      </p>
      {phone && <p className="ws-reconnecting-body">{t('reconnecting.callPhone', { phone })}</p>}
    </div>
  );
}
