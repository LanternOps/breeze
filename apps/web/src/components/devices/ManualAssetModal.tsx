import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { Dialog } from '../shared/Dialog';
import { OrgChoice, type OrgChoiceOption } from '../shared/OrgChoice';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { showToast } from '../shared/Toast';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { runAction, ActionError, mayHaveHappened } from '../../lib/runAction';
import { asList } from '@/lib/asList';
import { DEVICE_ROLES, getDeviceRoleLabel, getDeviceRoleIcon, type DeviceRole } from '@/lib/deviceRoles';
import type { Device } from './deviceTypes';
import { ManualAssetCreated, type DuplicateSerial } from './ManualAssetCreated';
import { ManualAssetLinkPicker } from './ManualAssetLinkPicker';
import { dialogInHash } from './devicesDialogHash';
import { manualAssetTags } from './manualAssetTags';
import { useFocusBackToRow } from './useFocusBackToRow';

export type ManualAssetOrgOption = OrgChoiceOption;

export interface ManualAssetSiteOption {
  id: string;
  name: string;
  orgId?: string;
}

interface ManualAssetContact {
  id: string;
  name: string | null;
  email: string | null;
}

export interface ManualAssetModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Fired once the create/update/link/unlink succeeds — the caller refetches. */
  onSaved: () => void;
  /**
   * Fixed org context (the page is scoped to one org), or `null` in fleet
   * view — in which case the operator must choose an org from `orgs` before
   * anything else on the form is usable.
   */
  organizationId: string | null;
  orgs: ManualAssetOrgOption[];
  sites: ManualAssetSiteOption[];
  /** Non-null when editing an existing manual asset; null when creating. */
  existing: Device | null;
  /**
   * Every non-manual row in the currently-loaded fleet (agent + network),
   * used to populate the link pickers and to resolve an already-linked
   * target's display name. Manual assets are never link targets themselves.
   */
  linkableDevices: Device[];
  /** The reader may not change assets: the record is shown, and nothing can be saved (#14340). */
  readOnly?: boolean;
}

type FormState = {
  orgId: string;
  siteId: string;
  name: string;
  assetType: DeviceRole;
  manufacturer: string;
  model: string;
  serialNumber: string;
  assetTag: string;
  location: string;
  purchaseDate: string;
  assignedContactId: string;
  assignedContactLabel: string;
  tags: string;
  notes: string;
};

/** What was typed or chosen. The name beside the chosen contact comes with it. */
const differs = (form: FormState, seed: FormState) =>
  (Object.keys(seed) as (keyof FormState)[]).some((key) => key !== 'assignedContactLabel' && form[key] !== seed[key]);

const emptyForm = (orgId: string): FormState => ({
  orgId,
  siteId: '',
  name: '',
  assetType: 'unknown',
  manufacturer: '',
  model: '',
  serialNumber: '',
  assetTag: '',
  location: '',
  purchaseDate: '',
  assignedContactId: '',
  assignedContactLabel: '',
  tags: '',
  notes: '',
});

type SavedAsset = Device & { warnings?: DuplicateSerial[] };

/**
 * Add/edit modal for a manual (hand-entered, non-networked) inventory asset
 * (#4622 W04). Every mutation goes through `runAction` — the API gates every
 * manual-asset mutator behind `requireMfa()`, so a 403 `MFA_REQUIRED` is an
 * expected outcome here, not a bug, and gets the same friendly copy other
 * MFA-gated device mutations use (ArchiveOrgModal/MergeOrgModal precedent).
 *
 * The link control lives here, on the modal's primary surface, deliberately —
 * #3451 records that today's answer (buried in a tab on
 * /devices/network/:id) is the mistake to not repeat.
 */
