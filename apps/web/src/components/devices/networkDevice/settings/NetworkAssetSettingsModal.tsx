// apps/web/src/components/devices/networkDevice/settings/NetworkAssetSettingsModal.tsx
// The one settings surface for a discovered network asset (spec §10, D7).
// Four independently-saved sections behind a left rail; the selected section is
// URL state (`#<tab>/settings/<section>`), owned by the page, so a rail click,
// a deep link from Discovery, and browser back/forward all agree.

import { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Info, Link2, Radio, ShieldAlert, X } from 'lucide-react';

import { useMayChange } from '@/components/settings/PermissionFieldset';
import { UnsavedFormsContext, useUnsavedForms } from '@/components/settings/unsavedForms';
import { Dialog } from '@/components/shared/Dialog';
import { usePermissions } from '@/lib/permissions';
import type { DiscoveredAsset } from '@/components/networkAssets/assetTypes';
import type { NetworkAssetExtras } from '../types';
import { parseDetailHash, SETTINGS_SECTIONS, type SettingsSection } from './settingsHash';
import { SettingsRequestContext } from './settingsRequest';
import { IdentitySection } from './IdentitySection';
import { MonitoringSection } from './MonitoringSection';
import { LinkSection } from './LinkSection';
import { DangerSection } from './DangerSection';
import { useEdgeStrip } from '../../../shared/scrollEdges';

const SECTION_META: Record<SettingsSection, { labelKey: string; Icon: typeof Info }> = {
  identity: { labelKey: 'networkDeviceDetailPage.settings.sections.identity', Icon: Info },
  monitoring: { labelKey: 'networkDeviceDetailPage.settings.sections.monitoring', Icon: Radio },
  link: { labelKey: 'networkDeviceDetailPage.settings.sections.link', Icon: Link2 },
  danger: { labelKey: 'networkDeviceDetailPage.settings.sections.danger', Icon: ShieldAlert },
};

function SectionNav({ section, onChange }: { section: SettingsSection; onChange: (section: SettingsSection) => void }) {
  const { t, i18n } = useTranslation('devices');
  const strip = useEdgeStrip(i18n.language, section);
  return (
    <nav
      ref={strip.ref}
      aria-label={t('networkDeviceDetailPage.settings.navLabel')}
      className={`flex shrink-0 gap-1 overflow-x-auto border-b p-2 sm:w-48 sm:flex-col sm:overflow-x-visible sm:border-b-0 sm:border-r ${strip.shade}`}
    >
      {SETTINGS_SECTIONS.map((id) => {
        const { labelKey, Icon } = SECTION_META[id];
        const active = id === section;
        return (
          <button
            key={id}
            type="button"
            data-testid={`network-settings-nav-${id}`}
            aria-current={active ? 'true' : undefined}
            onClick={() => { if (!active) onChange(id); }}
            className={`flex items-center gap-2 whitespace-nowrap rounded-md px-3 py-2 text-left text-sm font-medium transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring ${
              active ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
            }`}
          >
            <Icon aria-hidden="true" className="h-4 w-4" />
            {t(/* i18n-dynamic */ labelKey)}
          </button>
        );
      })}
    </nav>
  );
}

export type NetworkAssetSettingsModalProps = {
  open: boolean;
  section: SettingsSection | null;
  assetId: string;
  onClose: () => void;
  /** `monitoring`: the save changed what is monitored, or by what. */
  onSaved: (change?: { monitoring: boolean }) => void | boolean | Promise<void | boolean>;
  asset: DiscoveredAsset;
  extras: NetworkAssetExtras;
  onSectionChange: (section: SettingsSection) => void;
  onAnnounce: (message: string) => void;
};

export function NetworkAssetSettingsModal({
  open,
  section,
  assetId,
  onClose,
  onSaved,
  asset,
  extras,
  onSectionChange,
  onAnnounce,
}: NetworkAssetSettingsModalProps) {
  const { t } = useTranslation('devices');
  // As the routes of every section ask. One line here says it for all of them.
  const readOnly = !useMayChange('devices', 'write');
  const mayChange = usePermissions().can('devices', 'write');
  // A section that is left is gone with what was entered in it. `useUnsavedForms`
  // is `useDiscardGuard` for a change of the section in the address too.
  const { register, leaveView, leaveViewDialog } = useUnsavedForms({
    view: section ?? '',
    viewOf: (hash) => parseDetailHash(hash).settings ?? '',
    message: t('networkDeviceDetailPage.settings.discardMessage'),
  });
  const requests = useRef(0);
  const countRequest = useCallback(<T,>(request: Promise<T>): Promise<T> => {
    requests.current += 1;
    return request.finally(() => { requests.current -= 1; });
  }, []);
  const leave = (then: () => void) => { if (requests.current === 0) leaveView(then); };
  const requestClose = () => leave(onClose);

  // `section === null` is the closed state in the hash grammar; rendering the
  // Dialog with no section would show an empty shell on a plain `#overview`.
  if (!open || section === null) return null;

  const displayName = asset.label || asset.hostname || asset.ip;

  return (
    <>
    <Dialog
      open
      onClose={requestClose}
      title={t('networkDeviceDetailPage.settings.title', { name: displayName })}
      maxWidth="4xl"
      alignTop
      className="flex flex-col max-h-[calc(100vh-4rem)]"
    >
      <div className="flex min-h-0 flex-1 flex-col" data-testid="network-asset-settings-modal">
        <div className="border-b px-5 py-4">
          <div className="flex items-start justify-between gap-3">
            <h2 className="min-w-0 text-base font-semibold wrap-break-word">
              {t('networkDeviceDetailPage.settings.title', { name: displayName })}
            </h2>
            <button
              type="button"
              onClick={requestClose}
              aria-label={t('common:actions.close')}
              title={t('common:actions.close')}
              className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          {mayChange && (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t('networkDeviceDetailPage.settings.subtitle')}
            </p>
          )}
          {readOnly && (
            <p className="mt-2 rounded-md border bg-muted/40 px-4 py-2 text-sm text-muted-foreground" data-testid="network-settings-read-only">
              {t('networkDeviceDetailPage.settings.readOnly')}
            </p>
          )}
        </div>

        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          <SectionNav section={section} onChange={(id) => leave(() => onSectionChange(id))} />

          <UnsavedFormsContext.Provider value={register}>
          <SettingsRequestContext.Provider value={countRequest}>
          {section === 'identity' && (
            <IdentitySection asset={asset} assetId={assetId} extras={extras} onSaved={onSaved} onAnnounce={onAnnounce} />
          )}
          {section === 'monitoring' && (
            <MonitoringSection assetId={assetId} onSaved={onSaved} onAnnounce={onAnnounce} />
          )}
          {section === 'link' && (
            <LinkSection asset={asset} assetId={assetId} extras={extras} onSaved={onSaved} onAnnounce={onAnnounce} />
          )}
          {section === 'danger' && (
            <DangerSection asset={asset} assetId={assetId} onSaved={onSaved} onClose={onClose} onAnnounce={onAnnounce} />
          )}
          </SettingsRequestContext.Provider>
          </UnsavedFormsContext.Provider>
        </div>
      </div>
    </Dialog>
    {leaveViewDialog}
    </>
  );
}
