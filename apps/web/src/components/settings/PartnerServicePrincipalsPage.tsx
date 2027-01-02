import '@/lib/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { formatNumber } from '@/lib/i18n/format';
import { handleActionError, runAction } from '../../lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { PageHeader } from '../shared/PageHeader';
import { useListFocus } from '../shared/list/useListFocus';
import MissingFieldsHint from '../shared/MissingFieldsHint';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import { showToast } from '../shared/Toast';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import {
  PARTNER_SERVICE_PRINCIPAL_READ_SCOPES,
  PARTNER_SERVICE_PRINCIPAL_SCOPES,
  PARTNER_SERVICE_PRINCIPAL_SCOPE_PRESETS,
  partnerServicePrincipalScopeI18nKey,
} from '@breeze/shared';
import { useDiscardGuard } from './useDiscardGuard';
import { useOpenAfterRead } from './useOpenAfterRead';
import PrincipalKeys, { dateTime, isPast, shownStatus, type PrincipalKey } from './PrincipalKeys';
import { useSortedPages } from './useSortedPages';
import { UserLink } from '../remote/UserLink';
import { ListPager } from '../shared/list/ListPager';
import { ListSortSelect } from '../shared/list/ListSortSelect';

// The scope registry, task-named presets and scope ordering live in
// @breeze/shared (#8173) so this dialog cannot drift from the API's allowlist.
const READ_SCOPES = PARTNER_SERVICE_PRINCIPAL_READ_SCOPES;
const AVAILABLE_SCOPES = PARTNER_SERVICE_PRINCIPAL_SCOPES;

type Principal = {
  id: string;
  name: string;
  description: string | null;
  status: 'active' | 'disabled';
  scopes: string[];
  expiresAt: string | null;
  sourceCidrs: string[];
  // The user who created the principal. Only they may issue or rotate its
  // keys or widen it (the API answers 403 SERVICE_PRINCIPAL_OWNER_REQUIRED to
  // anyone else); name is null when the owner's user row isn't visible.
  owner: { id: string; name: string | null };
  keys: PrincipalKey[];
};

type PrincipalDraft = {
  name: string;
  description: string;
  scopes: string[];
  expiresAt: string;
  sourceCidrs: string;
};

const EMPTY_DRAFT: PrincipalDraft = {
  name: '', description: '', scopes: [...READ_SCOPES], expiresAt: '', sourceCidrs: '',
};

// The limits of a new key's rate limit in the API's issueKeySchema.
const RATE_LIMIT_MIN = 1;
const RATE_LIMIT_MAX = 10000;

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

