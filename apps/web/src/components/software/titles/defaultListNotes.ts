/**
 * What a write to one of the organization's default lists did besides the entry
 * itself, for Approve, Deny and Keep removing: one set of words, because the
 * server answers all three with the same two fields.
 */
import type {
  SoftwareApproveFacts,
  SoftwareTitleAlsoAllowed,
  SoftwareTitleApproveSkipCode,
  SoftwareTitleCoveringRule,
  SoftwareTitleSwitchedOffList,
} from '@breeze/shared';
import { i18n } from '../../../lib/i18n';
import { formatNumber } from '../../../lib/i18n/format';
import { navigateTo } from '../../../lib/navigation';
import { applyOrgSwitch, keepHashAcrossOrgSwitch } from '../../../lib/orgSwitch';
import { useOrgStore } from '../../../stores/orgStore';
import { showToast } from '../../shared/Toast';
import { parseListHash, writeListHash } from '../../shared/list/useListHashState';
import { closeDrawerHash, inventorySiteHash, readSiteHash, SOFTWARE_APP_DEVICES_HASH_PREFIX, writeDrawerHash } from '../softwareDeviceList';
import { competitorList, firstNames, reachNote, type SoftwarePolicyCompetitor } from '../softwarePolicyCompetitors';
import { DEFAULT_ALLOWLIST, DEFAULT_BLOCKLIST, softwarePolicyDisplayName } from '../softwarePolicyName';
import type { SoftwareTitleKey } from './types';

type DefaultListName = typeof DEFAULT_ALLOWLIST | typeof DEFAULT_BLOCKLIST;

export interface DefaultListWriteNotes {
  /** The policies the default list now takes precedence over. */
  overrides?: SoftwarePolicyCompetitor[];
  /** Whether the organization's default configuration policy could be linked to the list, and why not. */
  defaultConfigPolicyLink?: { linked: boolean; error?: string };
}

/** The policies the list overrides, as a sentence, or null when there is none. */
function overridesNote(policy: DefaultListName, result: DefaultListWriteNotes | null | undefined): string | null {
  const overrides = result?.overrides ?? [];
  return overrides.length > 0
    ? i18n.t('policies:software.softwareInventory.nowOverridesPolicies', { policy: softwarePolicyDisplayName(policy), names: competitorList(overrides) })
    : null;
}

/** That the list was not linked, and the server's reason, or null when it was. */
function notLinkedNote(policy: DefaultListName, result: DefaultListWriteNotes | null | undefined): string | null {
  const link = result?.defaultConfigPolicyLink;
  return link && link.linked === false
    ? i18n.t('policies:software.softwareInventory.defaultListNotLinked', { policy: softwarePolicyDisplayName(policy), reason: link.error ?? '' })
    : null;
}

/** Warns of the policies the list overrides and of a list that was not linked. The entry is saved either way. */
export function noteDefaultListWrite(
  policy: DefaultListName,
  result: DefaultListWriteNotes | null | undefined,
): void {
  for (const message of [overridesNote(policy, result), notLinkedNote(policy, result)]) {
    if (message) showToast({ type: 'warning', message });
  }
}

// ---------------------------------------------------------------------------
// What an Approve did (#15430)
// ---------------------------------------------------------------------------

/** Where a write went: the organization and the site in view when it was sent, whatever the header shows by now. */
export interface WrittenIn {
  orgId: string;
  siteId: string | null;
}

/** The answer of an Approve, for one title and for many. Every field is absent when it has nothing to say, and from an older server. */
export interface ApproveAnswer extends SoftwareApproveFacts, DefaultListWriteNotes {
  /** The other denials that still cover each title. */
  covered: ReadonlyArray<readonly SoftwareTitleCoveringRule[]>;
  /** Many titles: why some were skipped. */
  skippedReasons?: Partial<Record<SoftwareTitleApproveSkipCode, number>>;
  /** The titles that `waitingRemovals` counts: not the skipped ones. Undefined when the answer does not tell. */
  answered?: readonly SoftwareTitleKey[];
  /** The devices on which the title's status line, for the site in view, counts a person's removal as queued. */
  queuedOn(title: SoftwareTitleKey): number;
}

interface ApproveNotes {
  /** What the person has to act on, the most important first. Shown in the toast's message. */
  act: string[];
  /** What is good to know. Shown in the toast's detail. */
  info: string[];
  /** Something still speaks against the title (a rule that denies it, an uninstall that waits), or the list is not in effect. */
  warns: boolean;
}

/** `SoftwareApproveFacts.alsoAllows` names at most so many titles, and vendors of each: at this length there may be more. */
const ALSO_ALLOWS_MAX = 50;

/** `text` with a full stop; one that ends with an empty reason loses its colon. */
function sentence(text: string): string {
  const said = text.replace(/[\s:]+$/, '');
  return /[.!?]$/.test(said) ? said : `${said}.`;
}

