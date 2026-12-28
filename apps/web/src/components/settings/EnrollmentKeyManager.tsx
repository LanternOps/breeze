import { useState, useEffect, useCallback, useId, useRef } from 'react';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { useOrgStore, type Site } from '../../stores/orgStore';
import { fallbackInstallerFilename, filenameFromContentDisposition } from '@/lib/downloadFilename';
import { navigateTo } from '@/lib/navigation';
import { fetchAllSites } from '@/lib/fetchAllSites';
import AccessDenied from '../shared/AccessDenied';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { EntityLink } from '../shared/EntityLink';
import { PageHeader } from '../shared/PageHeader';
import { showToast } from '../shared/Toast';
import { runAction, ActionError } from '../../lib/runAction';
import { Trans, useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatDate, formatDateTime } from '@/lib/dateTimeFormat';
import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { destinationTarget } from '../layout/orgSwitcherDestinations';
import { useDiscardGuard } from './useDiscardGuard';
import { useStableT } from '@/lib/i18n/useStableT';
import DeleteExpiredKeysDialog, { deleteExpiredRequest, type DeleteExpiredTarget } from './DeleteExpiredKeysDialog';
import InstallerDownloadDialog, {
  type InstallerDownloadTarget,
  type InstallerPlatform,
} from './InstallerDownloadDialog';

interface EnrollmentKey {
  id: string;
  orgId: string;
  siteId: string | null;
  /** Name of the bound site (#7217) — what tells same-named Add Device keys apart. */
  siteName?: string | null;
  name: string;
  key?: string | null;
  /**
   * Redacted (null) by the API for a caller who lacks organizations:write —
   * shortCode is an enrollment-capable secret, so a read-only role never
   * receives its value. `hasShortLink` still reports whether the underlying
   * link exists, so the row can distinguish "hidden" from "never created".
   */
  shortCode?: string | null;
  hasShortLink?: boolean;
  usageCount: number;
  maxUsage: number | null;
  expiresAt: string | null;
  createdBy: string | null;
  createdAt: string;
  /**
   * Device slots across the installers minted from this key, summed over its
   * bootstrap tokens (#2992).
   *
   * A SEPARATE counter from usageCount/maxUsage, not a replacement: the modern
   * installer downloads mint no child enrollment key, so the device count the
   * operator chose lands here and nowhere else. Both get rendered; see the
   * usage cell below.
   *
   * null in TWO cases, and the API decides both — do not try to re-derive
   * either here:
   *   1. the key never produced an installer;
   *   2. every installer token under the key is one-per-DOWNLOAD rather than
   *      one-per-device (the public /s/:code and download-handle flows mint one
   *      per click), so summing them would render a denominator that grows on
   *      every click and never reaches the key's real budget.
   *
   * Case 2 is decided PER TOKEN, on `installer_bootstrap_tokens.usage_kind`
   * (#3034) — NOT by whether the key carries a `shortCode`. A shortCode does not
   * imply either answer: an operator can build a real multi-device installer
   * FROM a short-link child row (that key reports a genuine capacity), and
   * /s/:code mints a download key with no shortCode at all (that key's tokens
   * are pure click counts). Branching on `key.shortCode` here would reintroduce
   * exactly the bug #3034 fixed. See `fetchInstallerTokenUsage` in
   * routes/enrollmentKeys.ts.
   *
   * `liveConsumed` / `liveMax` (#3039) are the same sums over UNEXPIRED tokens
   * only. They drive two things below: the capacity line marks dead slots
   * instead of rendering an expired installer as "0 / 7" free capacity, and
   * `getKeyStatus` derives the row's effective status from token liveness once
   * the parent key itself is dead (the Add-Device parent is a 60-minute
   * container; its installer can live a year). Optional so a response predating
   * the field degrades to the old all-live rendering.
   */
  installerTokens?: {
    consumed: number;
    max: number;
    liveConsumed?: number;
    liveMax?: number;
  } | null;
}

interface CreateFormValues {
  orgId: string;
  siteId?: string;
  name: string;
  maxUsage?: number;
  expiresAt?: string;
}

/** `copiedId` of the key that was just made. */
const NEW_KEY = '__newly-created__';

type ModalMode = 'closed' | 'create' | 'delete';

/** "7 days" / "12 hours" / "90 minutes" in the user's locale. */
function formatDefaultDuration(minutes: number, locale: string): string {
  const [value, unit] =
    minutes % 1440 === 0
      ? [minutes / 1440, 'day']
      : minutes % 60 === 0
        ? [minutes / 60, 'hour']
        : [minutes, 'minute'];
  try {
    return new Intl.NumberFormat(locale, { style: 'unit', unit: unit as string, unitDisplay: 'long' }).format(value as number);
  } catch {
    return `${value} ${unit}${value === 1 ? '' : 's'}`;
  }
}

function KeyOrganization({ orgId, name }: { orgId: string; name?: string }) {
  const { t } = useTranslation('settings');
  return name
    ? <EntityLink kind="org" id={orgId} name={name} tone="muted" />
    : <span className="text-muted-foreground">{t('apiKeyList.organizationUnknown')}</span>;
}

