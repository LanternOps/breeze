/**
 * What a write to one of the organization's default lists did besides the entry
 * itself, for Approve, Deny and Keep removing: one set of words, because the
 * server answers all three with the same two fields.
 */
import type { SoftwareApproveFacts, SoftwareTitleApproveSkipCode, SoftwareTitleCoveringRule } from '@breeze/shared';
import { i18n } from '../../../lib/i18n';
import { formatNumber } from '../../../lib/i18n/format';
import { navigateTo } from '../../../lib/navigation';
import { applyOrgSwitch } from '../../../lib/orgSwitch';
import { useOrgStore } from '../../../stores/orgStore';
import { showToast } from '../../shared/Toast';
import { parseListHash, writeListHash } from '../../shared/list/useListHashState';
import { inventorySiteHash, readSiteHash, SOFTWARE_APP_DEVICES_HASH_PREFIX, writeDrawerHash } from '../softwareDeviceList';
import { competitorList, firstNames, reachNote, type SoftwarePolicyCompetitor } from '../softwarePolicyCompetitors';
import type { SoftwareTitleKey } from './types';

export interface DefaultListWriteNotes {
  /** The policies the default list now takes precedence over. */
  overrides?: SoftwarePolicyCompetitor[];
  /** Whether the organization's default configuration policy could be linked to the list, and why not. */
  defaultConfigPolicyLink?: { linked: boolean; error?: string };
}

