import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { runAction, handleActionError } from '@/lib/runAction';
import { isUnknownOutcome } from '@/lib/unknownOutcome';
import { fetchAllSites, ListFetchError } from '@/lib/fetchAllSites';
import { usePermissions } from '@/lib/permissions';
import { useScopeChange } from '@/hooks/useScopeChange';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EntityLink } from '../shared/EntityLink';
import { NoMatchState } from '../shared/states';
import { SearchBox } from '../shared/filter/SearchBox';
import { fetchAllPages, LIST_PAGE_SIZE } from '@/lib/fetchAllPages';
import { showToast } from '../shared/Toast';
import { InviteMailChip } from './InviteMailChip';
import { isRequesterTrustedContact } from '@breeze/shared';
import BulkContactImport from '../organizations/BulkContactImport';
import { useHashState } from '@/lib/useHashState';
import { pageFromHash, pageToHash, useHashParam } from '@/lib/useHashParam';
import { isOrgIdForHash } from '@/components/devices/orgIdShape';
import { useCallerVerificationEnabled } from '@/lib/useCallerVerificationEnabled';
import { ContactVerificationDrawer } from '../callerVerification/ContactVerificationDrawer';
import OffboardPersonLauncher from '../aiOperator/OffboardPersonLauncher';
import OnboardPersonLauncher from '../aiOperator/OnboardPersonLauncher';
import { ActionMenu, type ActionMenuItem } from '../shared/ActionMenu';
import {
  BadgeCheck,
  Building2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  KeyRound,
  LogOut,
  Mail,
  MoreHorizontal,
  Pencil,
  ShieldCheck,
  Trash2,
  UserCheck,
  Users,
} from 'lucide-react';
import {
  useContactPortalAccess,
  giveContactPortalAccess,
  giveContactsPortalAccess,
  type ContactPortalStatus,
} from './contactPortalAccess';
import { CONTACT_ROLES, CONTACT_ROLE_LABEL_KEYS as ROLE_LABEL_KEYS, isKnownContactRole as isKnownRole, type ContactRole } from '@/lib/contactRoles';

/**
 * First-class organization contacts (#3258 W04) — the whole `#contacts` tab of
 * the organization settings page.
 *
 * Contract: apps/api/src/routes/orgContacts.ts. Note the asymmetry in the
 * paths — the list and create routes are organization-scoped
 * (`/orgs/organizations/:id/contacts`) while update and delete are not
 * (`/orgs/contacts/:contactId`), because the server re-asserts reach from the
 * contact's own scope rather than trusting an organization in the URL.
 */

const PAGE_SIZE = 25;
/** The route has no search, so a search reads every contact first: above this many it says so instead. */
const SEARCH_MAX = 500;

/** What the card read: one page, every contact (for a search), or only that there are too many to search. */
type ContactList = { kind: 'page' | 'all' | 'tooMany'; rows: Contact[]; total: number };

/** Name, e-mail and phone; a number is found however it was typed. */
function contactMatches(contact: Contact, search: string): boolean {
  const text = search.toLowerCase();
  if ([contact.name, contact.email, contact.phone, contact.mobile].some((value) => value?.toLowerCase().includes(text))) return true;
  const digits = search.replace(/\D/g, '');
  return digits.length >= 3 && /^[\d\s()+./-]+$/.test(search)
    && [contact.phone, contact.mobile].some((value) => value?.replace(/\D/g, '').includes(digits));
}

// Static map (no template keys) so keyUsage.test.ts can see every key.
const PORTAL_STATUS_LABEL_KEYS: Record<ContactPortalStatus, string> = {
  none: 'contactsCard.portal.status.none',
  invited: 'contactsCard.portal.status.invited',
  active: 'contactsCard.portal.status.active',
  disabled: 'contactsCard.portal.status.disabled',
  requested: 'contactsCard.portal.status.requested',
};

type ContactCustomFieldValue = { fieldKey: string; label: string; type: string; value: string | null };

type Contact = {
  id: string;
  orgId: string;
  siteId: string | null;
  name: string | null;
  email: string | null;
  phone: string | null;
  mobile: string | null;
  title: string | null;
  roles: string[];
  isPrimary: boolean;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  createdVia?: string | null;
  requesterConfirmedBy?: string | null;
  requesterConfirmedAt?: string | null;
  /** CIPP external id (UPN) when this contact is CIPP-synced, from the enriched list response. */
  cippExternalId?: string | null;
  // #3843: the rich columns the CIPP contact import already fills, and the
  // contact-scoped custom fields riding on the same response. Both are absent
  // on an older API, so every read is optional and the detail row renders only
  // what actually came back.
  department?: string | null;
  company?: string | null;
  addressLine1?: string | null;
  addressCity?: string | null;
  addressState?: string | null;
  addressCountry?: string | null;
  addressPostalCode?: string | null;
  employeeId?: string | null;
  employeeType?: string | null;
  hireDate?: string | null;
  officeLocation?: string | null;
  about?: string | null;
  preferredLanguage?: string | null;
  photoUrl?: string | null;
  active?: boolean | null;
  licensed?: boolean | null;
  privileged?: boolean | null;
  customFields?: ContactCustomFieldValue[];
};

type SiteOption = { id: string; name: string };

/** The four fields `contacts_identifiable_chk` accepts; a row needs one. */
const IDENTIFIER_FIELDS = ['name', 'email', 'phone', 'mobile'] as const;

type Draft = {
  siteId: string;
  name: string;
  email: string;
  phone: string;
  mobile: string;
  title: string;
  notes: string;
  roles: string[];
  isPrimary: boolean;
};

const EMPTY_DRAFT: Draft = {
  siteId: '', name: '', email: '', phone: '', mobile: '', title: '', notes: '',
  roles: [], isPrimary: false,
};

function draftFrom(contact: Contact): Draft {
  return {
    siteId: contact.siteId ?? '',
    name: contact.name ?? '',
    email: contact.email ?? '',
    phone: contact.phone ?? '',
    mobile: contact.mobile ?? '',
    title: contact.title ?? '',
    notes: contact.notes ?? '',
    roles: [...contact.roles],
    isPrimary: contact.isPrimary,
  };
}

