import { useSupportContact } from '../../computer/ContactCard';
import { useT } from '../../i18n/uiContext';
import { useChatStore } from '../../stores/chatStore';

/**
 * In place of the Assistant or the requests while Assist has no access to the
 * server: what does not work, why, and whom to call. Home and This computer
 * need no connection and stay as they are. The reason and the button stay
 * while another attempt runs, so a press never takes the focus away.
 */
export function NotConnected({ area }: { area: 'assistant' | 'requests' }) {
  const t = useT();
  const reason = useChatStore((s) => s.connectionError);
  const trying = useChatStore((s) => s.connectionState) !== 'error';
  const initialize = useChatStore((s) => s.initialize);
  const phone = useSupportContact()?.support.phone;
  return (
    <div className="ws-reconnecting" data-testid="not-connected">
      <div role="status" className="flex flex-col items-center gap-2">
        {reason && (
          <>
            <p className="ws-reconnecting-title">
              {t(area === 'assistant' ? 'assistant.unavailable' : 'offline.requests')}
            </p>
            <p className="ws-reconnecting-body">{t(reason === 'settings' ? 'offline.settings' : 'offline.agent')}</p>
            {phone && <p className="ws-reconnecting-body ws-selectable">{t('offline.call', { phone })}</p>}
          </>
        )}
        {trying && (
          <>
            <span className="helper-spinner" aria-hidden="true" />
            <p className="ws-reconnecting-body">{t('connection.connecting')}</p>
          </>
        )}
      </div>
      {reason && (
        <button
          type="button"
          className="helper-btn"
          aria-disabled={trying}
          onClick={() => {
            if (!trying) void initialize();
          }}
        >
          {t('connection.retry')}
        </button>
      )}
    </div>
  );
}
