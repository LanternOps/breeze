import { useT } from '../i18n/uiContext';
import { useCapabilities } from '../shell/capabilities';
import { usePartnerName } from '../shell/identity';
import { useShellNav } from '../shell/nav';
import { useWelcome } from '../welcome/Welcome';
import { ActionTile, TileIcons } from './ActionTile';
import { ComputerCard } from './ComputerCard';
import { ContactCard } from '../computer/ContactCard';

/**
 * Home (spec §3.1): what this is and whose it is. The band (greeting and the
 * partner line) sits in the shell header; this is the body: a tile for each
 * thing that is available, the computer card, the MSP's contact card when
 * requests are unavailable, and who provides the app. The computer card and
 * the contact card work with no connection (#13240 W02).
 */
export function HomeTab() {
  const t = useT();
  const caps = useCapabilities();
  const { go } = useShellNav();
  const partner = usePartnerName();
  const welcome = useWelcome();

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
                onPress={() => go('requests')}
              />
              <ActionTile icon={TileIcons.list} title={t('home.tile.myRequests')} onPress={() => go('requests')} />
            </>
          )}
        </div>
        <div className="ws-home-side">
          <ComputerCard />
          {/* With requests unavailable, the MSP's contact card takes their place (§5.6). */}
          {caps.requests !== 'on' && <ContactCard />}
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