/** The sentences of a toast's detail in one line; only the last one keeps its full stop. */
const joinParts = (parts: readonly string[]) =>
  parts.map((part, i) => (i < parts.length - 1 ? part.replace(/\.$/, '') : part)).join(' · ');

const ruleLabel = (rule: SoftwareTitleCoveringRule) => (rule.vendor ? `${rule.name} (${rule.vendor})` : rule.name);

/** The rules of one kind that still deny a title: how many titles, and the rules by name, each once. */
function denials(covered: ApproveAnswer['covered'], removes: boolean): { count: number; rules: string } {
  const perTitle = covered.map((rules) => rules.filter((rule) => rule.removes === removes)).filter((rules) => rules.length > 0);
  return { count: perTitle.length, rules: firstNames([...new Set(perTitle.flat().map(ruleLabel))]) };
}

function deniedNote(name: string | null, { count, rules }: { count: number; rules: string }, removes: boolean): string {
  if (name !== null) {
    return removes
      ? i18n.t('policies:software.softwareInventory.approved.deniedRemoves', { name, rules })
      : i18n.t('policies:software.softwareInventory.approved.denied', { name, rules });
  }
  return removes
    ? i18n.t('policies:software.softwareInventory.approved.deniedRemovesMany', { count, formatted: formatNumber(count), rules })
    : i18n.t('policies:software.softwareInventory.approved.deniedMany', { count, formatted: formatNumber(count), rules });
}

function switchedOffNote(name: string | null, { name: stored, answer, titleCount }: SoftwareTitleSwitchedOffList): string {
  const list = softwarePolicyDisplayName(stored);
  if (name !== null) {
    return answer === 'denied'
      ? i18n.t('policies:software.softwareInventory.approved.offDenied', { list, name })
      : i18n.t('policies:software.softwareInventory.approved.offApproved', { list, name });
  }
  return answer === 'denied'
    ? i18n.t('policies:software.softwareInventory.approved.offDeniedMany', { list, count: titleCount, formatted: formatNumber(titleCount) })
    : i18n.t('policies:software.softwareInventory.approved.offApprovedMany', { list, count: titleCount, formatted: formatNumber(titleCount) });
}

function waitingNote(name: string | null, count: number): string {
  return name !== null
    ? i18n.t('policies:software.softwareInventory.approved.waiting', { name, count, formatted: formatNumber(count) })
    : i18n.t('policies:software.softwareInventory.approved.waitingMany', { count, formatted: formatNumber(count) });
}

function otherVendorsNote(name: string | null, also: readonly SoftwareTitleAlsoAllowed[]): string {
  if (name !== null) {
    const vendors = firstNames(also[0]!.vendors, ALSO_ALLOWS_MAX);
    return i18n.t('policies:software.softwareInventory.approved.otherVendors', { name, vendors });
  }
  const titles = also.map((entry) => `${entry.title.name} (${firstNames(entry.vendors, ALSO_ALLOWS_MAX)})`);
  return i18n.t('policies:software.softwareInventory.approved.otherVendorsMany', { titles: firstNames(titles, ALSO_ALLOWS_MAX) });
}

function approveNotes(titles: readonly SoftwareTitleKey[], answer: ApproveAnswer, notSaved: readonly string[]): ApproveNotes {
  // One title is named; many are counted.
  const one = titles.length === 1 ? titles[0]!.name : null;
  const removing = denials(answer.covered, true);
  const denying = denials(answer.covered, false);
  // An absent field and a null one both have nothing to say.
  const waiting = answer.waitingRemovals ?? 0;
  const required = answer.alreadyRequired ?? 0;
  const also = answer.alsoAllows ?? [];
  const switchedOffLists = answer.switchedOffLists ?? [];
  const { reach } = answer;
  const notLinked = notLinkedNote(DEFAULT_ALLOWLIST, answer);
  const overrides = overridesNote(DEFAULT_ALLOWLIST, answer);

  const act: string[] = [];
  if (removing.count > 0) act.push(deniedNote(one, removing, true));
  if (waiting > 0) act.push(waitingNote(one, waiting));
  if (denying.count > 0) act.push(deniedNote(one, denying, false));
  act.push(...notSaved.map(sentence));
  if (notLinked) act.push(sentence(notLinked));
  act.push(...switchedOffLists.map((list) => switchedOffNote(one, list)));

  const info: string[] = [];
  if (reach && reach.decidedElsewhere > 0) info.push(reachNote(reach));
  if (overrides) info.push(overrides);
  if (also.length > 0) info.push(otherVendorsNote(one, also));
  if (required > 0) {
    info.push(i18n.t('policies:software.softwareInventory.approved.requiredMany', { count: required, formatted: formatNumber(required) }));
  }
  return { act, info, warns: removing.count + denying.count + waiting > 0 || notLinked !== null };
}

const organizationName = (orgId: string) => useOrgStore.getState().organizations.find((org) => org.id === orgId)?.name;

function organizationLine(orgId: string): string[] {
  const name = organizationName(orgId);
  return name ? [i18n.t('policies:software.softwareInventory.bulk.organization', { name })] : [];
}