// <input type="datetime-local"> reads and writes wall-clock time in the
// browser's zone, so seed it with the local time of the stored instant.
function toDateTimeLocal(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function principalPayload(draft: PrincipalDraft) {
  return {
    name: draft.name.trim(),
    description: draft.description.trim() || null,
    scopes: draft.scopes,
    expiresAt: draft.expiresAt ? new Date(draft.expiresAt).toISOString() : null,
    sourceCidrs: draft.sourceCidrs.split(/[\n,]/).map((value) => value.trim()).filter(Boolean),
  };
}

// An edit sends only the fields the user changed. Re-sending an untouched
// expiry would truncate it to the minute, and the API treats any later expiry
// or other loosening as an owner-only change.
function changedFields(draft: PrincipalDraft, original: PrincipalDraft) {
  const next = principalPayload(draft);
  const before = principalPayload(original);
  const changed: Partial<ReturnType<typeof principalPayload>> = {};
  if (next.name !== before.name) changed.name = next.name;
  if (next.description !== before.description) changed.description = next.description;
  if ([...next.scopes].sort().join() !== [...before.scopes].sort().join()) changed.scopes = next.scopes;
  if (draft.expiresAt !== original.expiresAt) changed.expiresAt = next.expiresAt;
  if (next.sourceCidrs.join() !== before.sourceCidrs.join()) changed.sourceCidrs = next.sourceCidrs;
  return changed;
}

// Mirrors the expiry / source-CIDR half of the API's patchWidensPrincipal:
// pushing out or clearing an existing expiry, or clearing or adding to an
// existing CIDR list, is owner-only. (Scope additions are blocked at the
// checkbox, re-enabling at its button.)
function editLoosensRestrictions(draft: PrincipalDraft, original: PrincipalDraft): boolean {
  if (original.expiresAt && draft.expiresAt !== original.expiresAt) {
    if (!draft.expiresAt || new Date(draft.expiresAt).getTime() > new Date(original.expiresAt).getTime()) return true;
  }
  const before = principalPayload(original).sourceCidrs;
  const next = principalPayload(draft).sourceCidrs;
  if (before.length > 0 && (next.length === 0 || next.some((cidr) => !before.includes(cidr)))) return true;
  return false;
}

export default function PartnerServicePrincipalsPage() {
  const { t } = useTranslation('settings');
  const currentUserId = useAuthStore((state) => state.user?.id);
  // Every write here asks for both. Absent = capable, as on the other pages.
  const canManagePartnerWide = useAuthStore((state) => state.user?.canManagePartnerWide ?? true);
  const { can } = usePermissions();
  const canManage = can('organizations', 'write') && canManagePartnerWide;
  const [principals, setPrincipals] = useState<Principal[]>([]);
  // Only the first load replaces the page; a later one leaves the list where it is.
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const requestRef = useRef(0);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [editing, setEditing] = useState<Principal | 'new' | null>(null);
  const [draft, setDraft] = useState<PrincipalDraft>(EMPTY_DRAFT);
  const [originalDraft, setOriginalDraft] = useState<PrincipalDraft>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);
  const expiresAtRef = useRef<HTMLInputElement>(null);
  const [expiryIncomplete, setExpiryIncomplete] = useState(false);
  const [issueTarget, setIssueTarget] = useState<Principal | null>(null);
  const [keyName, setKeyName] = useState('');
  const [keyExpiresAt, setKeyExpiresAt] = useState('');
  const [keyRateLimit, setKeyRateLimit] = useState('');
  const [keyErrors, setKeyErrors] = useState<{ expiresAt?: boolean; rateLimit?: boolean }>({});
  const keyExpiresAtRef = useRef<HTMLInputElement>(null);
  const keyRateLimitRef = useRef<HTMLInputElement>(null);
  const [issuing, setIssuing] = useState(false);
  const [rotatingKeyId, setRotatingKeyId] = useState<string | null>(null);
  const [question, setQuestion] = useState<
    | { action: 'disable'; principal: Principal }
    | { action: 'rotate' | 'revoke'; principal: Principal; key: PrincipalKey }
    | null
  >(null);
  // The question stays until the server has answered, and after a refusal.
  const [answering, setAnswering] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);
  // One one-time key at a time: a second would replace the first on screen.
  const keyBusy = issuing || rotatingKeyId !== null || newKey !== null;
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyKey = async () => {
    if (!newKey) return;
    try {
      await navigator.clipboard.writeText(newKey);
      setCopyFailed(false);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // No clipboard, or it was refused. The key stays on screen to copy by hand.
      setCopied(false);
      setCopyFailed(true);
    }
  };

  // enrollment-keys:write mints device-join credentials, so the API returns 403
  // and a SQL CHECK rejects the row unless the principal carries both a future
  // expiry and a non-empty source-CIDR allowlist. Gate Save on the same pair so
  // the operator sees the requirement before the request fails.
  const writeScopeMissingRestrictions = draft.scopes.includes('enrollment-keys:write') && (
    !draft.expiresAt || !draft.sourceCidrs.split(/[\n,]/).some((value) => value.trim().length > 0)
  );

  // The rows as they were read last, for a question that waited for that.
  const latest = useRef(principals);
  latest.current = principals;
  const { savedThenRead, openAfterRead: openWhenRead } = useOpenAfterRead();
  // The question that waits for a read. It is asked after a failed one too; a later press takes its place.
  const waitingQuestion = useRef<(() => void) | null>(null);
  const openAfterRead = (id: string | null, open: () => void) => {
    waitingQuestion.current = null;
    openWhenRead(id, open);
  };

  /** False when it failed; the page says so. */
  const load = useCallback(async (): Promise<boolean> => {
    const request = ++requestRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const response = await fetchWithAuth('/partner-service-principals');
      if (request !== requestRef.current) return true;
      if (response.status === 401) {
        UNAUTHORIZED();
        return false;
      }
      if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
      const body = await response.json() as { data?: Principal[] };
      if (request !== requestRef.current) return true;
      latest.current = body.data ?? [];
      setPrincipals(latest.current);
      setLoaded(true);
      return true;
    } catch (err) {
      if (request === requestRef.current) setLoadError(loadErrorFromThrown(err));
      return false;
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, []);
  /** Reads the list behind a change. `waitFor`: the row that does not show all of it before. */
  const readAgain = (waitFor: string | null = null) => {
    const read = load();
    const request = requestRef.current;
    void savedThenRead(waitFor, read);
    void read.then((ok) => { if (!ok && request === requestRef.current) waitingQuestion.current?.(); });
  };

  useEffect(() => { void load(); }, [load]);

  const list = useSortedPages({ rows: principals, testId: 'service-principals', valueOf: { name: (principal: Principal) => principal.name, expires: (principal: Principal) => (principal.expiresAt ? Date.parse(principal.expiresAt) : null) } });

  // UX only: the API enforces ownership. These helpers just keep the page
  // from offering actions that can only come back 403.
  const isOwner = (principal: Principal) => Boolean(currentUserId) && principal.owner?.id === currentUserId;
  const ownerName = (principal: Principal) => principal.owner?.name ?? t('partnerServicePrincipals.unknownOwner');

  // Why Issue or Rotate is off, or undefined. Disabled and expired come first: they stop the owner too.
  const issueBlocked = (principal: Principal) => {
    if (principal.status === 'disabled') return t('partnerServicePrincipals.principalDisabledTooltip');
    if (isPast(principal.expiresAt)) return t('partnerServicePrincipals.principalExpiredTooltip');
    return isOwner(principal) ? undefined : t('partnerServicePrincipals.ownerOnlyTooltip', { owner: ownerName(principal) });
  };
  const rotateBlocked = (principal: Principal, key: PrincipalKey) =>
    principal.status !== 'disabled' && isPast(key.expiresAt) && !isPast(principal.expiresAt)
      ? t('partnerServicePrincipals.keyExpiredTooltip')
      : issueBlocked(principal);

  const closeReveal = () => { setNewKey(null); setCopied(false); setCopyFailed(false); };
  // The button that asked for the key is off while the key is shown, so the
  // window cannot give the focus back to it by itself.
  const issueOpener = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (newKey !== null || !issueOpener.current) return;
    if (document.activeElement === document.body) issueOpener.current.focus();
    issueOpener.current = null;
  }, [newKey]);
  const openIssue = (principal: Principal, opener: HTMLButtonElement) => {
    issueOpener.current = opener;
    setIssueTarget(principal);
    setKeyName('');
    setKeyExpiresAt('');
    setKeyRateLimit('');
    setKeyErrors({});
  };
  const openCreate = () => { setExpiryIncomplete(false); setEditing('new'); setDraft(EMPTY_DRAFT); setOriginalDraft(EMPTY_DRAFT); };
  const openEdit = (principal: Principal) => {
    const seeded: PrincipalDraft = {
      name: principal.name,
      description: principal.description ?? '',
      scopes: [...principal.scopes],
      expiresAt: principal.expiresAt ? toDateTimeLocal(principal.expiresAt) : '',
      sourceCidrs: principal.sourceCidrs.join('\n'),
    };
    setExpiryIncomplete(false);
    setEditing(principal);
    setDraft(seeded);
    setOriginalDraft(seeded);
  };

  /** The row shows what the server saved, before the list is read again. Owner and keys are not in its answer. */
  const showSaved = (id: string, saved: Partial<Principal>) => {
    const { name, description, status, scopes, expiresAt, sourceCidrs } = saved;
    const told = Object.entries({ name, description, status, scopes, expiresAt, sourceCidrs }).filter(([, value]) => value !== undefined);
    setPrincipals((shown) => shown.map((row) => (row.id === id ? { ...row, ...Object.fromEntries(told) } : row)));
  };
  const showRevoked = (principalId: string, keyId: string) =>
    setPrincipals((shown) => shown.map((row) => (row.id === principalId
      ? { ...row, keys: row.keys.map((key) => (key.id === keyId ? { ...key, status: 'revoked' } : key)) }
      : row)));

  const savePrincipal = async () => {
    if (saving || !editing || !draft.name.trim() || draft.scopes.length === 0) return;
    // A half-typed date reads as '', which would be saved as "no expiry".
    const incomplete = Boolean(expiresAtRef.current?.validity.badInput);
    setExpiryIncomplete(incomplete);
    if (incomplete) return;
    const creating = editing === 'new';
    const payload = creating ? principalPayload(draft) : changedFields(draft, originalDraft);
    if (!creating && Object.keys(payload).length === 0) {
      setEditing(null);
      return;
    }
    setSaving(true);
    try {
      const saved = await runAction<{ data?: Partial<Principal> } | null>({
        request: () => fetchWithAuth(
          creating ? '/partner-service-principals' : `/partner-service-principals/${editing.id}`,
          { method: creating ? 'POST' : 'PATCH', body: JSON.stringify(payload) },
        ),
        errorFallback: t('partnerServicePrincipals.saveFailed'),
        onUnauthorized: UNAUTHORIZED,
      });
      // The window goes, the row shows what was saved, then the message; the list is read behind them.
      setEditing(null);
      if (!creating) showSaved(editing.id, { ...payload, ...saved?.data });
      showToast({ type: 'success', message: creating ? t('partnerServicePrincipals.created') : t('partnerServicePrincipals.updated') });
      readAgain();
    } catch (error) {
      handleActionError(error, t('partnerServicePrincipals.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  // Enable is on the page and has no question: a second press must not send it again.
  const changingStatus = useRef(new Set<string>());
  const setPrincipalStatus = async (principal: Principal, status: 'active' | 'disabled') => {
    if (changingStatus.current.has(principal.id)) return;
    changingStatus.current.add(principal.id);
    const failed = status === 'active' ? t('partnerServicePrincipals.enableFailed') : t('partnerServicePrincipals.disableFailed');
    try {
      await runAction({
        request: () => fetchWithAuth(`/partner-service-principals/${principal.id}`, {
          method: 'PATCH', body: JSON.stringify({ status }),
        }),
        errorFallback: failed,
        onUnauthorized: UNAUTHORIZED,
      });
      if (status === 'disabled') setQuestion(null);
      showSaved(principal.id, { status });
      showToast({ type: 'success', message: status === 'active' ? t('partnerServicePrincipals.enabled') : t('partnerServicePrincipals.disabled') });
      readAgain();
    } catch (error) {
      handleActionError(error, failed);
    } finally {
      changingStatus.current.delete(principal.id);
    }
  };

  const issueKey = async () => {
    // A refusal answers fast, so without the in-flight guard a double-click
    // sent two requests and toasted the same refusal twice (#8368).
    if (!issueTarget || !keyName.trim() || keyBusy) return;
    // A half-typed date or number reads as '' in its input; only `validity`
    // tells it from a field left empty, which asks for no expiry or the default.
    const rateLimit = Number(keyRateLimit);
    const errors = {
      expiresAt: Boolean(keyExpiresAtRef.current?.validity.badInput)
        || (keyExpiresAt !== '' && !(new Date(keyExpiresAt).getTime() > Date.now())),
      rateLimit: Boolean(keyRateLimitRef.current?.validity.badInput)
        || (keyRateLimit !== '' && !(Number.isInteger(rateLimit) && rateLimit >= RATE_LIMIT_MIN && rateLimit <= RATE_LIMIT_MAX)),
    };
    setKeyErrors(errors);
    if (errors.expiresAt || errors.rateLimit) return;
    setIssuing(true);
    try {
      const issued = await runAction<{ key: string }>({
        request: () => fetchWithAuth(`/partner-service-principals/${issueTarget.id}/keys`, {
          method: 'POST',
          body: JSON.stringify({
            name: keyName.trim(),
            ...(keyExpiresAt ? { expiresAt: new Date(keyExpiresAt).toISOString() } : {}),
            ...(keyRateLimit ? { rateLimit } : {}),
          }),
        }),
        errorFallback: t('partnerServicePrincipals.issueFailed'),
        onUnauthorized: UNAUTHORIZED,
      });
      setIssueTarget(null);
      setNewKey(issued.key);
      showToast({ type: 'success', message: t('partnerServicePrincipals.issued') });
      readAgain(issueTarget.id);
    } catch (error) {
      handleActionError(error, t('partnerServicePrincipals.issueFailed'));
    } finally {
      setIssuing(false);
    }
  };

  const rotateKey = async (principal: Principal, key: PrincipalKey) => {
    // A second rotate of the same key would hit an already-rotated key.
    if (keyBusy) return;
    setRotatingKeyId(key.id);
    issueOpener.current = null;
    try {
      const rotated = await runAction<{ key: string }>({
        request: () => fetchWithAuth(`/partner-service-principals/${principal.id}/keys/${key.id}/rotate`, { method: 'POST' }),
        errorFallback: t('partnerServicePrincipals.rotateFailed'),
        onUnauthorized: UNAUTHORIZED,
      });
      setQuestion(null);
      setNewKey(rotated.key);
      showRevoked(principal.id, key.id);
      showToast({ type: 'success', message: t('partnerServicePrincipals.rotated') });
      readAgain(principal.id);
    } catch (error) {
      handleActionError(error, t('partnerServicePrincipals.rotateFailed'));
    } finally {
      setRotatingKeyId(null);
    }
  };

  const revokeKey = async (principal: Principal, key: PrincipalKey) => {
    try {
      await runAction({
        request: () => fetchWithAuth(`/partner-service-principals/${principal.id}/keys/${key.id}`, { method: 'DELETE' }),
        errorFallback: t('partnerServicePrincipals.revokeFailed'),
        onUnauthorized: UNAUTHORIZED,
      });
      setQuestion(null);
      showRevoked(principal.id, key.id);
      showToast({ type: 'success', message: t('partnerServicePrincipals.revoked') });
      readAgain();
    } catch (error) {
      handleActionError(error, t('partnerServicePrincipals.revokeFailed'));
    }
  };

  const answerQuestion = async () => {
    if (!question || answering) return;
    setAnswering(true);
    if (question.action === 'disable') await setPrincipalStatus(question.principal, 'disabled');
    else if (question.action === 'rotate') await rotateKey(question.principal, question.key);
    else await revokeKey(question.principal, question.key);
    setAnswering(false);
  };

  // The question names every key that stops, also one that was just made. After a failed read it names
  // the keys that are there, and the page says that they may be old: nobody has to wait to disable one.
  const askDisable = ({ id }: Principal) => {
    const ask = () => {
      waitingQuestion.current = null;
      const principal = latest.current.find((row) => row.id === id);
      if (principal) setQuestion({ action: 'disable', principal });
    };
    if (loadError) { ask(); return; }
    waitingQuestion.current = ask;
    openWhenRead(id, ask);
  };

  const questionMessage = () => {
    if (!question) return '';
    if (question.action !== 'disable') {
      const names = { name: question.key.name, principal: question.principal.name };
      return question.action === 'rotate'
        ? t('partnerServicePrincipals.rotateConfirm', names)
        : t('partnerServicePrincipals.revokeConfirm', names);
    }
    const name = question.principal.name;
    const keys = question.principal.keys.filter((key) => key.status === 'active').map((key) => key.name).join(', ');
    return keys
      ? t('partnerServicePrincipals.disableConfirm', { name, keys })
      : t('partnerServicePrincipals.disableConfirmNoKeys', { name });
  };

  const editGuard = useDiscardGuard({
    dirty: editing !== null && JSON.stringify(draft) !== JSON.stringify(originalDraft),
    busy: saving,
    onClose: () => setEditing(null),
  });
  const issueGuard = useDiscardGuard({
    dirty: issueTarget !== null && (keyName !== '' || keyExpiresAt !== '' || keyRateLimit !== ''),
    busy: issuing,
    onClose: () => setIssueTarget(null),
  });

  const missingFields = [
    ...(draft.name.trim() ? [] : [t('partnerServicePrincipals.name')]),
    ...(draft.scopes.length > 0 ? [] : [t('partnerServicePrincipals.scopes')]),
  ];
  const editingNonOwner = editing && editing !== 'new' && !isOwner(editing) ? editing : null;
  const nonOwnerLoosens = editingNonOwner !== null && editLoosensRestrictions(draft, originalDraft);

  // Keep the one-time secret outside list-state branches. A slow or failed
  // refresh must never unmount the reveal before the user explicitly closes it.
  const focusRoot = useRef<HTMLDivElement>(null);
  useListFocus(focusRoot, t('partnerServicePrincipals.title'));

  // Only Done closes it: the key cannot be shown again.
  const keyReveal = newKey && <Dialog open onClose={() => {}} title={t('partnerServicePrincipals.copyNow')} labelledBy="key-reveal-title" className="space-y-4 p-6"><h2 id="key-reveal-title" className="font-semibold">{t('partnerServicePrincipals.copyNow')}</h2><p className="text-sm text-muted-foreground">{t('partnerServicePrincipals.oneTimeWarning')}</p><pre className="select-all overflow-x-auto rounded bg-muted p-3 text-sm">{newKey}</pre>{copyFailed && <p role="alert" className="text-sm text-destructive">{t('partnerServicePrincipals.copyFailed')}</p>}<div className="flex justify-end gap-2"><button data-testid="copy-key" className="inline-flex items-center gap-1.5 rounded border px-3 py-2" onClick={() => void copyKey()}>{copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}{copied ? t('partnerServicePrincipals.copied') : t('partnerServicePrincipals.copy')}</button><button data-testid="close-key-reveal" className="rounded bg-primary px-3 py-2 text-primary-foreground" onClick={closeReveal}>{t('partnerServicePrincipals.done')}</button></div></Dialog>;

  const failure = loadError && !loading
    ? <LoadErrorState error={loadError} onRetry={() => readAgain()} title={t('partnerServicePrincipals.loadFailed')} testId="service-principals-error" />
    : null;

  if (!loaded) {
    return <div ref={focusRoot}><StateRegion label={t('partnerServicePrincipals.title')}>
      {failure
        ? failure
        : <p role="status" data-state-loading="" className="py-10 text-center text-muted-foreground">{t('partnerServicePrincipals.loading')}</p>}
    </StateRegion>{keyReveal}</div>;
  }

  return <div ref={focusRoot}><StateRegion label={t('partnerServicePrincipals.title')}><div className="space-y-6" data-testid="partner-service-principals-page">
    <PageHeader
      title={t('partnerServicePrincipals.title')}
      description={t('partnerServicePrincipals.description')}
      actions={canManage && <button data-testid="create-principal" className="rounded bg-primary px-4 py-2 text-sm text-primary-foreground" onClick={() => openAfterRead(null, openCreate)}>{t('partnerServicePrincipals.create')}</button>}
    />

    {failure}

    {principals.length === 0 && <p className="rounded border p-6 text-center text-muted-foreground">{t('partnerServicePrincipals.empty')}</p>}
    {principals.length > 1 && <ListSortSelect
      {...list.sortSelect}
      options={[{ key: 'name', label: t('partnerServicePrincipals.name') }, { key: 'expires', label: t('partnerServicePrincipals.expiresAt') }]}
      className="max-w-sm"
    />}
    {list.pageRows.map((principal) => <section key={principal.id} data-focus-row={principal.id} className="rounded-lg border bg-card p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><h2 className="font-semibold">{principal.name}</h2><p className="text-sm text-muted-foreground">{principal.description}</p><span data-testid={`principal-status-${principal.id}`} className="text-xs uppercase">{t(/* i18n-dynamic */ `partnerServicePrincipals.statuses.${shownStatus(principal)}`)}</span>
          <p className="mt-1 text-xs text-muted-foreground" data-testid={`principal-expiry-${principal.id}`}>{principal.expiresAt === null
            ? t('partnerServicePrincipals.neverExpires')
            : isPast(principal.expiresAt)
              ? t('partnerServicePrincipals.expiredOn', { date: dateTime(principal.expiresAt) })
              : t('partnerServicePrincipals.expiresOn', { date: dateTime(principal.expiresAt) })}</p>
          <p className="mt-1 text-xs text-muted-foreground" data-testid={`principal-owner-${principal.id}`}>{t('partnerServicePrincipals.owner')}: {principal.owner?.name
            ? <UserLink id={principal.owner.id} name={principal.owner.name} />
            : <span className="text-foreground">{ownerName(principal)}</span>}</p>
          <div className="mt-2 flex flex-wrap items-center gap-1" data-testid={`principal-scopes-${principal.id}`}>
            <span className="text-xs text-muted-foreground">{t('partnerServicePrincipals.scopes')}:</span>
            {principal.scopes.length === 0
              ? <span className="text-xs text-muted-foreground">{t('partnerServicePrincipals.noScopes')}</span>
              : principal.scopes.map((scope) => <span key={scope} className="rounded-full border bg-muted px-2 py-0.5 font-mono text-xs">{scope}</span>)}
          </div>
        </div>
        {canManage && <div className="flex gap-2">
          <button data-testid={`edit-principal-${principal.id}`} className="rounded border px-3 py-1.5 text-sm" onClick={() => openAfterRead(null, () => openEdit(principal))}>{t('partnerServicePrincipals.edit')}</button>
          {principal.status === 'active' && <button data-testid={`disable-principal-${principal.id}`} className="rounded border px-3 py-1.5 text-sm" onClick={() => askDisable(principal)}>{t('partnerServicePrincipals.disable')}</button>}
          {principal.status === 'disabled' && <span title={isOwner(principal) ? undefined : t('partnerServicePrincipals.ownerOnlyEnableTooltip', { owner: ownerName(principal) })}><button data-testid={`enable-principal-${principal.id}`} disabled={!isOwner(principal)} className="rounded border px-3 py-1.5 text-sm disabled:cursor-not-allowed disabled:opacity-50" onClick={() => void setPrincipalStatus(principal, 'active')}>{t('partnerServicePrincipals.enable')}</button></span>}
          <span title={issueBlocked(principal)}><button data-testid={`issue-key-${principal.id}`} disabled={issueBlocked(principal) !== undefined || keyBusy} className="rounded border px-3 py-1.5 text-sm disabled:cursor-not-allowed disabled:opacity-50" onClick={({ currentTarget }) => openAfterRead(null, () => openIssue(principal, currentTarget))}>{t('partnerServicePrincipals.issueKey')}</button></span>
        </div>}
      </div>
      <PrincipalKeys
        principal={principal}
        actions={canManage ? (key) => key.status === 'active' && <><span title={rotateBlocked(principal, key)}><button data-testid={`rotate-key-${key.id}`} disabled={rotateBlocked(principal, key) !== undefined || keyBusy} className="underline disabled:cursor-not-allowed disabled:no-underline disabled:opacity-50" onClick={() => openAfterRead(null, () => setQuestion({ action: 'rotate', principal, key }))}>{t('partnerServicePrincipals.rotate')}</button></span><button data-testid={`revoke-key-${key.id}`} className="underline" onClick={() => openAfterRead(null, () => setQuestion({ action: 'revoke', principal, key }))}>{t('partnerServicePrincipals.revoke')}</button></> : undefined}
      />
    </section>)}
    {list.pager && <ListPager {...list.pager} />}

    {editing && <Dialog open onClose={editGuard.requestClose} dismissOnBackdrop={false} title={editing === 'new' ? t('partnerServicePrincipals.create') : t('partnerServicePrincipals.edit')} labelledBy="principal-dialog-title"><div data-testid="principal-dialog" className="flex max-h-[calc(100vh-4rem)] flex-col gap-4 p-6">
      <div data-testid="principal-dialog-body" className="min-h-0 flex-1 space-y-4 overflow-y-auto">
      <h2 id="principal-dialog-title" className="font-semibold">{editing === 'new' ? t('partnerServicePrincipals.create') : t('partnerServicePrincipals.edit')}</h2>
      <label className="block text-sm">{t('partnerServicePrincipals.name')}<input className="mt-1 w-full rounded border bg-background p-2" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label>
      <label className="block text-sm">{t('partnerServicePrincipals.principalDescription')}<textarea className="mt-1 w-full rounded border bg-background p-2" value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} /></label>
      <fieldset><legend className="text-sm">{t('partnerServicePrincipals.scopes')}</legend>{editingNonOwner && <p data-testid="owner-only-edit-notice" className="mt-1 text-xs text-muted-foreground">{t('partnerServicePrincipals.ownerOnlyEditNotice', { owner: ownerName(editingNonOwner) })}</p>}{editing === 'new' && <div className="mt-2" data-testid="scope-presets">
        <p className="text-xs text-muted-foreground">{t('partnerServicePrincipals.presetsHint')}</p>
        <div className="mt-1 flex flex-wrap gap-1">{PARTNER_SERVICE_PRINCIPAL_SCOPE_PRESETS.map((preset) => <button key={preset.id} type="button" data-testid={`scope-preset-${preset.id}`} title={t(/* i18n-dynamic */ `partnerServicePrincipals.presets.${preset.id}.description`)} className="rounded border px-2 py-1 text-xs hover:bg-muted" onClick={() => setDraft({ ...draft, scopes: [...preset.scopes] })}>{t(/* i18n-dynamic */ `partnerServicePrincipals.presets.${preset.id}.label`)}</button>)}</div>
      </div>}<div className="mt-2 grid gap-2 max-h-72 overflow-y-auto">{AVAILABLE_SCOPES.map((scope) => {
        // A non-owner may remove a scope the principal holds but not add one.
        const addBlocked = editingNonOwner !== null && !editingNonOwner.scopes.includes(scope);
        return <label key={scope} className={`block text-xs${addBlocked ? ' cursor-not-allowed opacity-50' : ''}`} title={addBlocked && editingNonOwner ? t('partnerServicePrincipals.ownerOnlyScopeTooltip', { owner: ownerName(editingNonOwner) }) : undefined}><input type="checkbox" data-testid={`scope-checkbox-${scope}`} disabled={addBlocked} checked={draft.scopes.includes(scope)} onChange={(event) => setDraft({ ...draft, scopes: event.target.checked ? [...draft.scopes, scope] : draft.scopes.filter((item) => item !== scope) })} /> <span className="font-mono">{scope}</span><span data-testid={`scope-description-${scope}`} className="block pl-5 text-muted-foreground">{t(/* i18n-dynamic */ `partnerServicePrincipals.scopeDescriptions.${partnerServicePrincipalScopeI18nKey(scope)}`)}</span></label>;
      })}</div>{writeScopeMissingRestrictions && <p data-testid="write-scope-restrictions-required" className="mt-1 text-xs text-destructive">{t('partnerServicePrincipals.writeScopeRestrictionsRequired')}</p>}</fieldset>
      <label className="block text-sm">{t('partnerServicePrincipals.sourceCidrs')}<textarea className="mt-1 w-full rounded border bg-background p-2 font-mono" value={draft.sourceCidrs} onChange={(event) => setDraft({ ...draft, sourceCidrs: event.target.value })} /></label>
      <div><label className="block text-sm">{t('partnerServicePrincipals.expiresAt')}<input ref={expiresAtRef} type="datetime-local" aria-invalid={expiryIncomplete} aria-describedby={expiryIncomplete ? 'principal-expiry-error' : undefined} className="mt-1 w-full rounded border bg-background p-2" value={draft.expiresAt} onChange={(event) => setDraft({ ...draft, expiresAt: event.target.value })} /></label>{expiryIncomplete && <p id="principal-expiry-error" role="alert" className="mt-1 text-xs text-destructive">{t('partnerServicePrincipals.expiryIncomplete')}</p>}</div>
      {nonOwnerLoosens && editingNonOwner && <p data-testid="owner-only-widening" className="text-xs text-destructive">{t('partnerServicePrincipals.ownerOnlyWidening', { owner: ownerName(editingNonOwner) })}</p>}
      </div>
      <MissingFieldsHint id="principal-missing-fields" fields={missingFields} />
      <div className="flex shrink-0 justify-end gap-2"><button disabled={saving} className="rounded border px-3 py-2 disabled:opacity-50" onClick={() => setEditing(null)}>{t('partnerServicePrincipals.cancel')}</button><button data-testid="save-principal" aria-describedby={missingFields.length > 0 ? 'principal-missing-fields' : undefined} disabled={saving || missingFields.length > 0 || writeScopeMissingRestrictions || nonOwnerLoosens} className="rounded bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50" onClick={() => void savePrincipal()}>{t('partnerServicePrincipals.save')}</button></div>
    </div></Dialog>}
    {editGuard.discardDialog}

    {issueTarget && <Dialog open onClose={issueGuard.requestClose} dismissOnBackdrop={false} title={t('partnerServicePrincipals.issueKey')} labelledBy="issue-key-title" maxWidth="md" className="space-y-4 p-6"><h2 id="issue-key-title" className="font-semibold">{t('partnerServicePrincipals.issueKey')}</h2><label className="block text-sm">{t('partnerServicePrincipals.keyName')}<input aria-label={t('partnerServicePrincipals.keyName')} className="mt-1 w-full rounded border bg-background p-2" value={keyName} onChange={(event) => setKeyName(event.target.value)} /></label>
      <div><label className="block text-sm">{t('partnerServicePrincipals.keyExpiresAt')}<input ref={keyExpiresAtRef} type="datetime-local" aria-invalid={keyErrors.expiresAt} aria-describedby={keyErrors.expiresAt ? 'issue-key-expiry-error' : undefined} className="mt-1 w-full rounded border bg-background p-2" value={keyExpiresAt} onChange={(event) => setKeyExpiresAt(event.target.value)} /></label>{keyErrors.expiresAt && <p id="issue-key-expiry-error" role="alert" className="mt-1 text-xs text-destructive">{t('partnerServicePrincipals.keyExpiryInvalid')}</p>}</div>
      <div><label className="block text-sm">{t('partnerServicePrincipals.keyRateLimit')}<input ref={keyRateLimitRef} type="number" min={RATE_LIMIT_MIN} max={RATE_LIMIT_MAX} step={1} aria-invalid={keyErrors.rateLimit} aria-describedby={keyErrors.rateLimit ? 'issue-key-rate-error' : undefined} className="mt-1 w-full rounded border bg-background p-2" value={keyRateLimit} onChange={(event) => setKeyRateLimit(event.target.value)} /></label>{keyErrors.rateLimit && <p id="issue-key-rate-error" role="alert" className="mt-1 text-xs text-destructive">{t('partnerServicePrincipals.keyRateLimitInvalid', { min: formatNumber(RATE_LIMIT_MIN), max: formatNumber(RATE_LIMIT_MAX) })}</p>}</div>
      <MissingFieldsHint id="issue-key-missing-fields" fields={keyName.trim() ? [] : [t('partnerServicePrincipals.keyName')]} /><div className="flex justify-end gap-2"><button disabled={issuing} className="rounded border px-3 py-2 disabled:opacity-50" onClick={() => setIssueTarget(null)}>{t('partnerServicePrincipals.cancel')}</button><button data-testid="confirm-issue-key" aria-describedby={keyName.trim() ? undefined : 'issue-key-missing-fields'} disabled={keyBusy || !keyName.trim()} className="rounded bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50" onClick={() => void issueKey()}>{t('partnerServicePrincipals.issue')}</button></div></Dialog>}
    {issueGuard.discardDialog}

    <ConfirmDialog
      open={question !== null}
      onClose={() => setQuestion(null)}
      onConfirm={() => void answerQuestion()}
      isLoading={answering}
      title={question?.action === 'disable'
        ? t('partnerServicePrincipals.disableTitle')
        : question?.action === 'rotate'
          ? t('partnerServicePrincipals.rotateTitle')
          : t('partnerServicePrincipals.revokeTitle')}
      message={questionMessage()}
      confirmLabel={question?.action === 'disable'
        ? t('partnerServicePrincipals.disable')
        : question?.action === 'rotate'
          ? t('partnerServicePrincipals.rotate')
          : t('partnerServicePrincipals.revoke')}
      variant={question?.action === 'revoke' ? 'destructive' : 'warning'}
      confirmTestId="confirm-principal-action"
      dialogTestId="principal-action-dialog"
    />
  </div></StateRegion>{keyReveal}</div>;
}