export default function ManualAssetModal({
  isOpen,
  onClose,
  onSaved,
  organizationId,
  orgs,
  sites,
  existing: given,
  linkableDevices,
  readOnly = false,
}: ManualAssetModalProps) {
  const { t } = useTranslation('devices');
  useFocusBackToRow(isOpen, t('devicesPage.title'));
  // An asset opened from the answer to "Create": the window goes on as its edit window.
  const [opened, setOpened] = useState<Device | null>(null);
  const existing = given ?? opened;
  const isEdit = existing != null;

  const [form, setForm] = useState<FormState>(() => emptyForm(organizationId ?? ''));
  // The page reads its own list, which can arrive after the one of the header.
  const headerOrgName = useOrgStore((s) => s.organizations?.find((o) => o.id === form.orgId)?.name);
  const headerOrgsReading = useOrgStore((s) => s.organizationsLoaded === false && !s.organizationsFailure);
  /** What the window filled in by itself. */
  const [seed, setSeed] = useState(form);
  const [submitting, setSubmitting] = useState(false);
  const [created, setCreated] = useState<{ asset: Device; duplicate: DuplicateSerial } | null>(null);
  /** No answer to "Create" came: the asset may exist or not. */
  /** The name of an asset that was sent and may or may not have been made. */
  const [outcomeUnknown, setOutcomeUnknown] = useState<string | null>(null);
  /** Counts the openings, so that a late answer does not touch the next one. */
  const opening = useRef(0);
  const nameRef = useRef<HTMLInputElement>(null);

  const [contacts, setContacts] = useState<ManualAssetContact[]>([]);
  const [contactsLoadedForOrg, setContactsLoadedForOrg] = useState<string | null>(null);
  const [contactQuery, setContactQuery] = useState('');
  const [contactPickerOpen, setContactPickerOpen] = useState(false);

  const [linkBusy, setLinkBusy] = useState(false);
  /** The link made in this window; the asset was handed over before it. */
  const [ownLink, setOwnLink] = useState<string | null>(null);
  const formId = useId();
  const contactRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    opening.current += 1;
    setOpened(null);
    setCreated(null);
    setOutcomeUnknown(null);
    setSubmitting(false);
    setOwnLink(null);
  }, [isOpen, given, organizationId]);

  // Seed the form whenever the modal opens (create) or the edited row changes.
  useEffect(() => {
    if (!isOpen) return;
    const fill = (next: FormState) => { setForm(next); setSeed(next); };
    if (existing) {
      fill({
        orgId: existing.orgId,
        siteId: existing.siteId,
        name: existing.displayName || existing.hostname,
        assetType: (existing.assetType as DeviceRole | undefined) ?? 'unknown',
        manufacturer: existing.manufacturer ?? '',
        model: existing.model ?? '',
        serialNumber: existing.serialNumber ?? '',
        assetTag: existing.assetTag ?? '',
        location: existing.location ?? '',
        purchaseDate: existing.purchaseDate ?? '',
        assignedContactId: existing.assignedContactId ?? '',
        assignedContactLabel: '',
        tags: (existing.tags ?? []).join(', '),
        notes: existing.notes ?? '',
      });
    } else {
      fill(emptyForm(organizationId ?? ''));
    }
  }, [isOpen, existing, organizationId]);

  const sitesForOrg = useMemo(
    () => sites.filter((s) => !form.orgId || s.orgId === form.orgId),
    [sites, form.orgId],
  );

  // Site defaults to the org's only site when there is exactly one (spec).
  // Only auto-applies on CREATE — an edit's siteId is the asset's own truth.
  useEffect(() => {
    if (isEdit) return;
    if (form.siteId) return;
    if (sitesForOrg.length === 1) {
      const siteId = sitesForOrg[0]!.id;
      setForm((f) => ({ ...f, siteId }));
      setSeed((s) => ({ ...s, siteId }));
    }
  }, [isEdit, form.siteId, sitesForOrg]);

  // Load the selected org's contacts once per org (no server-side search on
  // this route today — filtered client-side as the operator types). Only while
  // open: DevicesPage keeps this modal mounted, so without the isOpen check
  // every Devices page load read the org's contacts (#13578).
  useEffect(() => {
    if (!isOpen || !form.orgId || contactsLoadedForOrg === form.orgId) return;
    let cancelled = false;
    (async () => {
      try {
        const resp = await fetchWithAuth(`/orgs/organizations/${form.orgId}/contacts?limit=200`);
        if (!resp.ok) {
          // Best-effort, non-blocking field: the picker just stays empty
          // rather than blocking the whole form. Logged (not silent) so a
          // systemic auth/permission failure on this route is still
          // debuggable instead of looking identical to "org has no contacts".
          console.warn('[ManualAssetModal] failed to load org contacts:', resp.status);
          return;
        }
        const data = await resp.json();
        if (!cancelled) {
          setContacts(asList<ManualAssetContact>(data));
          setContactsLoadedForOrg(form.orgId);
        }
      } catch (err) {
        console.warn('[ManualAssetModal] failed to load org contacts:', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, form.orgId, contactsLoadedForOrg]);

  const filteredContacts = useMemo(() => {
    const q = contactQuery.trim().toLowerCase();
    if (!q) return contacts.slice(0, 20);
    return contacts.filter((c) => (c.name ?? '').toLowerCase().includes(q) || (c.email ?? '').toLowerCase().includes(q)).slice(0, 20);
  }, [contacts, contactQuery]);

  const canSubmit = form.orgId.length > 0 && form.siteId.length > 0 && form.name.trim().length > 0;

  const mfaFriendly = (code: string) => (code === 'MFA_REQUIRED' ? t('manualAssetModal.errors.mfaRequired') : undefined);

  const openAsset = (asset: Device) => {
    setOpened(asset);
    setCreated(null);
  };
  useEffect(() => {
    if (opened) nameRef.current?.focus();
  }, [opened]);

  const handleSubmit = async () => {
    if (!canSubmit || submitting) return;
    const session = opening.current;
    const current = () => opening.current === session;
    setSubmitting(true);
    setOutcomeUnknown(null);
    const name = form.name.trim();
    const body: Record<string, unknown> = {
      siteId: form.siteId,
      name,
      assetType: form.assetType,
      manufacturer: form.manufacturer.trim() || null,
      model: form.model.trim() || null,
      serialNumber: form.serialNumber.trim() || null,
      assetTag: form.assetTag.trim() || null,
      location: form.location.trim() || null,
      purchaseDate: form.purchaseDate || null,
      assignedContactId: form.assignedContactId || null,
      notes: form.notes.trim() || null,
      tags: manualAssetTags(form.tags, existing?.tags ?? []),
    };
    if (!isEdit) body.orgId = form.orgId;

    // The mutation itself and its post-success side effects (onSaved/onClose)
    // are deliberately NOT in the same try/catch: a throw from either side
    // effect must never be re-labeled as "create/update failed" when the
    // asset was in fact saved — runAction's own success toast already fired.
    let result: SavedAsset | null;
    try {
      result = await runAction<SavedAsset | null>({
        request: () =>
          fetchWithAuth(isEdit ? `/devices/manual/${existing!.id}` : '/devices/manual', {
            method: isEdit ? 'PATCH' : 'POST',
            body: JSON.stringify(body),
          }),
        errorFallback: isEdit ? t('manualAssetModal.errors.updateFailed') : t('manualAssetModal.errors.createFailed'),
        friendly: mfaFriendly,
        onUnauthorized: handleSessionExpired,
        successMessage: isEdit ? t('manualAssetModal.toasts.updated') : t('manualAssetModal.toasts.created'),
        // Said in the window instead: "failed" would be a claim nobody can make.
        suppressErrorToast: (status) => !isEdit && mayHaveHappened(new ActionError('', status)),
      });
    } catch (err) {
      if (!isEdit && mayHaveHappened(err)) {
        // The list behind is read again, so that the person can look whether the asset is there.
        onSaved();
        if (current()) setOutcomeUnknown(name);
        else showToast({ type: 'warning', message: t('manualAssetModal.created.unknown', { name }) });
      } else if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: isEdit ? t('manualAssetModal.errors.updateFailed') : t('manualAssetModal.errors.createFailed') });
      }
      if (current()) setSubmitting(false);
      return;
    }
    // The create succeeded either way (a duplicate serial is a soft hint, never
    // a rejection). The window stays open only to say which asset has the number.
    const duplicate = result?.warnings?.find((w) => w.code === 'DUPLICATE_SERIAL');
    if (current()) {
      setSubmitting(false);
      if (result && duplicate) setCreated({ asset: result, duplicate });
    } else if (duplicate) {
      showToast({ type: 'warning', message: t('manualAssetModal.created.duplicate') });
    }
    try {
      onSaved();
      if (!duplicate && current()) {
        release();
        onClose();
      }
    } catch (err) {
      // The save genuinely succeeded — a bug in the caller's refresh/close
      // handler must not read back as a failed save. Logged, not silent.
      console.error('[ManualAssetModal] onSaved/onClose threw after a successful save', err);
    }
  };

  const handleLink = async (kind: 'device' | 'asset', targetId: string) => {
    if (!existing || !targetId || linkBusy) return;
    setLinkBusy(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/devices/manual/${existing.id}/link`, {
            method: 'POST',
            body: JSON.stringify(kind === 'device' ? { deviceId: targetId } : { discoveredAssetId: targetId }),
          }),
        errorFallback: t('manualAssetModal.errors.linkFailed'),
        friendly: mfaFriendly,
        onUnauthorized: handleSessionExpired,
        successMessage: t('manualAssetModal.toasts.linked'),
      });
    } catch {
      // runAction already toasted (or handled the 401 redirect).
      return;
    } finally {
      setLinkBusy(false);
    }
    // The link genuinely succeeded — a throw here must not read back as a
    // failed link (runAction's own catch above already handled that case).
    try {
      setOwnLink(targetId);
      onSaved();
      setLinked(true);
    } catch (err) {
      console.error('[ManualAssetModal] onSaved threw after a successful link', err);
    }
  };

  const handleUnlink = async () => {
    if (!existing || linkBusy) return;
    setLinkBusy(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/devices/manual/${existing.id}/link`, { method: 'DELETE' }),
        errorFallback: t('manualAssetModal.errors.unlinkFailed'),
        friendly: mfaFriendly,
        onUnauthorized: handleSessionExpired,
        successMessage: t('manualAssetModal.toasts.unlinked'),
      });
    } catch {
      // runAction already toasted (or handled the 401 redirect).
      return;
    } finally {
      setLinkBusy(false);
    }
    setOwnLink(null);
    try {
      onSaved();
    } catch (err) {
      console.error('[ManualAssetModal] onSaved threw after a successful unlink', err);
    }
  };

  /** The list goes with the choice or with Escape; the focus goes back to its field, which opens it on focus. */
  const closeContactPicker = () => {
    contactRef.current?.focus();
    setContactPickerOpen(false);
  };
  /** Not while it saves: the late answer would close the window of the asset opened next. */
  const busy = submitting || linkBusy;
  const { requestClose: close, discardDialog, release } = useDiscardGuard({
    dirty: isOpen && !readOnly && !created && differs(form, seed),
    busy,
    onClose,
    // An asset of the list is opened without an address; a new one has its own.
    closesOnHash: (next) => given === null && dialogInHash(next) !== 'add-manual-asset',
  });
  // A link closes the window, and asks first when the fields below hold changes that it did not save.
  const [linked, setLinked] = useState(false);
  useEffect(() => {
    if (!linked || busy) return;
    setLinked(false);
    close();
  }, [linked, busy, close]);
  const contactOptionsShown = contactPickerOpen && filteredContacts.length > 0;

  if (!isOpen) return null;

  const linkedId = ownLink || existing?.linkedDeviceId || existing?.linkedDiscoveredAssetId;
  const linkedTarget = linkedId ? linkableDevices.find((d) => d.id === linkedId) : null;
  const isLinked = Boolean(linkedId);
  const title = readOnly
    ? t('manualAssetModal.viewTitle')
    : isEdit ? t('manualAssetModal.editTitle') : t('manualAssetModal.addTitle');
  const assignedContact = readOnly ? contacts.find((c) => c.id === form.assignedContactId) : undefined;

  return (
    <>
    <Dialog
      open={isOpen}
      onClose={close}
      title={title}
      maxWidth="lg"
      className="flex max-h-[90vh] flex-col p-6"
    >
      <div data-testid="manual-asset-modal" className="flex-1 space-y-4 overflow-y-auto">
        <h2 className="text-lg font-semibold text-foreground">
          {title}
        </h2>

        {/* Link control — the modal's PRIMARY surface (#3451: not a tab). */}
        {isEdit && (isLinked || !readOnly) && (
          <div data-testid="manual-asset-link-section" className="rounded-md border bg-muted/20 p-3">
            {isLinked ? (
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm text-muted-foreground">
                  {t('manualAssetModal.linkedTo', { name: linkedTarget?.displayName || linkedTarget?.hostname || t('manualAssetModal.linkedUnknown') })}
                </span>
                {!readOnly && <button
                  type="button"
                  data-testid="manual-asset-unlink-button"
                  onClick={handleUnlink}
                  aria-disabled={linkBusy || undefined}
                  className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                >
                  {t('manualAssetModal.unlink')}
                </button>}
              </div>
            ) : (
              <div className="space-y-2">
                <p className="text-xs font-medium text-muted-foreground">{t('manualAssetModal.linkSectionTitle')}</p>
                <ManualAssetLinkPicker kind="device" orgId={existing.orgId} siteId={existing.siteId} busy={linkBusy} onLink={(id) => void handleLink('device', id)} />
                <ManualAssetLinkPicker kind="asset" orgId={existing.orgId} siteId={existing.siteId} busy={linkBusy} onLink={(id) => void handleLink('asset', id)} />
              </div>
            )}
          </div>
        )}

        {created && <ManualAssetCreated asset={created.asset} duplicate={created.duplicate} onOpen={openAsset} />}

        {outcomeUnknown && (
          <p data-testid="manual-asset-unknown" role="alert" className="rounded-md border border-warning/30 bg-warning/15 px-3 py-2 text-sm text-warning-ink">
            {t('manualAssetModal.created.unknown', { name: outcomeUnknown })}
          </p>
        )}

        {!created && <fieldset disabled={readOnly} data-testid="manual-asset-fields" className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            {isEdit || organizationId ? (
              <>
                <label htmlFor={`${formId}-organization`} className="mb-1 block text-sm font-medium">{t('manualAssetModal.fields.organization')}</label>
                <input
                  id={`${formId}-organization`}
                  type="text"
                  disabled
                  data-testid="manual-asset-org"
                  value={orgs.find((o) => o.id === form.orgId)?.name ?? headerOrgName ?? t(headerOrgsReading ? 'common:states.loading' : 'common:layout.org.unknown')}
                  className="w-full rounded-md border bg-muted px-3 py-2 text-sm text-muted-foreground"
                />
              </>
            ) : (
              <OrgChoice
                id={`${formId}-organization`}
                testId="manual-asset-org"
                label={t('manualAssetModal.fields.organization')}
                labelClassName="mb-1 block text-sm font-medium"
                options={orgs}
                first={{ id: '', name: t('manualAssetModal.fields.selectOrganization') }}
                value={form.orgId}
                onChange={(orgId) => setForm((f) => ({ ...f, orgId, siteId: '' }))}
                className="w-full rounded-md border bg-background px-3 py-2 text-sm"
              />
            )}
          </div>

          <div>
            <label htmlFor={`${formId}-site`} className="mb-1 block text-sm font-medium">{t('manualAssetModal.fields.site')}</label>
            <select
              id={`${formId}-site`}
              data-testid="manual-asset-site"
              value={form.siteId}
              onChange={(e) => setForm((f) => ({ ...f, siteId: e.target.value }))}
              disabled={!form.orgId}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm disabled:opacity-50"
            >
              <option value="">{t('manualAssetModal.fields.selectSite')}</option>
              {sitesForOrg.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>

          <div className="sm:col-span-2">
            <label htmlFor={`${formId}-name`} className="mb-1 block text-sm font-medium">{t('manualAssetModal.fields.name')}</label>
            <input
              id={`${formId}-name`}
              ref={nameRef}
              type="text"
              data-testid="manual-asset-name"
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              placeholder={t('manualAssetModal.fields.namePlaceholder')}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>

          <div>
            <label htmlFor={`${formId}-assetType`} className="mb-1 block text-sm font-medium">{t('manualAssetModal.fields.assetType')}</label>
            <select
              id={`${formId}-assetType`}
              data-testid="manual-asset-type"
              value={form.assetType}
              onChange={(e) => setForm((f) => ({ ...f, assetType: e.target.value as DeviceRole }))}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            >
              {DEVICE_ROLES.map((role) => (
                <option key={role} value={role}>
                  {getDeviceRoleLabel(role)}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-end gap-2 text-muted-foreground">
            {(() => {
              const Icon = getDeviceRoleIcon(form.assetType);
              return <Icon className="mb-2 h-5 w-5" aria-hidden="true" />;
            })()}
          </div>

          <div>
            <label htmlFor={`${formId}-manufacturer`} className="mb-1 block text-sm font-medium">{t('manualAssetModal.fields.manufacturer')}</label>
            <input
              id={`${formId}-manufacturer`}
              type="text"
              data-testid="manual-asset-manufacturer"
              value={form.manufacturer}
              onChange={(e) => setForm((f) => ({ ...f, manufacturer: e.target.value }))}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>

          <div>
            <label htmlFor={`${formId}-model`} className="mb-1 block text-sm font-medium">{t('manualAssetModal.fields.model')}</label>
            <input
              id={`${formId}-model`}
              type="text"
              data-testid="manual-asset-model"
              value={form.model}
              onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>

          <div>
            <label htmlFor={`${formId}-serialNumber`} className="mb-1 block text-sm font-medium">{t('manualAssetModal.fields.serialNumber')}</label>
            <input
              id={`${formId}-serialNumber`}
              type="text"
              data-testid="manual-asset-serial"
              value={form.serialNumber}
              onChange={(e) => setForm((f) => ({ ...f, serialNumber: e.target.value }))}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>

          <div>
            <label htmlFor={`${formId}-assetTag`} className="mb-1 block text-sm font-medium">{t('manualAssetModal.fields.assetTag')}</label>
            <input
              id={`${formId}-assetTag`}
              type="text"
              data-testid="manual-asset-tag"
              value={form.assetTag}
              onChange={(e) => setForm((f) => ({ ...f, assetTag: e.target.value }))}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>

          <div>
            <label htmlFor={`${formId}-purchaseDate`} className="mb-1 block text-sm font-medium">{t('manualAssetModal.fields.purchaseDate')}</label>
            <input
              id={`${formId}-purchaseDate`}
              type="date"
              data-testid="manual-asset-purchase-date"
              value={form.purchaseDate}
              onChange={(e) => setForm((f) => ({ ...f, purchaseDate: e.target.value }))}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>

          <div>
            <label htmlFor={`${formId}-location`} className="mb-1 block text-sm font-medium">{t('manualAssetModal.fields.location')}</label>
            <input
              id={`${formId}-location`}
              type="text"
              data-testid="manual-asset-location"
              value={form.location}
              onChange={(e) => setForm((f) => ({ ...f, location: e.target.value }))}
              placeholder={t('manualAssetModal.fields.locationPlaceholder')}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>

          <div
            className="relative"
            // A press on nothing names no target.
            onBlur={(e) => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setContactPickerOpen(false); }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') setContactPickerOpen(true);
              if (e.key !== 'Escape' || !contactOptionsShown) return;
              // The list closes, not the window.
              e.stopPropagation();
              closeContactPicker();
            }}
          >
            <label htmlFor={`${formId}-assignedContact`} className="mb-1 block text-sm font-medium">{t('manualAssetModal.fields.assignedContact')}</label>
            <input
              id={`${formId}-assignedContact`}
              ref={contactRef}
              type="text"
              data-testid="manual-asset-contact-search"
              value={form.assignedContactLabel || contactQuery || assignedContact?.name || assignedContact?.email || ''}
              onChange={(e) => {
                setContactQuery(e.target.value);
                setContactPickerOpen(true);
                setForm((f) => ({ ...f, assignedContactId: '', assignedContactLabel: '' }));
              }}
              onFocus={() => setContactPickerOpen(true)}
              onClick={() => setContactPickerOpen(true)}
              placeholder={t('manualAssetModal.fields.assignedContactPlaceholder')}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
            {contactOptionsShown && (
              <div
                data-testid="manual-asset-contact-options"
                // Safari focuses the window for a pressed button, which would close the list before the click.
                onMouseDown={(e) => e.preventDefault()}
                className="absolute z-10 mt-1 max-h-48 w-full overflow-y-auto rounded-md border bg-card shadow-lg"
              >
                {filteredContacts.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    data-testid={`manual-asset-contact-option-${c.id}`}
                    onClick={() => {
                      setForm((f) => ({ ...f, assignedContactId: c.id, assignedContactLabel: c.name || c.email || c.id }));
                      setContactQuery('');
                      closeContactPicker();
                    }}
                    className="flex w-full items-center px-3 py-2 text-left text-sm hover:bg-muted"
                  >
                    {c.name || c.email || c.id}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div>
            <label htmlFor={`${formId}-tags`} className="mb-1 block text-sm font-medium">{t('manualAssetModal.fields.tags')}</label>
            <input
              id={`${formId}-tags`}
              type="text"
              data-testid="manual-asset-tags"
              value={form.tags}
              onChange={(e) => setForm((f) => ({ ...f, tags: e.target.value }))}
              placeholder={t('manualAssetModal.fields.tagsPlaceholder')}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>

          <div className="sm:col-span-2">
            <label htmlFor={`${formId}-notes`} className="mb-1 block text-sm font-medium">{t('manualAssetModal.fields.notes')}</label>
            <textarea
              id={`${formId}-notes`}
              data-testid="manual-asset-notes"
              value={form.notes}
              onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
              rows={3}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>
        </fieldset>}
      </div>

      <div className="mt-4 flex justify-end gap-2 border-t pt-4">
        <button
          type="button"
          onClick={close}
          aria-disabled={busy || undefined}
          className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          {readOnly || created ? t('manualAssetModal.close') : t('manualAssetModal.cancel')}
        </button>
        {created && <button
          type="button"
          data-testid="manual-asset-open-created"
          onClick={() => openAsset(created.asset)}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('manualAssetModal.created.open')}
        </button>}
        {!readOnly && !created && <button
          type="button"
          data-testid="manual-asset-submit"
          onClick={handleSubmit}
          disabled={!canSubmit}
          // Not `disabled` while it runs, which would drop the focus.
          aria-disabled={submitting || undefined}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          {isEdit ? t('manualAssetModal.save') : t('manualAssetModal.create')}
        </button>}
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