/** "Organization: …" when the header has moved on from the organization the write went to, else nothing. */
export function movedOrganizationLine(orgId: string): string[] {
  return useOrgStore.getState().currentOrgId === orgId ? [] : organizationLine(orgId);
}

/** Opens a page of this app in `orgId`, switching back to it when the header shows another one. */
function openIn(orgId: string, href: string): void {
  if (useOrgStore.getState().currentOrgId === orgId) {
    void navigateTo(href);
    return;
  }
  const message = i18n.t('common:layout.org.toast.switched', { name: organizationName(orgId) ?? '' });
  const { pathname, hash } = new URL(href, window.location.origin);
  let release = () => {};
  let destination: [string?] = [href];
  if (pathname === window.location.pathname) {
    // A new hash alone would not load the page again, and what it shows would stay the other organization's.
    release = keepHashAcrossOrgSwitch(() => hash);
    destination = [];
  }
  applyOrgSwitch(orgId, message, ...destination).finally(release).catch((err: unknown) => console.error('[software] opening the organization of an Approve failed', err));
}

const INVENTORY_PATH = '/software-inventory';

/** The inventory with the title's devices open, filtered to the ones whose removal is queued. */
function waitingRemovalsHref(title: SoftwareTitleKey, { orgId, siteId }: WrittenIn): string {
  const { pathname, hash } = window.location;
  // On the list it was clicked from, its search, filter and sort stay behind the drawer; those of an open drawer go.
  const stays = pathname === INVENTORY_PATH && !hash.startsWith('#policies')
    && useOrgStore.getState().currentOrgId === orgId && readSiteHash(hash) === siteId;
  const base = stays ? closeDrawerHash(hash) : siteId ? `#${inventorySiteHash(siteId)}` : '#inventory';
  const opened = writeDrawerHash(base, title);
  const opts = { hashPrefix: SOFTWARE_APP_DEVICES_HASH_PREFIX };
  return INVENTORY_PATH + writeListHash(opened, {
    ...parseListHash(opened, opts),
    filter: { operator: 'AND', conditions: [{ field: 'softwareRemoval.status', operator: 'in', value: ['queued'] }] },
    page: 1,
  }, opts);
}

/**
 * The one place to act on the answer, or undefined. The waiting uninstalls are
 * linked only when the title's status line counted exactly these devices: the
 * answer also counts uninstalls that were ordered on a device's own page, for
 * another vendor's title of the name or outside the site in view, and the drawer
 * lists none of those.
 */
function approveLink(answer: ApproveAnswer, where: WrittenIn) {
  const waiting = answer.waitingRemovals ?? 0;
  if (waiting > 0) {
    const queued = (answer.answered ?? [])
      .map((title) => ({ title, count: answer.queuedOn(title) }))
      .filter(({ count }) => count > 0);
    if (queued.length === 1 && queued[0]!.count === waiting) {
      const { title } = queued[0]!;
      return {
        label: i18n.t('policies:software.softwareInventory.approved.showWaiting'),
        onClick: () => openIn(where.orgId, waitingRemovalsHref(title, where)),
      };
    }
  }
  if ((answer.switchedOffLists ?? []).length > 0 || (answer.skippedReasons?.SOFTWARE_DEFAULT_LIST_OFF ?? 0) > 0) {
    return {
      label: i18n.t('policies:software.softwareInventory.approved.showInactive'),
      onClick: () => openIn(where.orgId, '/software-policies#policies&policyStatus=inactive'),
    };
  }
  return undefined;
}

/**
 * The answer of an Approve as one toast. `toast.message` says what was saved;
 * what the person has to act on follows it, and the rest goes into the detail
 * between `toast.lead` and `toast.details`. `toast.notSaved` are the lines of the
 * titles that no list could take, which a person can put right. A toast to act
 * on names its organization and stays until it is dismissed.
 */
export function showApproveAnswer(
  toast: { type: 'success' | 'warning' | 'info'; message: string; notSaved?: string[]; lead?: string[]; details: string[] },
  titles: readonly SoftwareTitleKey[],
  answer: ApproveAnswer,
  where: WrittenIn,
): void {
  const { act, info, warns } = approveNotes(titles, answer, toast.notSaved ?? []);
  const action = approveLink(answer, where);
  const stays = act.length > 0;
  const said = stays ? sentence(toast.message) : toast.message;
  const detail = [
    // Not among the parts: a full stop at its end belongs to the name.
    ...(stays ? organizationLine(where.orgId) : movedOrganizationLine(where.orgId)),
    joinParts([...(toast.lead ?? []), ...info, ...toast.details]),
  ].filter(Boolean).join(' · ');
  showToast({
    type: warns ? 'warning' : toast.type,
    message: [said, ...act].join(' '),
    ...(detail ? { detail } : {}),
    ...(action ? { action } : {}),
    ...(stays ? { duration: 0 } : {}),
  });
}