export default function EnrollmentKeyManager() {
  const formId = useId();
  const { t, i18n } = useTranslation('settings');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { currentOrgId, organizations, enrollmentDefaults: storeDefaults } = useOrgStore();
  const { can } = usePermissions();
  const canWrite = can('organizations', 'write');
  const jwt = useJwtClaims();
  const isOrgSession = jwt.status === 'resolved' && jwt.claims.scope === 'organization';
  const showOrganization = !currentOrgId && organizations.length > 1;
  const [fetchedDefaults, setFetchedDefaults] = useState<{
    orgId: string;
    defaults: NonNullable<typeof storeDefaults>;
  } | null>(null);
  // Keys created this session whose device limit came from the default (the
  // API doesn't record provenance, so the hint can't outlive the page).
  const [defaultedKeyIds, setDefaultedKeyIds] = useState<Set<string>>(() => new Set());
  const [keys, setKeys] = useState<EnrollmentKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  // A 403 on the list is a permission state, not a transient failure: render
  // AccessDenied instead of an error with a Retry that can only 403 again.
  const [accessDenied, setAccessDenied] = useState(false);
  const [modalMode, setModalMode] = useState<ModalMode>('closed');
  const [selectedKey, setSelectedKey] = useState<EnrollmentKey | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [newlyCreatedKey, setNewlyCreatedKey] = useState<{ id: string; key: string; expiresAt?: string | null } | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [rotateTarget, setRotateTarget] = useState<EnrollmentKey | null>(null);
  const [downloadDropdownId, setDownloadDropdownId] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [installerTarget, setInstallerTarget] = useState<InstallerDownloadTarget | null>(null);
  const [hideExpired, setHideExpired] = useState(false);
  const [purgeConfirmOpen, setPurgeConfirmOpen] = useState(false);

  // Create form state
  const [formName, setFormName] = useState('');
  const [formMaxUsage, setFormMaxUsage] = useState('');
  const [formExpiresAt, setFormExpiresAt] = useState('');
  // Enrollment keys are unusable for `breeze-agent enroll` without a siteId
  // (the API rejects enrollment with "Enrollment key must be associated with
  // a site"), so the create form requires picking one. Org selection drives
  // the site list: a partner admin managing multiple orgs gets an explicit
  // Organization dropdown; everyone else (org-scoped token, or a partner with
  // exactly one org) is defaulted straight to the active org.
  const [formOrgId, setFormOrgId] = useState('');
  // #9616: the partner->org resolved enrollment defaults ride on the sites
  // response (same source as Add Device). The store holds those of the header's
  // organization, and only after an org-switcher fetchSites (#9876); for any
  // other case they are read here, for the organization of the form. Null until
  // they are known: the form then names no number.
  const defaultsInStore = formOrgId === currentOrgId ? storeDefaults : null;
  const enrollmentDefaults =
    defaultsInStore ?? (fetchedDefaults?.orgId === formOrgId ? fetchedDefaults.defaults : null);
  const [formSiteId, setFormSiteId] = useState('');
  const [formSites, setFormSites] = useState<Site[]>([]);
  const [sitesLoading, setSitesLoading] = useState(false);
  // Track a failed site load so the form can offer a retry instead of showing
  // the "this org has no sites" empty state — a 500 must not read as an
  // unconfigured org. The nonce lets the retry button re-run the load effect.
  const [sitesError, setSitesError] = useState(false);
  const [sitesReloadNonce, setSitesReloadNonce] = useState(0);

  // Once there is a list it stays on screen while it is read again, and an
  // older answer never replaces a newer one.
  const loadedRef = useRef(false);
  const readRef = useRef(0);
  const fetchKeys = useCallback(async (page = 1) => {
    const read = ++readRef.current;
    try {
      if (!loadedRef.current) setLoading(true);
      setError(undefined);
      const params = new URLSearchParams({ page: String(page) });
      if (hideExpired) params.set('expired', 'false');
      const response = await fetchWithAuth(`/enrollment-keys?${params.toString()}`);
      if (read !== readRef.current) return;
      if (!response.ok) {
        if (response.status === 401) {
          void navigateTo('/login', { replace: true });
          return;
        }
        if (response.status === 403) {
          setAccessDenied(true);
          return;
        }
        throw new Error(stableT('enrollmentKeys.fetchFailed'));
      }
      setAccessDenied(false);
      const data = await response.json();
      if (read !== readRef.current) return;
      const total = data.pagination?.total ?? 0;
      const limit = data.pagination?.limit ?? 50;
      const pages = Math.max(1, Math.ceil(total / limit));
      // The last key of the last page is gone: the page before is the last now.
      if ((data.data ?? []).length === 0 && page > pages) {
        await fetchKeys(pages);
        return;
      }
      loadedRef.current = true;
      setKeys(data.data ?? []);
      setTotalPages(pages);
      setCurrentPage(data.pagination?.page ?? page);
    } catch (err) {
      if (read !== readRef.current) return;
      setError(err instanceof Error ? err.message : stableT('enrollmentKeys.genericError'));
    } finally {
      if (read === readRef.current) setLoading(false);
    }
  }, [hideExpired, stableT]);

  useEffect(() => {
    fetchKeys();
  }, [fetchKeys]);

  useEffect(() => {
    if (modalMode !== 'create' || defaultsInStore || !formOrgId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetchWithAuth(
          `/orgs/sites?organizationId=${formOrgId}&includeEnrollmentDefaults=1&page=1&limit=1`,
        );
        if (!res.ok) return;
        const body = await res.json();
        if (!cancelled && body?.enrollmentDefaults) {
          setFetchedDefaults({ orgId: formOrgId, defaults: body.enrollmentDefaults });
        }
      } catch {
        // Soft-fail: the form names no number and omits the fields so the
        // server resolves them.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [modalMode, defaultsInStore, formOrgId]);

  useEffect(() => {
    if (!downloadDropdownId) return;
    const handler = () => setDownloadDropdownId(null);
    document.addEventListener('click', handler);
    return () => document.removeEventListener('click', handler);
  }, [downloadDropdownId]);

  // Load the site list for the create form's selected org.
  useEffect(() => {
    if (modalMode !== 'create' || !formOrgId) {
      setFormSites([]);
      return;
    }
    // Clear the previously-selected org's sites immediately so the
    // default-site effect falls back to '' until the correct list loads. Without
    // this, switching the Org dropdown leaves the old org's sites in place and a
    // stale siteId could be defaulted (and submitted) for the newly-picked org.
    let cancelled = false;
    setFormSites([]);
    setSitesError(false);
    setSitesLoading(true);
    fetchAllSites<Site>(`/orgs/sites?organizationId=${formOrgId}`)
      .then((list) => {
        if (cancelled) return;
        setFormSites(list);
      })
      .catch(() => {
        if (!cancelled) {
          setFormSites([]);
          setSitesError(true);
        }
      })
      .finally(() => {
        if (!cancelled) setSitesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [modalMode, formOrgId, sitesReloadNonce]);

  // Default the site selection once the list loads: first available site.
  useEffect(() => {
    if (modalMode !== 'create') return;
    if (formSiteId && formSites.some((s) => s.id === formSiteId)) return;
    setFormSiteId(formSites[0]?.id ?? '');
  }, [modalMode, formSites, formSiteId]);

  const handleCopyKey = async (key: string, id: string) => {
    try {
      await navigator.clipboard.writeText(key);
      setCopiedId(id);
      if (id === NEW_KEY) setCopyFailed(false);
      setTimeout(() => setCopiedId(null), 2000);
    } catch {
      // No clipboard, or it was refused. What was to be copied is on screen.
      setCopiedId(null);
      if (id === NEW_KEY) setCopyFailed(true);
      else showToast({ type: 'error', message: t('enrollmentKeys.shortCodeCopyFailed') });
    }
  };

  const handleOpenCreate = () => {
    setFormName('');
    setFormMaxUsage('');
    setFormExpiresAt('');
    // With several in view the person says whose key it is.
    setFormOrgId(currentOrgId ?? (organizations.length === 1 ? organizations[0]!.id : ''));
    setFormSiteId('');
    setModalMode('create');
  };

  const handleOpenDelete = (key: EnrollmentKey) => {
    setSelectedKey(key);
    setModalMode('delete');
  };

  const handleCloseModal = () => {
    setModalMode('closed');
    setSelectedKey(null);
  };

  const formDirty = modalMode === 'create' && (formName !== '' || formMaxUsage !== '' || formExpiresAt !== '');
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: formDirty, busy: submitting, onClose: handleCloseModal });

  // Standard runAction catch: 401 is the session-expiry redirect, a non-401
  // ActionError was already toasted, anything else gets the fallback toast.
  const reportActionFailure = (err: unknown, fallback: string) => {
    if (err instanceof ActionError && err.status === 401) return;
    if (!(err instanceof ActionError)) {
      showToast({ type: 'error', message: err instanceof Error ? err.message : fallback });
    }
  };

  // datetime-local values are local wall-clock time without a zone, which is
  // exactly how `new Date(value)` parses them. `min` uses the same format.
  const expiryMin = (() => {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
  })();
  const expiryInPast = formExpiresAt !== '' && new Date(formExpiresAt).getTime() <= Date.now();

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formSiteId || expiryInPast) return;
    setSubmitting(true);
    try {
      const body: Record<string, unknown> = { name: formName, siteId: formSiteId };

      // Prefer the org chosen in the form (defaults to the org switcher's
      // active org; only differs when a partner admin picked another org
      // from the form's own Organization selector).
      if (formOrgId) {
        body.orgId = formOrgId;
      } else if (currentOrgId) {
        body.orgId = currentOrgId;
      } else if (keys.length > 0) {
        body.orgId = keys[0].orgId;
      }

      // A blank field must NOT fall through to the API's own `?? 1` default:
      // that default exists for the Add Device installer flow, where max_usage
      // on the parent key is deliberately left at 1 (the device budget lives on
      // the installer's bootstrap token instead — see AddDeviceModal's
      // handleDownload comment, #2992). This standalone Create Key form has no
      // such bootstrap token, so an unset field here IS the enrollment budget,
      // and the "Unlimited"-styled placeholder must resolve to the product
      // default device count (#4126), not a single-use key.
      // #9616: blank resolves to the partner/org default (what the field's
      // placeholder says), falling back to the product default.
      // When the resolved defaults haven't loaded (or the read soft-failed) the
      // fields are OMITTED so the server resolves them: posting product values
      // would be treated as an explicit choice (and 400 against a lower
      // partner TTL cap) and would ignore the real partner/org defaults.
      const usedDefaultCount = !formMaxUsage && enrollmentDefaults !== null;
      if (formMaxUsage) {
        body.maxUsage = parseInt(formMaxUsage, 10);
      } else if (enrollmentDefaults) {
        body.maxUsage = enrollmentDefaults.deviceCount;
      }
      if (formExpiresAt) {
        body.expiresAt = new Date(formExpiresAt).toISOString();
      } else if (enrollmentDefaults) {
        // ttlMinutes, not a computed expiresAt: the server does the time math
        // and applies the partner cap to it.
        body.ttlMinutes = enrollmentDefaults.ttlMinutes;
      }

      const created = await runAction<Record<string, unknown> | null>({
        request: () =>
          fetchWithAuth('/enrollment-keys', {
            method: 'POST',
            body: JSON.stringify(body)
          }),
        errorFallback: t('enrollmentKeys.createFailed'),
        onUnauthorized: handleSessionExpired,
      });
      if (created && typeof created.key === 'string' && created.key.length > 0) {
        setCopyFailed(false);
        setNewlyCreatedKey({
          id: String(created.id),
          key: created.key,
          expiresAt: created.expiresAt as string | null | undefined,
        });
      }
      if (usedDefaultCount && created && typeof created.id === 'string') {
        const createdId = created.id;
        setDefaultedKeyIds((prev) => new Set(prev).add(createdId));
      }

      await fetchKeys(currentPage);
      handleCloseModal();
    } catch (err) {
      // runAction toasted; the create modal stays open for a retry (#3531).
      reportActionFailure(err, t('enrollmentKeys.createFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!selectedKey) return;
    setSubmitting(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/enrollment-keys/${selectedKey.id}`, {
            method: 'DELETE'
          }),
        errorFallback: t('enrollmentKeys.deleteFailed'),
        onUnauthorized: handleSessionExpired,
      });

      const deletedName = selectedKey.name;
      setNewlyCreatedKey((prev) => (prev?.id === selectedKey.id ? null : prev));
      await fetchKeys(currentPage);
      handleCloseModal();
      showToast({ message: t('enrollmentKeys.deleted', { name: deletedName }), type: 'success' });
    } catch (err) {
      // The delete modal is a fixed z-50 overlay and stays open on failure, so
      // the page `error` banner would render behind it (#3531); runAction's
      // toast is the visible outcome, and the list is not refetched.
      reportActionFailure(err, t('enrollmentKeys.deleteFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRotateKey = (key: EnrollmentKey) => {
    setRotateTarget(key);
  };

  const handleConfirmRotate = async () => {
    if (!rotateTarget) return;

    setRotateTarget(null);
    setSubmitting(true);
    try {
      const rotated = await runAction<Record<string, unknown> | null>({
        request: () =>
          fetchWithAuth(`/enrollment-keys/${rotateTarget.id}/rotate`, {
            method: 'POST',
            body: JSON.stringify({})
          }),
        errorFallback: t('enrollmentKeys.rotateFailed'),
        onUnauthorized: handleSessionExpired,
      });
      if (rotated && typeof rotated.key === 'string' && rotated.key.length > 0) {
        setCopyFailed(false);
        setNewlyCreatedKey({
          id: rotateTarget.id,
          key: rotated.key,
          expiresAt: rotated.expiresAt as string | null | undefined,
        });
      }
      await fetchKeys(currentPage);
    } catch (err) {
      // The rotate dialog has already closed, so the page banner is visible
      // here; keep it alongside runAction's toast.
      reportActionFailure(err, t('enrollmentKeys.rotateFailed'));
      if (!(err instanceof ActionError && err.status === 401)) {
        setError(err instanceof Error ? err.message : t('enrollmentKeys.rotateFailed'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmPurgeExpired = async (target: DeleteExpiredTarget & { expiredBefore: string }) => {
    setPurgeConfirmOpen(false);
    setSubmitting(true);
    try {
      await runAction<{ success: boolean; deletedCount: number }>({
        request: () => deleteExpiredRequest('POST', target),
        errorFallback: t('enrollmentKeys.purgeFailed'),
        successMessage: (data) => t('enrollmentKeys.purged', { count: data.deletedCount }),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      await fetchKeys(1);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({
          type: 'error',
          message: err instanceof Error ? err.message : t('enrollmentKeys.purgeFailed')
        });
      }
    } finally {
      setSubmitting(false);
    }
  };

  // #9615: the installer route sizes the embedded credential from `count`
  // and defaults to ONE device without it, so the row asks first (the same
  // device-count question Add Device asks) instead of downloading directly.
  const openInstallerDialog = (key: EnrollmentKey, platform: InstallerPlatform) => {
    setInstallerTarget({
      keyId: key.id,
      keyName: key.name,
      platform,
      remainingUses: key.maxUsage === null ? null : Math.max(0, key.maxUsage - key.usageCount),
    });
  };

  const handleDownloadInstaller = async (keyId: string, platform: InstallerPlatform, count: number) => {
    if (downloading) return;
    setDownloading(true);
    setError(undefined);
    try {
      const params = new URLSearchParams({ count: String(count) });
      const response = await fetchWithAuth(`/enrollment-keys/${keyId}/installer/${platform}?${params.toString()}`);

      if (!response.ok) {
        const body = await response.json().catch(() => ({ error: t('enrollmentKeys.downloadFailed') }));
        setError(body.error || t('enrollmentKeys.downloadFailedStatus', { status: response.status }));
        return;
      }

      const blob = await response.blob();
      const filename =
        filenameFromContentDisposition(response.headers.get('Content-Disposition'))
        ?? fallbackInstallerFilename(platform);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      const message = err instanceof Error ? err.message : t('enrollmentKeys.unknownError');
      setError(t('enrollmentKeys.installerFailed', { message }));
    } finally {
      setDownloading(false);
      // The dialog stays open (showing "Downloading...") until the request
      // settles; any failure then surfaces in the page's error banner.
      setInstallerTarget(null);
    }
  };

  const isExpired = (key: EnrollmentKey) =>
    key.expiresAt && new Date(key.expiresAt) < new Date();

  const isExhausted = (key: EnrollmentKey) =>
    key.maxUsage !== null && key.usageCount >= key.maxUsage;

  /**
   * Normalized liveness cut of a key's installer capacity, or null when the
   * key has no installer figure at all. Falls back to treating every token as
   * live when the API predates the live* fields, which reproduces the old
   * behavior exactly.
   */
  const installerLiveness = (key: EnrollmentKey) => {
    const tokens = key.installerTokens;
    if (!tokens || tokens.max <= 0) return null;
    return {
      ...tokens,
      liveConsumed: tokens.liveConsumed ?? tokens.consumed,
      liveMax: tokens.liveMax ?? tokens.max,
    };
  };

  const STATUS_STYLES = {
    expired: { key: 'expired', active: false, className: 'border-destructive/30 bg-destructive/15 text-destructive-ink' },
    exhausted: { key: 'exhausted', active: false, className: 'border-warning/30 bg-warning/15 text-warning-ink' },
    active: { key: 'active', active: true, className: 'border-success/30 bg-success/15 text-success-ink' },
  } as const;

  /**
   * Whether the parent key ITSELF is still a redeemable credential (CLI
   * enroll, and the gate the authenticated installer-download routes apply —
   * they 410 on an expired key). Deliberately separate from the row's
   * effective status below: the Download button must follow THIS, not the
   * token-derived badge, or an expired parent with a live installer would
   * offer a download that can only 410.
   */
  const isParentActive = (key: EnrollmentKey) => !isExpired(key) && !isExhausted(key);

  /**
   * Effective row status (#3039). The parent key's own expiry wins while the
   * parent is alive, but once it is dead a key that minted installers is
   * judged by its tokens — the things that actually enroll. Without this an
   * Add-Device row flips to "Expired" 60 minutes in while its installer keeps
   * enrolling devices for months (and vice versa: a dead installer under a
   * live-looking row).
   */
  const getKeyStatus = (key: EnrollmentKey) => {
    if (isParentActive(key)) return STATUS_STYLES.active;
    const tokens = key.installerTokens;
    // Only trust token liveness when the API actually reported it — a legacy
    // response without the live* fields falls through to the parent-based
    // status rather than guessing every token alive.
    if (
      tokens &&
      tokens.max > 0 &&
      tokens.liveMax !== undefined &&
      tokens.liveConsumed !== undefined
    ) {
      if (tokens.liveConsumed < tokens.liveMax) return STATUS_STYLES.active;
      if (tokens.liveMax > 0) return STATUS_STYLES.exhausted;
      return STATUS_STYLES.expired;
    }
    if (isExpired(key)) return STATUS_STYLES.expired;
    return STATUS_STYLES.exhausted;
  };

  // The key is shown once: whatever the page shows below, this stays until it
  // is dismissed.
  const newKeyBanner = newlyCreatedKey && (
    <div
      data-testid="new-enrollment-key"
      className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm"
    >
      <p className="font-medium text-warning-ink">
        {t('enrollmentKeys.saveNow')}
      </p>
      <code className="mt-2 block overflow-x-auto rounded bg-background px-2 py-1 font-mono text-xs">
        {newlyCreatedKey.key}
      </code>
      {newlyCreatedKey.expiresAt && (
        <p className="mt-2 text-xs">
          {t('enrollmentKeys.validUntil', { date: formatDateTime(newlyCreatedKey.expiresAt) })}
        </p>
      )}
      {copyFailed && (
        <p role="alert" className="mt-2 text-xs text-destructive-ink">{t('enrollmentKeys.copyFailed')}</p>
      )}
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          onClick={() => handleCopyKey(newlyCreatedKey.key, NEW_KEY)}
          className="rounded-md border px-2 py-1 text-xs hover:bg-muted"
        >
          {copiedId === NEW_KEY ? t('enrollmentKeys.copied') : t('enrollmentKeys.copyKey')}
        </button>
        <button
          type="button"
          onClick={() => setNewlyCreatedKey(null)}
          className="rounded-md border px-2 py-1 text-xs hover:bg-muted"
        >
          {t('enrollmentKeys.dismiss')}
        </button>
      </div>
    </div>
  );

  if (loading) {
    return (
      <div className="space-y-6">
        {newKeyBanner}
        <div className="flex items-center justify-center py-12">
          <div className="text-center">
            <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
            <p className="mt-4 text-sm text-muted-foreground">{t('enrollmentKeys.loading')}</p>
          </div>
        </div>
      </div>
    );
  }

  if (accessDenied) {
    return (
      <div className="space-y-6">
        {newKeyBanner}
        <AccessDenied testId="enrollment-keys-denied" />
      </div>
    );
  }

  if (error && keys.length === 0) {
    return (
      <div className="space-y-6">
        {newKeyBanner}
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
          <p className="text-sm text-destructive">{error}</p>
          <button
            type="button"
            onClick={() => fetchKeys()}
            className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            {t('common:actions.retry')}
          </button>
        </div>
      </div>
    );
  }

  // Whether the create form's site list reflects a completed load. Only once
  // resolved do we show the "no sites yet" empty state — otherwise it flashes
  // before the async site list has actually landed.
  const formSitesResolved = !sitesLoading && formOrgId !== '';

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('enrollmentKeys.title')}
        description={
          <>
            {/* `key` maps the literal CLI placeholder `<key/>`. Authored as a
                tag rather than plain `<key>` because <Trans> parses the value
                as markup: an unmapped `<key>` is escaped and reaches the user
                as the text "&lt;key>". HTML entities are no help either:
                <Trans> unescapes only under `shouldUnescape`, which this app
                never enables, so `&lt;key&gt;` would render verbatim too.
                See #3964. */}
            <Trans
              i18nKey="enrollmentKeys.description"
              t={t}
              components={{
                code: <code className="rounded bg-muted px-1.5 py-0.5 text-xs font-mono" />,
                key: <>{'<key>'}</>,
              }}
            />
          </>
        }
        actions={canWrite && (
        <button
          type="button"
          onClick={handleOpenCreate}
          className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
          </svg>
          {t('enrollmentKeys.createKey')}
        </button>
        )}
      />

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {newKeyBanner}

      {/* Table toolbar: hide-expired toggle + purge-expired action */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="inline-flex items-center gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            data-testid="hide-expired-toggle"
            checked={hideExpired}
            onChange={(e) => setHideExpired(e.target.checked)}
            className="h-4 w-4 rounded border"
          />
          {t('enrollmentKeys.hideExpired')}
        </label>
        {canWrite && (
          <button
            type="button"
            data-testid="delete-expired-keys"
            onClick={() => setPurgeConfirmOpen(true)}
            disabled={submitting}
            className="inline-flex h-9 items-center justify-center rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive transition hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {t('enrollmentKeys.deleteExpired')}
          </button>
        )}
      </div>

      {/* Keys Table */}
      <div className="rounded-lg border bg-card">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">{t('common:labels.name')}</th>
                {showOrganization && <th className="px-4 py-3">{t('common:labels.organization')}</th>}
                <th className="px-4 py-3">{t('common:labels.site')}</th>
                <th className="px-4 py-3">{t('enrollmentKeys.shortCode')}</th>
                <th className="px-4 py-3">{t('common:labels.status')}</th>
                <th className="px-4 py-3">{t('enrollmentKeys.usage')}</th>
                <th className="px-4 py-3">{t('enrollmentKeys.expires')}</th>
                <th className="px-4 py-3">{t('common:labels.createdAt')}</th>
                <th className="px-4 py-3 text-right">{t('common:labels.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {keys.length === 0 ? (
                <tr>
                  <td colSpan={showOrganization ? 9 : 8} className="px-4 py-8 text-center text-muted-foreground">
                    {hideExpired ? t('enrollmentKeys.emptyExpiredHidden') : t('enrollmentKeys.empty')}
                  </td>
                </tr>
              ) : (
                keys.map((key) => {
                  const status = getKeyStatus(key);
                  return (
                    <tr key={key.id} className="border-b last:border-b-0 hover:bg-muted/50">
                      <td className="px-4 py-3 font-medium">{key.name}</td>
                      {showOrganization && (
                        <td className="px-4 py-3" data-testid={`key-org-${key.id}`}>
                          <KeyOrganization orgId={key.orgId} name={organizations.find((o) => o.id === key.orgId)?.name} />
                        </td>
                      )}
                      <td className="px-4 py-3" data-testid={`key-site-${key.id}`}>
                        {key.siteId && key.siteName && can('sites', 'read')
                          ? <EntityLink kind="site" id={key.siteId} name={key.siteName} tone="muted" />
                          : key.siteName ?? '—'}
                      </td>
                      <td className="px-4 py-3">
                        {key.shortCode ? (
                          <div className="flex items-center gap-2">
                            <code className="rounded bg-muted px-1.5 py-0.5 text-xs font-mono">
                              {key.shortCode}
                            </code>
                            <button
                              type="button"
                              onClick={() => handleCopyKey(key.shortCode as string, key.id)}
                              className="text-muted-foreground hover:text-foreground"
                              title={t('enrollmentKeys.copyShortCode')}
                            >
                              {copiedId === key.id ? (
                                <svg className="h-4 w-4 text-success-ink" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                                </svg>
                              ) : (
                                <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                                </svg>
                              )}
                            </button>
                          </div>
                        ) : key.hasShortLink ? (
                          <span
                            className="text-xs text-muted-foreground italic"
                            title={t('enrollmentKeys.shortCodeHidden')}
                          >
                            {t('enrollmentKeys.shortCodeHidden')}
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${status.className}`}>
                          {t(/* i18n-dynamic */ `enrollmentKeys.status.${status.key}`)}
                        </span>
                      </td>
                      <td className="px-4 py-3 tabular-nums">
                        <div data-testid={`key-usage-${key.id}`}>
                          {key.usageCount}{key.maxUsage !== null ? ` / ${key.maxUsage}` : ''}
                        </div>
                        {defaultedKeyIds.has(key.id) && (
                          <div
                            data-testid={`key-usage-default-${key.id}`}
                            className="text-xs text-muted-foreground"
                            title={t('enrollmentKeys.usageFromDefaultTitle')}
                          >
                            {t('enrollmentKeys.usageFromDefault')}
                          </div>
                        )}
                        {/*
                          #2992 — device slots across the installers minted from
                          this key. A second line rather than a replacement for
                          the numbers above, because the two count different
                          things and neither can be folded into the other:
                          usageCount is enrollments claimed against THIS key,
                          while this is redemptions of bootstrap tokens parented
                          to it. No row is guaranteed to carry both — for the
                          Add-Device / guided-setup parents (the case the bug was
                          reported against) usageCount is inert and this line is
                          the only true statement about the installer, whereas a
                          CLI or MCP-invite key has no tokens at all and only the
                          line above means anything.
                        */}
                        {(() => {
                          /*
                            #3039 — the line distinguishes live from expired
                            capacity so a dead installer cannot read as free
                            slots:
                              - all tokens live  → "Installer devices C / M"
                                (unchanged);
                              - none live        → the totals plus an explicit
                                expired marker — the historical count stays
                                (those devices really did enroll) but the
                                capacity claim is withdrawn;
                              - mixed            → live figures first, dead
                                slots called out ("L / N live · K expired").
                          */
                          const live = installerLiveness(key);
                          if (!live) return null;
                          const label =
                            live.liveMax >= live.max
                              ? t('enrollmentKeys.installerUsage', {
                                  consumed: live.consumed,
                                  max: live.max,
                                })
                              : live.liveMax === 0
                                ? t('enrollmentKeys.installerUsageExpired', {
                                    consumed: live.consumed,
                                    max: live.max,
                                  })
                                : t('enrollmentKeys.installerUsageMixed', {
                                    liveConsumed: live.liveConsumed,
                                    liveMax: live.liveMax,
                                    expired: live.max - live.liveMax,
                                  });
                          return (
                            <div
                              className="text-xs text-muted-foreground"
                              data-testid={`key-installer-usage-${key.id}`}
                            >
                              {label}
                            </div>
                          );
                        })()}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground" data-testid={`key-expires-${key.id}`}>
                        {key.expiresAt
                          ? formatDateTime(key.expiresAt)
                          : t('enrollmentKeys.never')}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {formatDate(key.createdAt)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="relative inline-flex items-center gap-1">
                          {/* Download Installer Dropdown — gated on the PARENT
                              key being redeemable, not the token-derived row
                              status: the authenticated installer routes 410 on
                              an expired key, so a row kept "Active" by a live
                              installer token must not offer a download that
                              can only fail. */}
                          {canWrite && isParentActive(key) && key.siteId && (
                            <div className="relative">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setDownloadDropdownId(downloadDropdownId === key.id ? null : key.id);
                                }}
                                disabled={downloading}
                                className="rounded-md px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50"
                                title={t('enrollmentKeys.downloadInstaller')}
                              >
                                {downloading ? t('enrollmentKeys.downloading') : t('common:actions.download')}
                              </button>
                              {downloadDropdownId === key.id && (
                                <div className="absolute right-0 top-full z-10 mt-1 w-44 rounded-md border bg-popover py-1 shadow-md">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      openInstallerDialog(key, 'windows');
                                      setDownloadDropdownId(null);
                                    }}
                                    className="w-full px-3 py-1.5 text-left text-xs hover:bg-muted"
                                  >
                                    Windows (.msi)
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      openInstallerDialog(key, 'macos');
                                      setDownloadDropdownId(null);
                                    }}
                                    className="w-full px-3 py-1.5 text-left text-xs hover:bg-muted"
                                  >
                                    macOS (.zip)
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                          {canWrite && (
                            <>
                              <button
                                type="button"
                                onClick={() => handleRotateKey(key)}
                                disabled={submitting}
                                className="rounded-md px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50"
                              >
                                {t('enrollmentKeys.rotate')}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleOpenDelete(key)}
                                className="rounded-md px-2 py-1 text-xs text-destructive hover:bg-destructive/10"
                              >
                                {t('common:actions.delete')}
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between border-t px-4 py-3">
            <span className="text-xs text-muted-foreground">
              {t('enrollmentKeys.page', { current: currentPage, total: totalPages })}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => fetchKeys(currentPage - 1)}
                disabled={currentPage <= 1}
                className="rounded-md border px-3 py-1 text-xs disabled:opacity-40"
              >
                {t('enrollmentKeys.previous')}
              </button>
              <button
                type="button"
                onClick={() => fetchKeys(currentPage + 1)}
                disabled={currentPage >= totalPages}
                className="rounded-md border px-3 py-1 text-xs disabled:opacity-40"
              >
                {t('common:actions.next')}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Create Modal */}
      {modalMode === 'create' && (
        <Dialog
          open
          onClose={requestClose}
          title={t('enrollmentKeys.createTitle')}
          labelledBy={`${formId}-title`}
          alignTop
          dismissOnBackdrop={!formDirty}
          className="my-auto p-6"
        >
            <h2 id={`${formId}-title`} className="text-lg font-semibold">{t('enrollmentKeys.createTitle')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('enrollmentKeys.createDescription')}
            </p>
            <form onSubmit={handleCreateSubmit} className="mt-4 space-y-4">
              <div>
                <label htmlFor={`${formId}-name`} className="text-sm font-medium">{t('common:labels.name')}</label>
                <input
                  id={`${formId}-name`}
                  type="text"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  placeholder={t('enrollmentKeys.namePlaceholder')}
                  required
                  className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
                />
              </div>
              {organizations.length > 1 && (
                <div>
                  <label htmlFor={`${formId}-org`} className="text-sm font-medium">{t('common:labels.organization')}</label>
                  <select
                    id={`${formId}-org`}
                    data-testid="enrollment-key-org-select"
                    value={formOrgId}
                    onChange={(e) => {
                      setFormOrgId(e.target.value);
                      setFormSiteId('');
                    }}
                    required
                    className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
                  >
                    <option value="" disabled>{t('apiKeyForm.selectOrganization')}</option>
                    {organizations.map((org) => (
                      <option key={org.id} value={org.id}>{org.name}</option>
                    ))}
                  </select>
                </div>
              )}
              <div>
                {/* With no select to point at (the sites request failed, or the
                    org has no sites) a <label htmlFor> would name a missing id
                    (#12853), so the heading is plain text there. */}
                {formSitesResolved && (sitesError || formSites.length === 0) ? (
                  <span className="text-sm font-medium">{t('common:labels.site')}</span>
                ) : (
                  <label htmlFor={`${formId}-site`} className="text-sm font-medium">{t('common:labels.site')}</label>
                )}
                {formSitesResolved && sitesError ? (
                  <div className="mt-1 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                    {t('enrollmentKeys.sitesLoadFailed')}{' '}
                    <button
                      type="button"
                      onClick={() => setSitesReloadNonce((n) => n + 1)}
                      className="font-medium underline hover:no-underline"
                    >
                      {t('enrollmentKeys.retrySites')}
                    </button>
                  </div>
                ) : formSitesResolved && formSites.length === 0 ? (
                  <div className="mt-1 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-warning-ink">
                    {t('enrollmentKeys.noSitesForOrg')}{' '}
                    <a
                      href={isOrgSession ? '/settings/sites' : destinationTarget('sites', formOrgId)}
                      onClick={(event) => claimSamePageHashClick(event)}
                      className="font-medium underline hover:no-underline"
                    >
                      {t('enrollmentKeys.createASite')}
                    </a>
                  </div>
                ) : (
                  <select
                    id={`${formId}-site`}
                    aria-describedby={`${formId}-site-help`}
                    data-testid="enrollment-key-site-select"
                    value={formSiteId}
                    onChange={(e) => setFormSiteId(e.target.value)}
                    required
                    disabled={!formSitesResolved}
                    className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary disabled:opacity-60"
                  >
                    <option value="" disabled>{t('enrollmentKeys.selectSite')}</option>
                    {formSites.map((site) => (
                      <option key={site.id} value={site.id}>{site.name}</option>
                    ))}
                  </select>
                )}
                <p id={`${formId}-site-help`} className="mt-1 text-xs text-muted-foreground">
                  {t('enrollmentKeys.siteHelp')}
                </p>
              </div>
              <div>
                <label htmlFor={`${formId}-max-usage`} className="text-sm font-medium">{t('enrollmentKeys.maxUsage')}</label>
                <input
                  id={`${formId}-max-usage`}
                  aria-describedby={`${formId}-max-usage-help`}
                  type="number"
                  value={formMaxUsage}
                  onChange={(e) => setFormMaxUsage(e.target.value)}
                  placeholder={enrollmentDefaults
                    ? t('enrollmentKeys.defaultDeviceLimit', { count: enrollmentDefaults.deviceCount })
                    : t('enrollmentKeys.defaultDeviceLimitUnread')}
                  min={1}
                  className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
                />
                <p id={`${formId}-max-usage-help`} className="mt-1 text-xs text-muted-foreground">
                  {t('enrollmentKeys.maxUsageHelp')}
                </p>
              </div>
              <div>
                <label htmlFor={`${formId}-expires-at`} className="text-sm font-medium">{t('enrollmentKeys.expiresAt')}</label>
                <input
                  id={`${formId}-expires-at`}
                  aria-describedby={`${formId}-expires-at-help`}
                  type="datetime-local"
                  data-testid="enrollment-key-expires-at"
                  value={formExpiresAt}
                  min={expiryMin}
                  aria-invalid={expiryInPast}
                  onChange={(e) => setFormExpiresAt(e.target.value)}
                  className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
                />
                <p id={`${formId}-expires-at-help`} className="mt-1 text-xs text-muted-foreground">
                  {enrollmentDefaults
                    ? t('enrollmentKeys.expiresAtHelp', {
                        duration: formatDefaultDuration(enrollmentDefaults.ttlMinutes, i18n.language),
                      })
                    : t('enrollmentKeys.expiresAtHelpUnread')}
                </p>
                {expiryInPast && (
                  <p role="alert" className="mt-1 text-xs text-destructive">
                    {t('enrollmentKeys.expiresAtPast')}
                  </p>
                )}
              </div>
              <div className="flex justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={handleCloseModal}
                  disabled={submitting}
                  className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {t('common:actions.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={submitting || !formName.trim() || !formSiteId || sitesLoading || expiryInPast}
                  className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {submitting ? t('enrollmentKeys.creating') : t('enrollmentKeys.createKey')}
                </button>
              </div>
            </form>
        </Dialog>
      )}
      {discardDialog}

      <ConfirmDialog
        open={modalMode === 'delete' && selectedKey !== null}
        onClose={() => { if (!submitting) handleCloseModal(); }}
        onConfirm={() => void handleConfirmDelete()}
        title={t('enrollmentKeys.deleteTitle')}
        message={
          <>
            <Trans i18nKey="enrollmentKeys.deleteConfirm" t={t} values={{ name: selectedKey?.name }} components={{ name: <span className="font-medium" /> }} />{' '}
            {t('enrollmentKeys.deleteWarning')}
          </>
        }
        confirmLabel={t('enrollmentKeys.deleteKey')}
        isLoading={submitting}
      />
      <InstallerDownloadDialog
        target={installerTarget}
        downloading={downloading}
        onCancel={() => setInstallerTarget(null)}
        onConfirm={(target, count) => {
          void handleDownloadInstaller(target.keyId, target.platform, count);
        }}
      />
      <ConfirmDialog
        open={rotateTarget !== null}
        onClose={() => setRotateTarget(null)}
        onConfirm={handleConfirmRotate}
        title={t('enrollmentKeys.rotateTitle')}
        message={t('enrollmentKeys.rotateConfirm', { name: rotateTarget?.name })}
        confirmLabel={t('enrollmentKeys.rotateKey')}
        variant="warning"
        isLoading={submitting}
        confirmTestId="confirm-rotate-key"
        dialogTestId="rotate-key-dialog"
      >
        {rotateTarget && (
          <ul className="list-disc space-y-1 pl-5 text-sm">
            <li>{t('enrollmentKeys.rotateStopsKey')}</li>
            <li>{t('enrollmentKeys.rotateStopsInstallers')}</li>
            {(rotateTarget.hasShortLink || rotateTarget.shortCode) && <li>{t('enrollmentKeys.rotateStopsLink')}</li>}
            <li>{t('enrollmentKeys.rotateResetsUses')}</li>
            {rotateTarget.expiresAt && new Date(rotateTarget.expiresAt) <= new Date() && (
              <li>{t('enrollmentKeys.rotateExpired')}</li>
            )}
          </ul>
        )}
      </ConfirmDialog>
      {purgeConfirmOpen && (
        <DeleteExpiredKeysDialog
          onClose={() => setPurgeConfirmOpen(false)}
          onConfirm={(target) => void handleConfirmPurgeExpired(target)}
          organization={
            currentOrgId
              ? { id: currentOrgId, name: organizations.find((o) => o.id === currentOrgId)?.name ?? '' }
              : null
          }
          canChooseAll={!currentOrgId || organizations.length > 1}
          isLoading={submitting}
        />
      )}
    </div>
  );
}