/** Warns of the policies the list overrides and of a list that was not linked. The entry is saved either way. */
export function noteDefaultListWrite(
  policy: 'Default Allowlist' | 'Default Blocklist',
  result: DefaultListWriteNotes | null | undefined,
): void {
  if (result?.overrides && result.overrides.length > 0) {
    showToast({
      type: 'warning',
      message: i18n.t('policies:software.softwareInventory.nowOverridesPolicies', {
        policy,
        names: competitorList(result.overrides),
      }),
    });
  }
  const link = result?.defaultConfigPolicyLink;
  if (link && link.linked === false) {
    showToast({
      type: 'warning',
      message: i18n.t('policies:software.softwareInventory.defaultListNotLinked', { policy, reason: link.error ?? '' }),
    });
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
export interface ApproveAnswer extends SoftwareApproveFacts {
  /** The other denials that still cover each title. */
  covered: ReadonlyArray<readonly SoftwareTitleCoveringRule[]>;
  /** Many titles: why some were skipped. */
  skippedReasons?: Partial<Record<SoftwareTitleApproveSkipCode, number>>;
  /** The devices on which the title's status line, for the site in view, counts a person's removal as queued. */
  queuedOn(title: SoftwareTitleKey): number;
}

interface ApproveNotes {
  /** What the person has to act on, the most important first. Shown in the toast's message, which is never cut. */
  act: string[];
  /** What is good to know. Shown in the toast's detail. */
  info: string[];
  /** Something still speaks against the title: a rule that denies it, or an uninstall that waits. */
  warns: boolean;
}

/** `SoftwareApproveFacts.alsoAllows` names at most so many titles, and vendors of each: at this length there may be more. */
const ALSO_ALLOWS_MAX = 50;

const ruleLabel = (rule: SoftwareTitleCoveringRule) => (rule.vendor ? `${rule.name} (${rule.vendor})` : rule.name);

function approveNotes(titles: readonly SoftwareTitleKey[], answer: ApproveAnswer): ApproveNotes {
  const one = titles.length === 1 ? titles[0]!.name : null;
  const t = (key: string, values: Record<string, unknown>) => i18n.t(/* i18n-dynamic */ `policies:software.softwareInventory.approved.${key}`, values);
  /** `key` for one title, `keyMany` with the number of titles for many. */
  const forTitles = (key: string, count: number, values: Record<string, unknown>) =>
    one === null ? t(`${key}Many`, { count, formatted: formatNumber(count), ...values }) : t(key, { name: one, ...values });

  const denied = (removes: boolean): string[] => {
    const rules = answer.covered.map((list) => list.filter((rule) => rule.removes === removes)).filter((list) => list.length > 0);
    if (rules.length === 0) return [];
    const names = firstNames([...new Set(rules.flat().map(ruleLabel))]);
    return [forTitles(removes ? 'deniedRemoves' : 'denied', rules.length, { rules: names })];
  };
  const [removing, denying] = [denied(true), denied(false)];
  const waiting = answer.waitingRemovals ?? 0;
  const act = [
    ...removing,
    ...(waiting > 0
      ? [t(one === null ? 'waitingMany' : 'waiting', { name: one, count: waiting, formatted: formatNumber(waiting) })]
      : []),
    ...denying,
    ...(answer.switchedOffLists ?? []).map(({ name, answer: held, titleCount }) =>
      forTitles(held === 'denied' ? 'offDenied' : 'offApproved', titleCount, { list: name })),
  ];

  const info: string[] = [];
  if (answer.reach && answer.reach.decidedElsewhere > 0) info.push(reachNote(answer.reach));
  const also = answer.alsoAllows ?? [];
  if (also.length > 0) {
    info.push(one === null
      ? t('otherVendorsMany', {
        titles: firstNames(also.map((entry) => `${entry.title.name} (${firstNames(entry.vendors, ALSO_ALLOWS_MAX)})`), ALSO_ALLOWS_MAX),
      })
      : t('otherVendors', { name: one, vendors: firstNames(also[0]!.vendors, ALSO_ALLOWS_MAX) }));
  }
  const required = answer.alreadyRequired ?? 0;
  if (one === null && required > 0) info.push(t('requiredMany', { count: required, formatted: formatNumber(required) }));
  return { act, info, warns: removing.length + denying.length + waiting > 0 };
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
  applyOrgSwitch(orgId, message, href).catch((err: unknown) => console.error('[software] opening the organization of an Approve failed', err));
}

const INVENTORY_PATH = '/software-inventory';

/** The inventory with the title's devices open, filtered to the ones whose removal is queued. */
function waitingRemovalsHref(title: SoftwareTitleKey, { orgId, siteId }: WrittenIn): string {
  const { pathname, hash } = window.location;
  // On the list it was clicked from, its search, filter and sort stay behind the drawer.
  const stays = pathname === INVENTORY_PATH && !hash.startsWith('#policies')
    && useOrgStore.getState().currentOrgId === orgId && readSiteHash(hash) === siteId;
  const base = stays ? hash : siteId ? `#${inventorySiteHash(siteId)}` : '#inventory';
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
function approveLink(titles: readonly SoftwareTitleKey[], answer: ApproveAnswer, where: WrittenIn) {
  const waiting = answer.waitingRemovals ?? 0;
  if (waiting > 0) {
    const queued = titles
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
 * between `toast.lead` and `toast.details`. A toast to act on names its
 * organization and stays until it is dismissed.
 */
export function showApproveAnswer(
  toast: { type: 'success' | 'warning' | 'info'; message: string; lead?: string[]; details: string[] },
  titles: readonly SoftwareTitleKey[],
  answer: ApproveAnswer,
  where: WrittenIn,
): void {
  const { act, info, warns } = approveNotes(titles, answer);
  const action = approveLink(titles, answer, where);
  const { SOFTWARE_ANSWER_NOT_STORABLE: noList = 0, SOFTWARE_DEFAULT_LIST_OFF: listOff = 0 } = answer.skippedReasons ?? {};
  const stays = act.length > 0 || noList + listOff > 0;
  const said = act.length > 0 && !/[.!?]$/.test(toast.message) ? `${toast.message}.` : toast.message;
  const detail = [
    ...(stays ? organizationLine(where.orgId) : movedOrganizationLine(where.orgId)),
    ...(toast.lead ?? []),
    ...info,
    ...toast.details,
  ].join(' · ');
  showToast({
    type: warns ? 'warning' : toast.type,
    message: [said, ...act].join(' '),
    ...(detail ? { detail } : {}),
    ...(action ? { action } : {}),
    ...(stays ? { duration: 0 } : {}),
  });
}
