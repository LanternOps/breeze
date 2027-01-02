import { useState, useEffect, useId } from 'react';
import { Cloud, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '@/lib/i18n';
import type { FeatureTabProps } from './types';
import { FEATURE_META } from './types';
import { useFeatureLink } from './useFeatureLink';
import FeatureTabShell from './FeatureTabShell';
import { useChangeForPolicy } from './useChangeForPolicy';
import { featureEditProps } from './featureEditAction';
import OneDriveLibraryPicker, { type PickedLibrary } from './OneDriveLibraryPicker';

type TargetingMode = 'everyone' | 'graph_group' | 'local_ad_group';
type KfmFolder = 'Desktop' | 'Documents' | 'Pictures';

type LibraryMapping = {
  /**
   * Client-only identity for React's list key. The natural candidate —
   * `libraryId` — is not guaranteed unique (nothing stops a tech adding the
   * same library twice, and the manual-paste path bypasses the picker), and an
   * array index is worse: removing a row shifts every later row's key, so React
   * reuses the wrong DOM nodes and the group-name/group-id inputs appear to
   * jump onto a different library. Never sent to the server — `toPayload` is an
   * explicit allowlist.
   */
  rowKey: string;
  libraryId: string;
  displayName: string;
  siteUrl?: string | null;
  siteId?: string | null;
  webId?: string | null;
  listId?: string | null;
  targetingMode: TargetingMode;
  groupId?: string | null;
  groupName?: string | null;
  hiveScope: 'hkcu' | 'hklm';
  enabled: boolean;
  /**
   * Client-only: this Entra group came from the server without a usable ID, and
   * nobody has edited it since. The API took a name alone, so such rows exist.
   */
  storedWithoutEffect?: boolean;
};

type OneDriveHelperSettings = {
  silentAccountConfig: boolean;
  filesOnDemand: boolean;
  kfmSilentOptIn: boolean;
  kfmFolders: KfmFolder[];
  kfmBlockOptOut: boolean;
  tenantAssociationId?: string | null;
  restartOnChange: boolean;
  libraries: LibraryMapping[];
};

const KFM_FOLDERS: KfmFolder[] = ['Desktop', 'Documents', 'Pictures'];

const defaults: OneDriveHelperSettings = {
  silentAccountConfig: true,
  filesOnDemand: true,
  kfmSilentOptIn: false,
  kfmFolders: ['Desktop', 'Documents', 'Pictures'],
  kfmBlockOptOut: false,
  tenantAssociationId: null,
  restartOnChange: true,
  libraries: [],
};

const TARGETING_MODES: TargetingMode[] = ['everyone', 'graph_group', 'local_ad_group'];

// The server finds an Entra group by its object ID only, with or without braces
// and in any letter case (normalizeGuid, apps/api/src/routes/agents/helpers.ts).
const GROUP_ID = /^\{?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}?$/i;
const GROUP_ID_EXAMPLE = '1b2c3d4e-0000-4000-8000-5f6a7b8c9d0e';
const mountsForNobody = (lib: Pick<LibraryMapping, 'targetingMode' | 'groupId'>): boolean =>
  lib.targetingMode === 'graph_group' && !GROUP_ID.test(lib.groupId?.trim() ?? '');

// What blocks Save. Stricter than the server's onedriveLibraryMappingSchema,
// which takes a group name alone although such a library is mounted for nobody.
function libraryError(lib: LibraryMapping): string | null {
  if (mountsForNobody(lib) && !lib.storedWithoutEffect) {
    return lib.groupId?.trim()
      ? i18n.t('policies:configurationPolicies.featureTabs.oneDriveHelperTab.graphGroupIdInvalid', { example: GROUP_ID_EXAMPLE })
      : i18n.t('policies:configurationPolicies.featureTabs.oneDriveHelperTab.graphGroupRequired');
  }
  if (lib.targetingMode === 'local_ad_group' && !lib.groupName?.trim()) {
    return i18n.t('policies:configurationPolicies.featureTabs.oneDriveHelperTab.localGroupRequired');
  }
  return null;
}

let rowKeySeq = 0;
const nextRowKey = () => `lib-${++rowKeySeq}`;

function normalizeLibrary(raw: Partial<LibraryMapping>): LibraryMapping {
  return {
    rowKey: raw.rowKey ?? nextRowKey(),
    libraryId: raw.libraryId ?? '',
    displayName: raw.displayName ?? '',
    siteUrl: raw.siteUrl ?? null,
    siteId: raw.siteId ?? null,
    webId: raw.webId ?? null,
    listId: raw.listId ?? null,
    targetingMode: raw.targetingMode ?? 'everyone',
    groupId: raw.groupId ?? null,
    groupName: raw.groupName ?? null,
    hiveScope: raw.hiveScope ?? 'hkcu',
    enabled: raw.enabled ?? true,
  };
}

function mergeSettings(base: OneDriveHelperSettings, stored?: Partial<OneDriveHelperSettings>): OneDriveHelperSettings {
  const merged = { ...base, ...stored };
  merged.kfmFolders = Array.isArray(merged.kfmFolders)
    ? merged.kfmFolders.filter((f): f is KfmFolder => (KFM_FOLDERS as string[]).includes(f))
    : [...base.kfmFolders];
  merged.libraries = Array.isArray(stored?.libraries)
    ? stored.libraries.map((raw) => {
        const lib = normalizeLibrary(raw);
        return { ...lib, storedWithoutEffect: mountsForNobody(lib) };
      })
    : base.libraries;
  return merged;
}

// Decode a friendly SharePoint site hint from a full site URL for the row.
function siteHint(siteUrl?: string | null): string | null {
  if (!siteUrl) return null;
  try {
    const url = new URL(siteUrl);
    return `${url.host}${url.pathname}`.replace(/\/$/, '');
  } catch {
    return siteUrl;
  }
}

export default function OneDriveHelperTab({ policyId, existingLink, onLinkChanged, parentLink, orgId }: FeatureTabProps) {
  const { t } = useTranslation('policies');
  const ids = useId();
  const { save, remove, saving, error, clearError } = useFeatureLink(policyId);
  const isInherited = !!parentLink && !existingLink;
  const change = useChangeForPolicy(isInherited);
  const effectiveLink = existingLink ?? parentLink;
  const [settings, setSettings] = useState<OneDriveHelperSettings>(() =>
    mergeSettings(defaults, effectiveLink?.inlineSettings as Partial<OneDriveHelperSettings> | undefined),
  );

  const [showPicker, setShowPicker] = useState(false);

  useEffect(() => {
    const link = existingLink ?? parentLink;
    if (link?.inlineSettings) {
      setSettings((prev) => mergeSettings(prev, link.inlineSettings as Partial<OneDriveHelperSettings>));
    }
  }, [existingLink, parentLink]);

  const update = <K extends keyof OneDriveHelperSettings>(key: K, value: OneDriveHelperSettings[K]) =>
    setSettings((prev) => ({ ...prev, [key]: value }));

  const toggleFolder = (folder: KfmFolder) =>
    setSettings((prev) => ({
      ...prev,
      kfmFolders: prev.kfmFolders.includes(folder)
        ? prev.kfmFolders.filter((f) => f !== folder)
        : [...prev.kfmFolders, folder],
    }));

  const updateLibrary = (index: number, patch: Partial<LibraryMapping>) =>
    setSettings((prev) => ({
      ...prev,
      libraries: prev.libraries.map((lib, i) => {
        if (i !== index) return lib;
        const groupEdited = 'targetingMode' in patch || 'groupId' in patch || 'groupName' in patch;
        return { ...lib, ...patch, storedWithoutEffect: lib.storedWithoutEffect && !groupEdited };
      }),
    }));

  const removeLibrary = (index: number) =>
    setSettings((prev) => ({ ...prev, libraries: prev.libraries.filter((_, i) => i !== index) }));

  // The Graph picker (OneDriveLibraryPicker) owns the whole add-flow — Graph
  // browse AND the manual composite-ID paste fallback. It hands back a resolved
  // library, which we normalize into a full mapping row (default targeting).
  const handlePickerAdd = (lib: PickedLibrary) =>
    setSettings((prev) => ({
      ...prev,
      libraries: [
        ...prev.libraries,
        normalizeLibrary({
          libraryId: lib.libraryId,
          displayName: lib.displayName,
          siteUrl: lib.siteUrl || null,
          siteId: lib.siteId || null,
          webId: lib.webId || null,
          listId: lib.listId || null,
        }),
      ],
    }));

  // EventLogTab-style allowlist: build the wire payload from known keys only so
  // legacy/unknown fields on an older link are never re-persisted.
  //
  // Every free-text field is trimmed on the way out: the row-level validation
  // in `libraryError` already compares trimmed values, so an all-whitespace
  // group name passes Save and then persists as a targeting value the agent
  // can never match. Trimmed-to-empty optional fields collapse to null so the
  // stored shape matches a field the tech never filled in.
  const trimOrNull = (v?: string | null) => {
    const trimmed = v?.trim();
    return trimmed ? trimmed : null;
  };
  const toPayload = (s: OneDriveHelperSettings) => ({
    silentAccountConfig: s.silentAccountConfig,
    filesOnDemand: s.filesOnDemand,
    kfmSilentOptIn: s.kfmSilentOptIn,
    kfmFolders: s.kfmFolders,
    kfmBlockOptOut: s.kfmBlockOptOut,
    tenantAssociationId: trimOrNull(s.tenantAssociationId),
    restartOnChange: s.restartOnChange,
    libraries: s.libraries.map((lib) => ({
      libraryId: lib.libraryId.trim(),
      displayName: lib.displayName.trim(),
      siteUrl: trimOrNull(lib.siteUrl),
      siteId: trimOrNull(lib.siteId),
      webId: trimOrNull(lib.webId),
      listId: trimOrNull(lib.listId),
      targetingMode: lib.targetingMode,
      groupId: trimOrNull(lib.groupId),
      groupName: trimOrNull(lib.groupName),
      hiveScope: lib.hiveScope,
      enabled: lib.enabled,
    })),
  });

  const hasInvalidLibrary = settings.libraries.some((lib) => libraryError(lib) !== null);

  const persist = async (existingId: string | null) => {
    clearError();
    const result = await save(existingId, {
      featureType: 'onedrive_helper',
      featurePolicyId: null, // #5080: inline settings — never stamp the parent CONFIG policy's own id here
      inlineSettings: toPayload(settings),
    });
    if (result) onLinkChanged(result, 'onedrive_helper');
  };

  const handleSave = () => persist(existingLink?.id ?? null);


  const handleRemove = async () => {
    if (!existingLink) return;
    const ok = await remove(existingLink.id, { toParent: !!parentLink });
    if (ok) onLinkChanged(null, 'onedrive_helper');
  };

  const meta = FEATURE_META.onedrive_helper;

  return (
    <FeatureTabShell
      title={meta.label}
      description={meta.description}
      icon={<Cloud className="h-5 w-5" />}
      isConfigured={!!existingLink || isInherited}
      saving={saving}
      saveDisabled={hasInvalidLibrary}
      error={error}
      onSave={handleSave}
      {...featureEditProps(existingLink, parentLink, { remove: handleRemove })}
      isInherited={isInherited}
      {...change.shellProps}
    >
      <div className="space-y-6">
        {/* Base toggles */}
        <div className="space-y-3">
          <ToggleRow
            testId="onedrive-toggle-silent"
            title={t('configurationPolicies.featureTabs.oneDriveHelperTab.silentTitle')}
            description={t('configurationPolicies.featureTabs.oneDriveHelperTab.silentDescription')}
            checked={settings.silentAccountConfig}
            onChange={(v) => update('silentAccountConfig', v)}
          />
          <ToggleRow
            testId="onedrive-toggle-fod"
            title={t('configurationPolicies.featureTabs.oneDriveHelperTab.filesOnDemandTitle')}
            description={t('configurationPolicies.featureTabs.oneDriveHelperTab.filesOnDemandDescription')}
            checked={settings.filesOnDemand}
            onChange={(v) => update('filesOnDemand', v)}
          />
          <ToggleRow
            testId="onedrive-toggle-kfm"
            title={t('configurationPolicies.featureTabs.oneDriveHelperTab.kfmTitle')}
            description={t('configurationPolicies.featureTabs.oneDriveHelperTab.kfmDescription')}
            checked={settings.kfmSilentOptIn}
            onChange={(v) => update('kfmSilentOptIn', v)}
          />

          {/* KFM sub-options — only meaningful when KFM is enabled. */}
          {settings.kfmSilentOptIn && (
            <div className="ml-4 space-y-4 rounded-md border border-muted bg-muted/30 px-4 py-4">
              <div>
                <h3 className="text-sm font-semibold">{t('configurationPolicies.featureTabs.oneDriveHelperTab.redirectedFolders')}</h3>
                <div className="mt-2 grid grid-cols-3 gap-2">
                  {KFM_FOLDERS.map((folder) => (
                    <label key={folder} className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm cursor-pointer">
                      <input
                        type="checkbox"
                        data-testid={`onedrive-kfm-folder-${folder}`}
                        checked={settings.kfmFolders.includes(folder)}
                        onChange={() => toggleFolder(folder)}
                        className="h-4 w-4 rounded border-border"
                      />
                      {t(/* i18n-dynamic */ `configurationPolicies.featureTabs.oneDriveHelperTab.folders.${folder}`)}
                    </label>
                  ))}
                </div>
              </div>

              <label className="flex items-center gap-3 rounded-md border bg-background px-4 py-3 cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="onedrive-kfm-block-optout"
                  checked={settings.kfmBlockOptOut}
                  onChange={(e) => update('kfmBlockOptOut', e.target.checked)}
                  className="h-4 w-4 rounded border-border"
                />
                <div>
                  <p className="text-sm font-medium">{t('configurationPolicies.featureTabs.oneDriveHelperTab.blockOptOut')}</p>
                  <p className="text-xs text-muted-foreground">{t('configurationPolicies.featureTabs.oneDriveHelperTab.blockOptOutDescription')}</p>
                </div>
              </label>

              <div>
                <label htmlFor={`${ids}-tenant`} className="text-sm font-medium">{t('configurationPolicies.featureTabs.oneDriveHelperTab.tenantLabel')}</label>
                <input
                  id={`${ids}-tenant`}
                  aria-describedby={`${ids}-tenant-hint`}
                  type="text"
                  data-testid="onedrive-tenant-association"
                  value={settings.tenantAssociationId ?? ''}
                  onChange={(e) => update('tenantAssociationId', e.target.value)}
                  placeholder={t('configurationPolicies.featureTabs.oneDriveHelperTab.tenantPlaceholder')}
                  className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                />
                <p id={`${ids}-tenant-hint`} className="mt-1 text-xs text-muted-foreground">{t('configurationPolicies.featureTabs.oneDriveHelperTab.tenantHint')}</p>
              </div>
            </div>
          )}

          <ToggleRow
            testId="onedrive-toggle-restart"
            title={t('configurationPolicies.featureTabs.oneDriveHelperTab.restartTitle')}
            description={t('configurationPolicies.featureTabs.oneDriveHelperTab.restartDescription')}
            checked={settings.restartOnChange}
            onChange={(v) => update('restartOnChange', v)}
          />
        </div>

        {/* SharePoint libraries */}
        <div className="space-y-3 border-t pt-6">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold">{t('configurationPolicies.featureTabs.oneDriveHelperTab.libraries')}</h3>
              <p className="text-xs text-muted-foreground">{t('configurationPolicies.featureTabs.oneDriveHelperTab.librariesDescription')}</p>
            </div>
            <button
              type="button"
              data-testid="onedrive-add-library-btn"
              onClick={() => setShowPicker(true)}
              aria-haspopup="dialog"
              className="inline-flex items-center gap-2 rounded-md border border-primary/40 px-3 py-2 text-sm font-medium text-primary-ink transition hover:bg-primary/10"
            >
              <Plus className="h-4 w-4" />
              {t('configurationPolicies.featureTabs.oneDriveHelperTab.addLibrary')}
            </button>
          </div>

          {showPicker && (
            <OneDriveLibraryPicker orgId={orgId ?? undefined} onAdd={handlePickerAdd} onClose={() => setShowPicker(false)} />
          )}

          {settings.libraries.length === 0 && (
            <p className="rounded-md border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
              {t('configurationPolicies.featureTabs.oneDriveHelperTab.noLibraries')}
            </p>
          )}

          <div className="space-y-3">
            {settings.libraries.map((lib, idx) => {
              const rowError = libraryError(lib);
              const hint = siteHint(lib.siteUrl);
              const byId = lib.targetingMode === 'graph_group';
              const rowId = `${ids}-${lib.rowKey}`;
              const problem = rowError || lib.storedWithoutEffect ? `${rowId}-problem` : undefined;
              return (
                <div
                  key={lib.rowKey}
                  data-testid={`onedrive-lib-row-${idx}`}
                  className="space-y-3 rounded-md border bg-background px-4 py-4"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">{lib.displayName}</p>
                      {hint && <p className="truncate text-xs text-muted-foreground">{hint}</p>}
                    </div>
                    <div className="flex items-center gap-3">
                      <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
                        <input
                          type="checkbox"
                          data-testid={`onedrive-lib-enabled-${idx}`}
                          checked={lib.enabled}
                          onChange={(e) => updateLibrary(idx, { enabled: e.target.checked })}
                          className="h-4 w-4 rounded border-border"
                        />
                        {t('common:states.enabled')}
                      </label>
                      <button
                        type="button"
                        data-testid={`onedrive-lib-remove-${idx}`}
                        onClick={() => removeLibrary(idx)}
                        className="inline-flex items-center justify-center rounded-md border border-destructive/40 p-2 text-destructive-ink transition hover:bg-destructive/10"
                        aria-label={t('configurationPolicies.featureTabs.oneDriveHelperTab.removeLibrary')}
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label className="text-xs font-medium">{t('configurationPolicies.featureTabs.oneDriveHelperTab.targeting')}</label>
                      <select
                        data-testid={`onedrive-lib-targeting-${idx}`}
                        value={lib.targetingMode}
                        onChange={(e) => updateLibrary(idx, { targetingMode: e.target.value as TargetingMode })}
                        className="mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      >
                        {TARGETING_MODES.map((mode) => (
                          <option key={mode} value={mode}>
                            {t(/* i18n-dynamic */ `configurationPolicies.featureTabs.oneDriveHelperTab.targetingModes.${mode}`)}
                          </option>
                        ))}
                      </select>
                    </div>

                    {lib.targetingMode === 'graph_group' && (
                      <div>
                        <label htmlFor={`${rowId}-group-id`} className="text-xs font-medium">{t('configurationPolicies.featureTabs.oneDriveHelperTab.groupId')}</label>
                        <input
                          id={`${rowId}-group-id`}
                          aria-invalid={rowError ? true : undefined}
                          aria-describedby={problem}
                          type="text"
                          data-testid={`onedrive-lib-groupid-${idx}`}
                          value={lib.groupId ?? ''}
                          onChange={(e) => updateLibrary(idx, { groupId: e.target.value })}
                          placeholder={t('configurationPolicies.featureTabs.oneDriveHelperTab.groupIdPlaceholder')}
                          className="mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                        />
                      </div>
                    )}

                    {(lib.targetingMode === 'graph_group' || lib.targetingMode === 'local_ad_group') && (
                      <div>
                        <label htmlFor={`${rowId}-group-name`} className="text-xs font-medium">{t('configurationPolicies.featureTabs.oneDriveHelperTab.groupName')}</label>
                        <input
                          id={`${rowId}-group-name`}
                          aria-invalid={rowError && !byId ? true : undefined}
                          aria-describedby={byId ? `${rowId}-group-name-hint` : problem}
                          type="text"
                          data-testid={`onedrive-lib-groupname-${idx}`}
                          value={lib.groupName ?? ''}
                          onChange={(e) => updateLibrary(idx, { groupName: e.target.value })}
                          placeholder={lib.targetingMode === 'local_ad_group'
                            ? t('configurationPolicies.featureTabs.oneDriveHelperTab.localGroupPlaceholder')
                            : t('configurationPolicies.featureTabs.oneDriveHelperTab.entraGroupPlaceholder')}
                          className="mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                        />
                        {byId && (
                          <p id={`${rowId}-group-name-hint`} className="mt-1 text-xs text-muted-foreground">
                            {t('configurationPolicies.featureTabs.oneDriveHelperTab.graphGroupNameHint')}
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  {rowError && <p id={problem} className="text-xs text-destructive-ink">{rowError}</p>}
                  {!rowError && lib.storedWithoutEffect && (
                    <p id={problem} data-testid={`onedrive-lib-no-effect-${idx}`} className="text-xs text-warning-ink">
                      {t('configurationPolicies.featureTabs.oneDriveHelperTab.graphGroupNoEffect')}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </FeatureTabShell>
  );
}

function ToggleRow({
  testId,
  title,
  description,
  checked,
  onChange,
}: {
  testId: string;
  title: string;
  description: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between rounded-md border bg-background px-4 py-3">
      <div className="pr-4">
        <p className="text-sm font-medium">{title}</p>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
      <button
        type="button"
        data-testid={testId}
        aria-pressed={checked}
        onClick={() => onChange(!checked)}
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition ${checked ? 'bg-primary' : 'bg-muted'}`}
      >
        <span className={`inline-block h-5 w-5 rounded-full bg-white transition ${checked ? 'translate-x-5' : 'translate-x-1'}`} />
      </button>
    </div>
  );
}
