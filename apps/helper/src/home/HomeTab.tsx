import { formatRelativeTime } from '../i18n/relativeTime';
import { useT, useUiContext } from '../i18n/uiContext';
import { useRequestsStore, type RequestSummary } from '../requests/requestsStore';
import { stateLabelKey } from '../requests/stateLabel';
import { useCapabilities } from '../shell/capabilities';
import { usePartnerName } from '../shell/identity';
import { useShellNav } from '../shell/nav';
import { useChatStore } from '../stores/chatStore';
import { useWelcome } from '../welcome/Welcome';
import { ActionTile, TileIcons } from './ActionTile';
import { ComputerCard } from './ComputerCard';
import { ContactCard } from '../computer/ContactCard';

/**
 * Home (spec §3.1): what this is and whose it is. The band (greeting and the
 * partner line) sits in the shell header, below the tabs; this is the body: a tile for each
 * thing that is available, the computer card, the MSP's contact card when
 * requests are unavailable or cannot be reached, and who provides the app. The computer card and
 * the contact card work with no connection (#13240 W02).
 */
export function HomeTab() {
  const t = useT();
  const caps = useCapabilities();
  const { go } = useShellNav();
  const partner = usePartnerName();
  const welcome = useWelcome();
  const { locale } = useUiContext();
  const requests = useRequestsStore((s) => s.requests);
  const showRequests = useRequestsStore((s) => s.show);
  // The last attempt to get access failed (kept while the next one runs).
  const notConnected = useChatStore((s) => !!s.connectionError);
  const active = requests?.filter((r) => r.state !== 'done').length ?? 0;
  const latest: RequestSummary | undefined = requests?.[0];
  // The latest line names a person only for a reply from the provider's
  // side (`lastReplyBy`); an unread change with no such reply shows the
  // state and the unread mark.
  const latestLine = latest ? `${latest.subject} · ${latestStatus(latest)}` : undefined;
  function latestStatus(r: RequestSummary): string {
    if (r.unread && r.lastReplyBy) {
      return t('home.tile.requestReplied', {
        name: r.lastReplyBy,
        time: formatRelativeTime(r.lastReplyAt || r.lastActivityAt, locale),
      });
    }
    const state = t(stateLabelKey(r.state));
    return r.unread ? `${state} · ${t('requests.list.unread')}` : state;
  }

  return (
    <div className="ws-home" data-testid="home-tab">
      <div className="ws-home-grid">
        <div className="ws-home-tiles">
          {caps.assistant !== 'off' && (
            <ActionTile
              primary
              icon={TileIcons.assistant}
              title={t('home.tile.assistant')}
              hint={t('home.tile.assistantHint')}
              onPress={() => go('assistant')}
            />
          )}
          {caps.requests === 'on' && (
            <>
              <ActionTile
                icon={TileIcons.request}
                title={partner ? t('home.tile.request', { partnerName: partner }) : t('home.tile.requestGeneric')}
                hint={t('home.tile.requestHint')}
                onPress={() => {
                  showRequests({ kind: 'form' });
                  go('requests');
                }}
              />
              <ActionTile
                icon={TileIcons.list}
                title={active > 0 ? t('home.tile.myRequestsCount', { count: active }) : t('home.tile.myRequests')}
                hint={latestLine}
                onPress={() => {
                  showRequests({ kind: 'list' });
                  go('requests');
                }}
              />
            </>
          )}
        </div>
        <div className="ws-home-side">
          <ComputerCard />
          {/* With requests unavailable, the MSP's contact card takes their place (§5.6). */}
          {(caps.requests !== 'on' || notConnected) && <ContactCard />}
        </div>
      </div>
      <footer className="ws-home-footer">
        <span>{partner ? t('home.providedBy', { partnerName: partner }) : t('home.providedByGeneric')}</span>
        <button type="button" className="ws-link" onClick={welcome.show}>
          {t('home.whatIsThis')}
        </button>
      </footer>
    </div>
  );
}