/**
 * Blank means CLEAR, not "leave alone": every field the form renders is one the
 * operator can see, so an emptied box is a deliberate erasure. The server
 * distinguishes the two — an explicit `null` clears, an omitted key does not —
 * and sending `''` instead would be rejected for `siteId` and stored as a blank
 * string nowhere else. (The IMPORTER takes the opposite reading, because a
 * blank CSV cell is overwhelmingly an exporter with nothing to say.)
 */
function nullable(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function draftBody(draft: Draft): Record<string, unknown> {
  return {
    siteId: draft.siteId === '' ? null : draft.siteId,
    name: nullable(draft.name),
    email: nullable(draft.email),
    phone: nullable(draft.phone),
    mobile: nullable(draft.mobile),
    title: nullable(draft.title),
    notes: nullable(draft.notes),
    roles: draft.roles,
    isPrimary: draft.isPrimary,
  };
}

/** A create sends only what was filled in — the server refines on the whole object. */
function createBody(draft: Draft): Record<string, unknown> {
  const full = draftBody(draft);
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(full)) {
    if (value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (value === false) continue;
    body[key] = value;
  }
  return body;
}

type ContactsCardProps = {
  orgId: string;
  /**
   * Called after a write landed (create, edit, delete, CSV import), so a host
   * that shows contact data from elsewhere — the org record header's primary
   * contact — can refetch it (#9954). Never called for a refused write.
   */
  onContactsChanged?: () => void;
};

const VERIFICATION_HASH = /^contacts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/verification(?:&|$)/i;
const CONTACT_LINK = 'text-primary hover:underline';

/** The filters beside the tab: opening the drawer and closing it keep them. */
const otherKeys = (): string => /&.*$/.exec(window.location.hash)?.[0] ?? '';

const verificationContactFromHash = (raw: string): string | null => VERIFICATION_HASH.exec(raw)?.[1] ?? null;

export default function ContactsCard({ orgId, onContactsChanged }: ContactsCardProps) {
  const { t } = useTranslation('settings');
  // The write already succeeded and was toasted; a host callback that throws
  // synchronously must not reach the save/delete catch and report the write
  // itself as failed. (An async host owns its own rejections.)
  const notifyContactsChanged = () => {
    try {
      onContactsChanged?.();
    } catch (err) {
      console.error('[ContactsCard] onContactsChanged threw', err);
    }
  };
  const [list, setList] = useState<ContactList>({ kind: 'page', rows: [], total: 0 });
  const [sites, setSites] = useState<SiteOption[]>([]);
  /** False until the sites answered once: no name is missing before that. */
  const [sitesSettled, setSitesSettled] = useState(false);
  const canOpenSites = usePermissions().can('sites', 'read');
  // In the address, so a reload and a copied link show the same contacts.
  const [pageParam, setPageParam] = useHashParam('contacts.page');
  const [siteParam, setSiteFilter] = useHashParam('contacts.site');
  const [roleParam, setRoleFilter] = useHashParam('contacts.role');
  const [searchParam, setSearch] = useHashParam('contacts.q');
  const search = searchParam.trim();
  const searching = search !== '';
  const askedPage = pageFromHash(pageParam);
  /** The page to read; a search reads them all, whichever one is shown. */
  const readPage = searching ? 0 : askedPage;
  const setPage = useCallback((next: number) => setPageParam(pageToHash(next)), [setPageParam]);
  const siteFilter = siteParam === 'none' || isOrgIdForHash(siteParam) ? siteParam : '';
  const roleFilter = isKnownRole(roleParam) ? roleParam : '';
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [sitesError, setSitesError] = useState(false);
  /** Bumped by the sites retry button; the sites effect keys off it. */
  const [sitesAttempt, setSitesAttempt] = useState(0);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  /** The contact the open question names. */
  const [deleting, setDeleting] = useState<{ id: string; label: string } | null>(null);
  const deletingRef = useRef(false);
  const [showImport, setShowImport] = useState(false);
  /** CIPP connection base_url, fetched once for the per-contact CIPP button. */
  const [cippBaseUrl, setCippBaseUrl] = useState<string | null>(null);
  /**
   * Contacts whose detail row is open (#3843). A Set, not one id: an operator
   * comparing two people's departments keeps both open. Hash-addressed like the
   * verification drawer so a link and a reload show the same rows.
   */
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [cippMenuContactId, setCippMenuContactId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Contact | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);
  // Portal access (#11378). Everything portal-related renders only when the
  // portal-users list is reachable (partner/system scope).
  const portal = useContactPortalAccess(orgId);
  const [selectedIds, setSelected] = useState<Set<string>>(() => new Set());
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [portalBusyId, setPortalBusyId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [grantPortal, setGrantPortal] = useState(false);
  /**
   * Monotonic request id. `loadContacts` is fired from an effect AND from every
   * mutation, so two loads can be in flight at once (change a filter mid-delete);
   * without this the slower response wins and paints a list nobody asked for.
   */
  const loadSeq = useRef(0);
  // Caller verification (#6354): the drawer is hash-addressed
  // (#contacts/<id>/verification) and never mounts while the flag is off.
  const callerVerificationEnabled = useCallerVerificationEnabled();
  const [verifyingContactId, setVerifyingContactId] = useHashState<string | null>(null, verificationContactFromHash);

  useScopeChange(() => {
    setDeleting(null);
    setFormOpen(false);
    setEditing(null);
  });

  useEffect(() => {
    let cancelled = false;
    void fetchWithAuth('/cipp/connection')
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => {
        if (cancelled || !body || body.connected !== true) return;
        if (typeof body.base_url === 'string' && body.base_url) setCippBaseUrl(body.base_url);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const unauthorized = useCallback(() => { void navigateTo('/login', { replace: true }); }, []);

  /**
   * Site id → name, or null when this screen has no name for it. Reachable in
   * ordinary use, so the fallback copy must NOT read as a permission verdict:
   * the list route already intersects the caller's allowed sites. A failed
   * sites call (see `sitesError`) takes this path.
   */
  const siteName = useCallback(
    (siteId: string | null) => sites.find((s) => s.id === siteId)?.name ?? null,
    [sites],
  );

  const loadContacts = useCallback(async () => {
    const seq = (loadSeq.current += 1);
    const superseded = () => seq !== loadSeq.current;
    setLoading(true);
    setLoadError(false);
    const request = (page: number, limit: number) => {
      const params = new URLSearchParams({ page: String(page), limit: String(limit) });
      if (siteFilter) params.set('siteId', siteFilter);
      if (roleFilter) params.set('role', roleFilter);
      return fetchWithAuth(`/orgs/organizations/${orgId}/contacts?${params.toString()}`);
    };
    /** False: the answer is no longer wanted, or the person has to sign in again. */
    const usable = (res: Response) => {
      if (superseded()) return false;
      if (res.status === 401) { unauthorized(); return false; }
      if (!res.ok) throw new Error(`contacts load failed: ${res.status}`);
      return true;
    };
    type Answer = { data: Contact[]; pagination: { total: number } };
    // Set only on the clamp path below, where `loading` must stay true across the
    // re-fetch so the emptied page never flashes as "No contacts yet".
    let clamping = false;
    try {
      if (readPage === 0) {
        let tooMany = 0;
        const all = await fetchAllPages<Contact>(async (page, limit) => {
          const res = await request(page, limit);
          if (!usable(res)) return null;
          const body = (await res.json()) as Answer;
          if (superseded()) return null;
          if ((body.pagination?.total ?? 0) > SEARCH_MAX) {
            tooMany = body.pagination.total;
            return null;
          }
          return body;
        }, { pageSize: LIST_PAGE_SIZE, strictShape: true });
        if (tooMany) setList({ kind: 'tooMany', rows: [], total: tooMany });
        else if (all) setList({ kind: 'all', rows: all, total: all.length });
        return;
      }
      const res = await request(readPage, PAGE_SIZE);
      if (!usable(res)) return;
      const body = (await res.json()) as Answer;
      if (superseded()) return;
      const rows = body.data ?? [];
      const count = body.pagination?.total ?? 0;
      const lastPage = Math.max(1, Math.ceil(count / PAGE_SIZE));
      // Deleting the last row of page N leaves that page empty and the pagination
      // block unmounted, stranding the operator on "No contacts yet" with rows
      // still on page N-1. Walk back to the page that now holds the end of the
      // list and let the effect re-fetch it.
      if (rows.length === 0 && readPage > 1 && lastPage < readPage) {
        clamping = true;
        setList((shown) => ({ ...shown, total: count }));
        setPage(lastPage);
        return;
      }
      setList({ kind: 'page', rows, total: count });
    } catch (err) {
      if (superseded()) return;
      console.warn('[ContactsCard] contacts load failed', err);
      setLoadError(true);
    } finally {
      if (!clamping && !superseded()) setLoading(false);
    }
  }, [orgId, readPage, setPage, siteFilter, roleFilter, unauthorized]);

  useEffect(() => { void loadContacts(); }, [loadContacts]);

  // A selection belongs to the page/filter/search/org it was made on.
  useEffect(() => { setSelected(new Set()); }, [orgId, askedPage, search, siteFilter, roleFilter]);

  const found = useMemo(
    () => (list.kind === 'all' && search ? list.rows.filter((c) => contactMatches(c, search)) : list.rows),
    [list, search],
  );
  /** One page is no answer to a search, and "too many" is no list: until the next answer there are no rows. */
  const unread = list.kind === (searching ? 'page' : 'tooMany');
  const tooManyToSearch = searching && list.kind === 'tooMany';
  const total = unread ? 0 : list.kind === 'all' ? found.length : list.total;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = list.kind === 'all' ? Math.min(askedPage, pageCount) : askedPage;
  const contacts = useMemo(
    () => (unread ? [] : list.kind === 'all' ? found.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE) : found),
    [unread, list.kind, found, page],
  );
  // Only what stands in the list: a contact that left it after a reload must not go into a request.
  const selected = useMemo(() => new Set(contacts.filter((c) => selectedIds.has(c.id)).map((c) => c.id)), [contacts, selectedIds]);

  // Sites come from THIS organization, not from useOrgStore().sites: the store
  // holds the globally selected org's sites, which is a different org whenever
  // an admin opens one tenant's settings while another is selected in the
  // header. A stale list here would mislabel every site attribution on screen.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const all = await fetchAllSites<SiteOption>(`/orgs/sites?organizationId=${orgId}`, undefined, { strictShape: true });
        if (cancelled) return;
        setSites(all.map((s) => ({ id: s.id, name: s.name })));
        setSitesError(false);
      } catch (err) {
        if (err instanceof ListFetchError && err.status === 401) return unauthorized();
        // Site names are not decoration: they also populate the site FILTER and
        // the form's site select, so a silent failure looks like an organization
        // with no sites. Surfaced as a non-blocking notice — the contacts
        // themselves are organization-scoped and stay fully usable.
        console.warn('[ContactsCard] sites load failed', err);
        if (!cancelled) setSitesError(true);
      } finally {
        if (!cancelled) setSitesSettled(true);
      }
    })();
    return () => { cancelled = true; };
  }, [orgId, unauthorized, sitesAttempt]);

  function changeFilter(next: () => void) {
    // A filter narrows the result set, so whatever page the user was on is
    // almost certainly past the end of the new one.
    setPage(1);
    next();
  }

  function openCreate() {
    setEditing(null);
    setDraft(EMPTY_DRAFT);
    setGrantPortal(false);
    setFormOpen(true);
  }

  function openEdit(contact: Contact) {
    setEditing(contact);
    setDraft(draftFrom(contact));
    setFormOpen(true);
  }

  const draftHasIdentifier = IDENTIFIER_FIELDS.some((f) => draft[f].trim() !== '');

  async function save() {
    if (saving || !draftHasIdentifier) return;
    setSaving(true);
    try {
      const saved = await runAction<{ data?: Contact }>({
        request: () => (editing
          ? fetchWithAuth(`/orgs/contacts/${editing.id}`, {
              method: 'PATCH',
              body: JSON.stringify(draftBody(draft)),
            })
          : fetchWithAuth(`/orgs/organizations/${orgId}/contacts`, {
              method: 'POST',
              body: JSON.stringify(createBody(draft)),
            })),
        errorFallback: editing
          ? t('contactsCard.errors.update')
          : t('contactsCard.errors.create'),
        successMessage: editing
          ? t('contactsCard.toasts.updated')
          : t('contactsCard.toasts.created'),
        onUnauthorized: unauthorized,
      });
      const wantsPortal = !editing && portal.available && grantPortal;
      setFormOpen(false);
      setEditing(null);
      setDraft(EMPTY_DRAFT);
      setGrantPortal(false);
      notifyContactsChanged();
      if (wantsPortal && saved?.data?.id && saved.data.email) {
        // The contact exists either way; an invite failure toasts on its own
        // and must not reopen or block the form.
        try {
          await giveContactPortalAccess(
            orgId,
            { id: saved.data.id, email: saved.data.email, name: saved.data.name },
            t,
          );
        } catch (err) {
          handleActionError(err, t('contactsCard.portal.errors.invite'));
        }
        await portal.reload();
      }
      // Refetch rather than patch: promoting a primary DEMOTES the previous one
      // in the same scope server-side, and no client-side guess reproduces that
      // without re-implementing the scope rule.
      await loadContacts();
    } catch (err) {
      // A refused save leaves the form open with the operator's input intact.
      // Never rethrow: `save` is called through `void save()`, so a throw here
      // becomes an unhandled rejection rather than anything the user can see.
      handleActionError(err, t('contactsCard.errors.update'));
    } finally {
      setSaving(false);
    }
  }

  /** Deletes the contact the open question names, whatever the list shows by now. */
  async function confirmDelete() {
    if (!deleting || deletingRef.current) return;
    const asked = deleting;
    deletingRef.current = true;
    setDeletingId(asked.id);
    let unknown = false;
    try {
      await runAction({
        request: () => fetchWithAuth(`/orgs/contacts/${asked.id}`, { method: 'DELETE' }),
        errorFallback: t('contactsCard.errors.delete'),
        successMessage: t('contactsCard.toasts.deleted'),
        onUnauthorized: unauthorized,
        suppressErrorToast: (status, code, body) => (unknown = isUnknownOutcome(status, code, body)),
      });
      notifyContactsChanged();
      await loadContacts();
    } catch (err) {
      if (unknown) {
        showToast({ type: 'warning', message: t('contactsCard.deleteNotKnown', { name: asked.label }) });
        notifyContactsChanged();
        await loadContacts();
      } else {
        // Same contract as `save`: called through `void`, so a rethrow would
        // surface as an unhandled rejection instead of a toast.
        handleActionError(err, t('contactsCard.errors.delete'));
      }
    } finally {
      deletingRef.current = false;
      setDeletingId(null);
      setDeleting((open) => (open === asked ? null : open));
    }
  }

  async function givePortalAccess(c: Contact, resend = false) {
    if (portalBusyId || !c.email) return;
    setPortalBusyId(c.id);
    try {
      await giveContactPortalAccess(orgId, { id: c.id, email: c.email, name: c.name }, t, { resend });
    } catch (err) {
      handleActionError(err, t('contactsCard.portal.errors.invite'));
    } finally {
      setPortalBusyId(null);
      // The API stamps the `portal` role on the contact, so the Roles cell needs
      // the contacts list too, not just the portal status (#11599).
      await Promise.all([portal.reload(), loadContacts()]);
    }
  }

  async function giveBulkPortalAccess() {
    if (bulkBusy || selected.size === 0) return;
    setBulkBusy(true);
    try {
      await giveContactsPortalAccess(orgId, [...selected], t);
      setSelected(new Set());
    } catch (err) {
      handleActionError(err, t('contactsCard.portal.errors.bulkInvite'));
    } finally {
      setBulkBusy(false);
      await Promise.all([portal.reload(), loadContacts()]);
    }
  }

  // A contact made by email, AI or an unknown path is not a trusted requester
  // until staff confirm it. Confirming only affects NEW tickets from it.
  const requesterUnconfirmed = (c: Contact) =>
    !isRequesterTrustedContact({ createdVia: (c.createdVia ?? null) as never, requesterConfirmedBy: c.requesterConfirmedBy ?? null });

  async function confirmRequesters(ids: string[], url: string, body?: unknown) {
    if (confirmBusy || ids.length === 0) return;
    setConfirmBusy(true);
    try {
      await runAction({
        request: () => fetchWithAuth(url, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) }),
        errorFallback: t('contactsCard.requesterConfirm.failed'),
        successMessage: t('contactsCard.requesterConfirm.confirmed'),
        onUnauthorized: unauthorized,
      });
      setSelected((prev) => new Set([...prev].filter((id) => !ids.includes(id))));
    } catch (err) {
      handleActionError(err, t('contactsCard.requesterConfirm.failed'));
    } finally {
      setConfirmBusy(false);
      await loadContacts();
    }
  }

  const selectedUnconfirmedIds = contacts.filter((c) => selected.has(c.id) && requesterUnconfirmed(c)).map((c) => c.id);

  function toggleSelected(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  const allSelected = contacts.length > 0 && contacts.every((c) => selected.has(c.id));

  const rangeFrom = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const rangeTo = Math.min(page * PAGE_SIZE, total);

  const roleOptions = useMemo(
    () => CONTACT_ROLES.map((role) => ({ role, key: ROLE_LABEL_KEYS[role] })),
    [],
  );

  function toggleRole(role: ContactRole) {
    setDraft((prev) => ({
      ...prev,
      roles: prev.roles.includes(role)
        ? prev.roles.filter((r) => r !== role)
        : [...prev.roles, role],
    }));
  }

  return (
    <div data-testid="org-contacts-card" className="space-y-4">
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">{t('contactsCard.title')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t('contactsCard.description')}</p>
          </div>
          <div className="flex items-center gap-2">
            {/* Page-level, not per row: there is no row for a person who does not exist yet. Renders nothing unless the Operator flag is on and onboarding is not unavailable. */}
            <OnboardPersonLauncher
              orgId={orgId}
              source="org"
              className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
            />
            <button
              type="button"
              data-testid="org-contacts-import-button"
              onClick={() => setShowImport((v) => !v)}
              className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
            >
              {t('contactsCard.actions.import')}
            </button>
            <button
              type="button"
              data-testid="org-contacts-add-button"
              onClick={openCreate}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              {t('contactsCard.actions.add')}
            </button>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-end gap-3">
          <div className="flex h-8 items-center rounded-md border bg-background px-2 max-sm:h-10 max-sm:w-full">
            <SearchBox
              value={searchParam}
              onChange={(next) => changeFilter(() => setSearch(next))}
              scope={t('contactsCard.filters.search')}
              testId="org-contacts-search"
            />
          </div>
          <label className="block text-xs">
            <span className="text-muted-foreground">{t('contactsCard.filters.site')}</span>
            <select
              data-testid="org-contacts-filter-site"
              value={siteFilter}
              onChange={(e) => changeFilter(() => setSiteFilter(e.target.value))}
              className="mt-1 h-8 w-48 rounded-md border bg-background px-2 text-sm"
            >
              <option value="">{t('contactsCard.filters.allSites')}</option>
              <option value="none">{t('contactsCard.organizationLevel')}</option>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
              {/* A link can name a site this list does not have: it stands here, so it can be taken off. */}
              {isOrgIdForHash(siteFilter) && siteName(siteFilter) === null && (
                <option value={siteFilter}>{sitesSettled ? t('contactsCard.unknownSite') : ''}</option>
              )}
            </select>
          </label>
          <label className="block text-xs">
            <span className="text-muted-foreground">{t('contactsCard.filters.role')}</span>
            <select
              data-testid="org-contacts-filter-role"
              value={roleFilter}
              onChange={(e) => changeFilter(() => setRoleFilter(e.target.value))}
              className="mt-1 h-8 w-48 rounded-md border bg-background px-2 text-sm"
            >
              <option value="">{t('contactsCard.filters.allRoles')}</option>
              {roleOptions.map(({ role, key }) => (
                <option key={role} value={role}>{t(/* i18n-dynamic */ key)}</option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {sitesError && (
        <div
          data-testid="org-contacts-sites-error"
          className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-400"
        >
          {t('contactsCard.errors.sites')}{' '}
          <button
            type="button"
            data-testid="org-contacts-sites-retry"
            onClick={() => setSitesAttempt((n) => n + 1)}
            className="underline hover:text-foreground"
          >
            {t('contactsCard.actions.retry')}
          </button>
        </div>
      )}

      {showImport && (
        <BulkContactImport
          orgId={orgId}
          onImported={() => { notifyContactsChanged(); void loadContacts(); }}
          onUnauthorized={unauthorized}
          onClose={() => setShowImport(false)}
        />
      )}

      {formOpen && (
        <div data-testid="contact-form" className="rounded-lg border bg-card p-6 shadow-xs">
          <h3 className="text-sm font-semibold">
            {editing ? t('contactsCard.form.editHeading') : t('contactsCard.form.addHeading')}
          </h3>
          <div className="mt-4 grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            <label className="block text-xs">
              <span className="text-muted-foreground">{t('contactsCard.form.fields.name')}</span>
              <input
                data-testid="contact-form-name-input"
                value={draft.name}
                onChange={(e) => setDraft((p) => ({ ...p, name: e.target.value }))}
                className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
              />
            </label>
            <label className="block text-xs">
              <span className="text-muted-foreground">{t('contactsCard.form.fields.email')}</span>
              <input
                type="email"
                data-testid="contact-form-email-input"
                value={draft.email}
                onChange={(e) => setDraft((p) => ({ ...p, email: e.target.value }))}
                className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
              />
            </label>
            <label className="block text-xs">
              <span className="text-muted-foreground">{t('contactsCard.form.fields.phone')}</span>
              <input
                data-testid="contact-form-phone-input"
                value={draft.phone}
                onChange={(e) => setDraft((p) => ({ ...p, phone: e.target.value }))}
                className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
              />
            </label>
            <label className="block text-xs">
              <span className="text-muted-foreground">{t('contactsCard.form.fields.mobile')}</span>
              <input
                data-testid="contact-form-mobile-input"
                value={draft.mobile}
                onChange={(e) => setDraft((p) => ({ ...p, mobile: e.target.value }))}
                className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
              />
            </label>
            <label className="block text-xs">
              <span className="text-muted-foreground">{t('contactsCard.form.fields.title')}</span>
              <input
                data-testid="contact-form-title-input"
                value={draft.title}
                onChange={(e) => setDraft((p) => ({ ...p, title: e.target.value }))}
                className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
              />
            </label>
            <label className="block text-xs">
              <span className="text-muted-foreground">{t('contactsCard.form.fields.site')}</span>
              <select
                data-testid="contact-form-site-select"
                value={draft.siteId}
                onChange={(e) => setDraft((p) => ({ ...p, siteId: e.target.value }))}
                className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
              >
                <option value="">{t('contactsCard.organizationLevel')}</option>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </label>
          </div>

          <fieldset className="mt-4">
            <legend className="text-xs text-muted-foreground">
              {t('contactsCard.form.fields.roles')}
            </legend>
            <div className="mt-2 flex flex-wrap gap-3">
              {roleOptions.map(({ role, key }) => (
                <label key={role} className="flex items-center gap-1.5 text-xs">
                  <input
                    type="checkbox"
                    data-testid={`contact-form-role-${role}`}
                    checked={draft.roles.includes(role)}
                    onChange={() => toggleRole(role)}
                  />
                  <span>{t(/* i18n-dynamic */ key)}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <label className="mt-4 block text-xs">
            <span className="text-muted-foreground">{t('contactsCard.form.fields.notes')}</span>
            <textarea
              data-testid="contact-form-notes-input"
              value={draft.notes}
              rows={2}
              onChange={(e) => setDraft((p) => ({ ...p, notes: e.target.value }))}
              className="mt-1 w-full rounded-md border bg-background px-2 py-1.5 text-sm"
            />
          </label>

          <label className="mt-4 flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              data-testid="contact-form-primary-input"
              checked={draft.isPrimary}
              onChange={(e) => setDraft((p) => ({ ...p, isPrimary: e.target.checked }))}
            />
            <span>{t('contactsCard.form.fields.isPrimary')}</span>
          </label>

          {portal.available && !editing && (
            <label className="mt-4 flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                data-testid="contact-form-portal-access-input"
                checked={grantPortal && draft.email.trim() !== ''}
                disabled={draft.email.trim() === ''}
                onChange={(e) => setGrantPortal(e.target.checked)}
              />
              <span>{t('contactsCard.portal.form.giveAccess')}</span>
              {draft.email.trim() === '' && (
                <span className="text-muted-foreground">{t('contactsCard.portal.form.needsEmail')}</span>
              )}
            </label>
          )}

          <div className="mt-5 flex flex-wrap items-center gap-3">
            <button
              type="button"
              data-testid="contact-form-submit"
              onClick={() => void save()}
              disabled={saving || !draftHasIdentifier}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              {saving ? t('contactsCard.actions.saving') : t('contactsCard.actions.save')}
            </button>
            <button
              type="button"
              data-testid="contact-form-cancel"
              onClick={() => { setFormOpen(false); setEditing(null); }}
              className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
            >
              {t('contactsCard.actions.cancel')}
            </button>
            {!draftHasIdentifier && (
              <span data-testid="contact-form-identifier-hint" className="text-xs text-muted-foreground">
                {t('contactsCard.form.identifierRequired')}
              </span>
            )}
          </div>
        </div>
      )}

      {(loading || unread) && contacts.length === 0 && !loadError && (
        <p data-testid="org-contacts-loading" className="text-sm text-muted-foreground">
          {t('contactsCard.loading')}
        </p>
      )}

      {loadError && (
        <div className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="org-contacts-load-error">
          {t('contactsCard.errors.load')}{' '}
          <button type="button" onClick={() => void loadContacts()} className="underline hover:text-foreground">
            {t('contactsCard.actions.retry')}
          </button>
        </div>
      )}

      {!loadError && !loading && tooManyToSearch && (
        <div className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="org-contacts-search-too-many">
          {t('contactsCard.searchTooMany', { total, max: SEARCH_MAX })}
        </div>
      )}

      {!loadError && !loading && !unread && !tooManyToSearch && contacts.length === 0 && (siteFilter || roleFilter || searching) && (
        <NoMatchState
          object={t('contactsCard.objectPlural')}
          testId="org-contacts-no-match"
          onClearFilters={() => changeFilter(() => {
            setSiteFilter('');
            setRoleFilter('');
            setSearch('');
          })}
        />
      )}

      {!loadError && !loading && !unread && contacts.length === 0 && !siteFilter && !roleFilter && !searching && (
        <div className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="org-contacts-empty">
          {t('contactsCard.empty')}
        </div>
      )}

      {portal.available && selected.size > 0 && (
        <div className="flex items-center gap-3">
          <button
            type="button"
            data-testid="org-contacts-portal-bulk-give"
            onClick={() => void giveBulkPortalAccess()}
            disabled={bulkBusy}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {t('contactsCard.portal.actions.bulkGive', { count: selected.size })}
          </button>
        </div>
      )}

      {selectedUnconfirmedIds.length > 0 && (
        <div className="flex items-center gap-3">
          <button
            type="button"
            data-testid="contacts-requester-confirm-selected"
            onClick={() => void confirmRequesters(selectedUnconfirmedIds, `/orgs/organizations/${orgId}/contacts/confirm-requester`, { contactIds: selectedUnconfirmedIds })}
            disabled={confirmBusy}
            className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50"
          >
            {t('contactsCard.requesterConfirm.confirmSelected', { count: selectedUnconfirmedIds.length })}
          </button>
          <span className="text-xs text-muted-foreground">{t('contactsCard.requesterConfirm.hint')}</span>
        </div>
      )}

      {!loadError && contacts.length > 0 && (
        <div className="overflow-x-auto rounded-lg border bg-card shadow-xs">
          <table className="w-full text-sm" data-testid="org-contacts-table">
            <thead>
              <tr className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
                {portal.available && (
                  <th className="w-8 px-3 py-2">
                    <input
                      type="checkbox"
                      data-testid="org-contacts-select-all"
                      aria-label={t('contactsCard.portal.actions.selectAll')}
                      checked={allSelected}
                      onChange={() => setSelected(allSelected ? new Set() : new Set(contacts.map((c) => c.id)))}
                    />
                  </th>
                )}
                <th className="px-3 py-2">{t('contactsCard.columns.name')}</th>
                <th className="px-3 py-2">{t('contactsCard.columns.reach')}</th>
                <th className="px-3 py-2">{t('contactsCard.columns.jobTitle')}</th>
                <th className="px-3 py-2">{t('contactsCard.columns.roles')}</th>
                {portal.available && <th className="px-3 py-2">{t('contactsCard.portal.column')}</th>}
                <th className="px-3 py-2">{t('contactsCard.columns.site')}</th>
                <th className="px-3 py-2 text-right">{t('contactsCard.columns.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {contacts.map((c) => {
                const pinned = siteName(c.siteId);
                const missingSite = sitesSettled ? t('contactsCard.unknownSite') : '…';
                const phone = c.phone ?? c.mobile;
                const portalState = portal.available ? portal.statusFor(c) : null;
                const isOpen = expanded.has(c.id);
                // #3843: the rich columns and custom fields this contact
                // actually has. Empty means the row has no detail to show and
                // the chevron is not offered at all.
                const detailFields: { label: string; value: string }[] = [];
                const pushDetail = (label: string, value: string | null | undefined) => {
                  const trimmed = typeof value === 'string' ? value.trim() : value;
                  if (trimmed === null || trimmed === undefined || trimmed === '') return;
                  detailFields.push({ label, value: String(trimmed) });
                };
                pushDetail(t('contactsCard.detail.department'), c.department);
                pushDetail(t('contactsCard.detail.company'), c.company);
                pushDetail(t('contactsCard.detail.title'), c.title);
                pushDetail(t('contactsCard.detail.employeeId'), c.employeeId);
                pushDetail(t('contactsCard.detail.employeeType'), c.employeeType);
                pushDetail(t('contactsCard.detail.hireDate'), c.hireDate);
                pushDetail(t('contactsCard.detail.officeLocation'), c.officeLocation);
                pushDetail(t('contactsCard.detail.preferredLanguage'), c.preferredLanguage);
                pushDetail(t('contactsCard.detail.address'), [c.addressLine1, c.addressCity, c.addressState, c.addressPostalCode, c.addressCountry].filter(Boolean).join(', '));
                pushDetail(t('contactsCard.detail.about'), c.about);
                pushDetail(t('contactsCard.detail.notes'), c.notes);
                for (const field of c.customFields ?? []) {
                  pushDetail(field.label, field.value);
                }
                const detailFlags: { label: string; on: boolean }[] = [];
                if (c.active !== null && c.active !== undefined) detailFlags.push({ label: t('contactsCard.detail.active'), on: c.active });
                if (c.licensed !== null && c.licensed !== undefined) detailFlags.push({ label: t('contactsCard.detail.licensed'), on: c.licensed });
                if (c.privileged !== null && c.privileged !== undefined) detailFlags.push({ label: t('contactsCard.detail.privileged'), on: c.privileged });

                const rowItems: ActionMenuItem[] = [];
                if (portalState && c.email && (portalState.status === 'none' || portalState.status === 'invited')) {
                  rowItems.push({
                    id: 'portal',
                    label: portalState.status === 'none'
                      ? t('contactsCard.portal.actions.give')
                      : t('contactsCard.portal.actions.resend'),
                    icon: <Mail className="h-4 w-4" />,
                    disabled: portalBusyId !== null,
                    onSelect: () => void givePortalAccess(c, portalState.status === 'invited'),
                  });
                }
                if (requesterUnconfirmed(c)) {
                  rowItems.push({
                    id: 'confirm-requester',
                    label: t('contactsCard.requesterConfirm.confirm'),
                    hint: t('contactsCard.requesterConfirm.hint'),
                    icon: <UserCheck className="h-4 w-4" />,
                    disabled: confirmBusy,
                    onSelect: () => void confirmRequesters([c.id], `/orgs/contacts/${c.id}/confirm-requester`),
                  });
                }
                if (callerVerificationEnabled) {
                  rowItems.push({
                    id: 'verify',
                    label: t('callerVerificationTech:drawer.title'),
                    icon: <ShieldCheck className="h-4 w-4" />,
                    onSelect: () => {
                      window.location.hash = `contacts/${c.id}/verification${otherKeys()}`;
                      setVerifyingContactId(c.id);
                    },
                  });
                }
                if (c.cippExternalId && cippBaseUrl) {
                  const base = cippBaseUrl.replace(/\/$/, '');
                  const openCipp = (target: string) => () => window.open(target, '_blank', 'noopener,noreferrer');
                  rowItems.push(
                    { id: 'cipp:user', label: t('contactsCard.cipp.viewUser'), icon: <ExternalLink className="h-4 w-4" />, separatorBefore: true, onSelect: openCipp(`${base}/#/endpoint/users/${encodeURIComponent(c.cippExternalId)}`) },
                    { id: 'cipp:groups', label: t('contactsCard.cipp.viewGroups'), icon: <Users className="h-4 w-4" />, onSelect: openCipp(`${base}/#/endpoint/groups`) },
                    { id: 'cipp:licenses', label: t('contactsCard.cipp.viewLicenses'), icon: <BadgeCheck className="h-4 w-4" />, onSelect: openCipp(`${base}/#/endpoint/licenses`) },
                    { id: 'cipp:open', label: t('contactsCard.cipp.open'), icon: <ExternalLink className="h-4 w-4" />, onSelect: openCipp(`${base}/`) },
                  );
                }
                rowItems.push(
                  { id: 'edit', label: t('contactsCard.actions.edit'), icon: <Pencil className="h-4 w-4" />, separatorBefore: !!c.cippExternalId && !!cippBaseUrl, onSelect: () => openEdit(c) },
                  { id: 'delete', label: t('contactsCard.actions.delete'), icon: <Trash2 className="h-4 w-4" />, tone: 'destructive', disabled: deletingId !== null, onSelect: () => setDeleting({ id: c.id, label: c.name ?? c.email ?? c.phone ?? c.mobile ?? '' }) },
                );
                // Every action gets a stable test id so E2E and the unit suite
                // can press one without parsing the menu's visible labels.
                const items = rowItems.map((item) => ({
                  ...item,
                  testId: `org-contacts-action-${c.id}-${item.id}`,
                }));

                return (
                  <Fragment key={c.id}>
                  <tr
                    data-testid={`org-contacts-row-${c.id}`}
                    className="border-b border-border/50 last:border-0"
                  >
                    {portal.available && (
                      <td className="px-3 py-2">
                        <input
                          type="checkbox"
                          data-testid={`org-contacts-select-${c.id}`}
                          aria-label={t('contactsCard.portal.actions.selectRow', { name: c.name ?? c.email ?? '' })}
                          checked={selected.has(c.id)}
                          onChange={() => toggleSelected(c.id)}
                        />
                      </td>
                    )}
                    <td className="px-3 py-2">
                      <span className="flex items-start gap-1.5">
                        {detailFields.length > 0 || detailFlags.length > 0 ? (
                          <button
                            type="button"
                            data-testid={`org-contacts-expand-${c.id}`}
                            aria-expanded={isOpen}
                            aria-label={isOpen ? t('contactsCard.detail.collapse') : t('contactsCard.detail.expand')}
                            onClick={() => setExpanded((prev) => {
                              const next = new Set(prev);
                              if (next.has(c.id)) next.delete(c.id); else next.add(c.id);
                              return next;
                            })}
                            className="mt-0.5 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                          >
                            {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                          </button>
                        ) : (
                          <span className="w-[22px] shrink-0" aria-hidden="true" />
                        )}
                        <span>
                          <span className="font-medium">{c.name ?? '—'}</span>
                          {requesterUnconfirmed(c) && (
                            <span
                              data-testid="contact-requester-unconfirmed"
                              className="ml-2 inline-flex rounded-full border border-warning/30 bg-warning/10 px-2 py-0.5 text-xs text-warning-ink"
                            >
                              {t('contactsCard.requesterConfirm.badge')}
                            </span>
                          )}
                          {c.isPrimary && (
                            <span
                              data-testid={`org-contacts-primary-${c.id}`}
                              className="ml-2 inline-flex rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs text-primary"
                            >
                              {c.siteId === null
                                ? t('contactsCard.primary.organization')
                                : t('contactsCard.primary.site', {
                                    site: pinned ?? missingSite,
                                  })}
                            </span>
                          )}
                        </span>
                      </span>
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">
                      <div>{c.email ? <a href={`mailto:${c.email}`} className={CONTACT_LINK}>{c.email}</a> : '—'}</div>
                      <div>{phone ? <a href={`tel:${phone}`} className={CONTACT_LINK}>{phone}</a> : '—'}</div>
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">{c.title ?? '—'}</td>
                    <td className="px-3 py-2" data-testid={`org-contacts-roles-${c.id}`}>
                      {c.roles.length === 0 ? '—' : (
                        <span className="flex flex-wrap gap-1">
                          {c.roles.map((role) => (
                            <span
                              key={role}
                              className="inline-flex rounded-full border bg-muted px-2 py-0.5 text-xs"
                            >
                              {isKnownRole(role)
                                ? t(/* i18n-dynamic */ ROLE_LABEL_KEYS[role])
                                : role}
                            </span>
                          ))}
                        </span>
                      )}
                    </td>
                    {portalState && (
                      <td className="px-3 py-2" data-testid={`org-contacts-portal-status-${c.id}`}>
                        {t(/* i18n-dynamic */ PORTAL_STATUS_LABEL_KEYS[portalState.status])}
                        <InviteMailChip state={portalState.inviteMail} testId={`org-contacts-invite-mail-${c.id}`} className="ml-1" />
                      </td>
                    )}
                    <td className="px-3 py-2 text-muted-foreground" data-testid={`org-contacts-site-${c.id}`}>
                      {c.siteId === null
                        ? t('contactsCard.organizationLevel')
                        : pinned
                          ? <EntityLink kind="site" id={canOpenSites ? c.siteId : ''} name={pinned} tone="muted" />
                          : missingSite}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <div className="flex items-center justify-end gap-1">
                        {/* An action, not a setting; renders nothing unless the Operator flag is on and the org can run offboarding. It is a launcher with its own dialog, so it stays beside the menu rather than inside it. */}
                        <OffboardPersonLauncher orgId={orgId} source="contact" contactId={c.id} label={c.name ?? c.email ?? c.id} testId={`offboard-launcher-contact-${c.id}`} />
                        <ActionMenu
                          label={t('contactsCard.actions.more')}
                          testId={`org-contacts-actions-${c.id}`}
                          items={items}
                          triggerClassName="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground"
                        />
                      </div>
                    </td>
                  </tr>
                  {isOpen && (detailFields.length > 0 || detailFlags.length > 0) && (
                    <tr data-testid={`org-contacts-detail-${c.id}`} className="border-b border-border/50 bg-muted/30 last:border-0">
                      <td colSpan={portal.available ? 8 : 7} className="px-3 py-3">
                        <div className="grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
                          {detailFields.map((field) => (
                            <div key={field.label} data-testid={`org-contacts-detail-field-${c.id}-${field.label}`}>
                              <span className="block text-muted-foreground">{field.label}</span>
                              <span className="block text-foreground">{field.value}</span>
                            </div>
                          ))}
                          {detailFlags.length > 0 && (
                            <div className="flex flex-wrap items-center gap-2 sm:col-span-2 lg:col-span-3">
                              {detailFlags.map((flag) => (
                                <span
                                  key={flag.label}
                                  data-testid={`org-contacts-detail-flag-${c.id}-${flag.label}`}
                                  className={`inline-flex rounded-full border px-2 py-0.5 ${
                                    flag.on
                                      ? 'border-primary/30 bg-primary/10 text-primary'
                                      : 'border-border bg-background text-muted-foreground'
                                  }`}
                                >
                                  {flag.label}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {!loadError && !tooManyToSearch && total > PAGE_SIZE && (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span data-testid="org-contacts-page">
            {t('contactsCard.pagination.summary', { from: rangeFrom, to: rangeTo, total })}
          </span>
          <span className="flex gap-2">
            <button
              type="button"
              data-testid="org-contacts-prev"
              disabled={page <= 1}
              onClick={() => setPage(Math.max(1, page - 1))}
              className="rounded-md border px-2 py-1 hover:bg-muted disabled:opacity-50"
            >
              {t('contactsCard.pagination.previous')}
            </button>
            <button
              type="button"
              data-testid="org-contacts-next"
              disabled={page >= pageCount}
              onClick={() => setPage(Math.min(pageCount, page + 1))}
              className="rounded-md border px-2 py-1 hover:bg-muted disabled:opacity-50"
            >
              {t('contactsCard.pagination.next')}
            </button>
          </span>
        </div>
      )}
      {deleting && (
        <ConfirmDialog
          open
          onClose={() => setDeleting(null)}
          onConfirm={() => void confirmDelete()}
          isLoading={deletingId !== null}
          title={t('contactsCard.deleteTitle')}
          message={t('contactsCard.confirmDelete', { name: deleting.label })}
          confirmLabel={t('contactsCard.actions.delete')}
          dialogTestId="org-contacts-delete-question"
          confirmTestId="org-contacts-delete-confirm"
        />
      )}
      {callerVerificationEnabled && verifyingContactId && (
        <ContactVerificationDrawer
          key={verifyingContactId}
          orgId={orgId}
          contactId={verifyingContactId}
          contactName={list.rows.find((c) => c.id === verifyingContactId)?.name ?? null}
          onClose={() => { setVerifyingContactId(null); window.location.hash = `contacts${otherKeys()}`; }}
        />
      )}
    </div>
  );
}
