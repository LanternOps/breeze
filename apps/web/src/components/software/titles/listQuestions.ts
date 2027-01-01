/**
 * What the server asks or refuses before Deny and "keep removing" change the
 * organization's default lists (#15430): the two questions, read from their 409,
 * and the words of the refusals.
 */
import type { SoftwareListConfirm, SoftwareListTakeover, SoftwareTitleKey } from '@breeze/shared';
import { i18n } from '../../../lib/i18n';
import { ActionError } from '../../../lib/runAction';
import { SOFTWARE_POLICY_WOULD_NOT_APPLY, wouldNotApplyMessage } from '../softwarePolicyCompetitors';
import { DEFAULT_ALLOWLIST, DEFAULT_BLOCKLIST, namedDefaultLists, softwarePolicyDisplayName } from '../softwarePolicyName';
import { movedOrganizationLine } from './defaultListNotes';

const TAKEOVER_UNCONFIRMED = 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED';
const DENY_OTHER_VENDORS = 'SOFTWARE_DENY_OTHER_VENDORS';

/** A question of the server. `kind` is the field of `SoftwareListConfirm` that takes its code. */
export type ListQuestion =
  | {
    kind: 'takeover'; confirmCode: string; facts: SoftwareListTakeover;
    /** How many of the chosen titles are denied; the others are skipped. Absent from an older server. */
    titleCount?: number;
  }
  | {
    /** The same name from other vendors, which the denial also covers. `titles` names the first of `titleCount`. */
    kind: 'otherVendors'; confirmCode: string; titles: SoftwareTitleKey[]; titleCount: number;
    /** The default list that the denial goes on. Absent from a server that denies on the Default Blocklist alone. */
    policyName?: string;
  };

type Fields = Record<string, unknown>;
const numbers = (fields: Fields, ...keys: string[]) => keys.every((key) => typeof fields[key] === 'number');
const everyEntry = (list: unknown, holds: (entry: Fields) => boolean) =>
  Array.isArray(list) && list.every((entry) => { const fields = fieldsOf(entry); return fields !== null && holds(fields); });
const fieldsOf = (value: unknown): Fields | null => (value && typeof value === 'object' ? (value as Fields) : null);

function readTakeover(value: unknown): SoftwareListTakeover | null {
  const facts = fieldsOf(value);
  const removing = fieldsOf(facts?.removing);
  const complete = facts && removing
    && numbers(facts, 'gainedDeviceCount', 'storedRuleCount') && typeof facts.futureDevices === 'boolean'
    && everyEntry(facts.displaced, (policy) => numbers(policy, 'deviceCount'))
    && numbers(removing, 'count') && everyEntry(removing.rules, (rule) => typeof rule.name === 'string' && numbers(rule, 'waitHours'));
  return complete ? (value as SoftwareListTakeover) : null;
}

/**
 * The question in a refused answer, or null when it is none. Null too for a
 * question without its code or some of its facts: nobody can say yes to what
 * the page cannot show.
 */
export function readListQuestion(status: number, code: string | undefined, body: unknown): ListQuestion | null {
  const answer = fieldsOf(body);
  const confirmCode = answer?.confirmCode;
  if (status !== 409 || !answer || typeof confirmCode !== 'string' || confirmCode === '') return null;
  const counted = typeof answer.titleCount === 'number' ? answer.titleCount : undefined;
  if (code === TAKEOVER_UNCONFIRMED) {
    const facts = readTakeover(answer.takeover);
    return facts && { kind: 'takeover', confirmCode, facts, ...(counted === undefined ? {} : { titleCount: counted }) };
  }
  if (code === DENY_OTHER_VENDORS) {
    const titles = Array.isArray(answer.titles)
      ? (answer.titles as SoftwareTitleKey[]).filter((title) => typeof title?.name === 'string')
      : [];
    const policyName = typeof answer.policyName === 'string' && answer.policyName !== '' ? answer.policyName : undefined;
    return titles.length > 0
      ? { kind: 'otherVendors', confirmCode, titles, titleCount: counted ?? titles.length, ...(policyName ? { policyName } : {}) }
      : null;
  }
  return null;
}

/** `suppressErrorToast` of a write that can be asked about: the question is shown, not toasted. */
export const isListQuestion = (status: number, code: string | undefined, body?: unknown): boolean =>
  readListQuestion(status, code, body) !== null;

export const questionOf = (err: unknown): ListQuestion | null =>
  err instanceof ActionError ? readListQuestion(err.status, err.code, err.body) : null;

/** `confirm` beside the body of a request, or nothing before the first yes. */
export const confirmField = (confirm: SoftwareListConfirm | undefined): { confirm?: SoftwareListConfirm } => (confirm ? { confirm } : {});

/** A write that only a switched-off list could take; undefined when the answer does not name it. */
export function listOffMessage(body: unknown): string | undefined {
  const lists = fieldsOf(body)?.lists;
  if (!Array.isArray(lists) || lists.length === 0) return undefined;
  return i18n.t('policies:software.softwareInventory.approved.listOff', { lists: lists.map((name) => `"${softwarePolicyDisplayName(String(name))}"`).join(', ') });
}

/** The server's own words, for an answer without the field that the page writes its sentence from. */
function serverText(body: unknown): string | undefined {
  const text = fieldsOf(body)?.error;
  return typeof text === 'string' && text.trim() !== '' ? text.trim() : undefined;
}

function managedMessage(body: unknown): string {
  const policy = fieldsOf(body)?.configPolicyName;
  if (typeof policy === 'string' && policy !== '') return i18n.t('policies:software.softwareInventory.listQuestion.managedNamed', { policy });
  // Null: a policy the reader may not see. Absent: the server's sentence says what it can.
  return (policy === undefined ? serverText(body) : undefined) ?? i18n.t('policies:software.softwareInventory.listQuestion.managed');
}

function requiredMessage(body: unknown): string {
  const rule = fieldsOf(fieldsOf(body)?.rule)?.name;
  const titles = fieldsOf(body)?.titles;
  const title = Array.isArray(titles) && titles.length === 1 ? fieldsOf(titles[0])?.name : undefined;
  if (typeof rule === 'string' && rule !== '' && typeof title === 'string' && title !== '') {
    return i18n.t('policies:software.oppositeRules.requiredBoth', { title, rule });
  }
  if (typeof rule === 'string' && rule !== '') return i18n.t('policies:software.softwareInventory.listQuestion.requiredNamed', { rule });
  return serverText(body) ?? i18n.t('policies:software.softwareInventory.listQuestion.required');
}

/** A refusal with the titles it is about, as far as the server names them. */
function withTitles(message: string, body: unknown): string {
  const titles = fieldsOf(body)?.titles;
  const names = Array.isArray(titles) ? titles.flatMap((title) => { const name = fieldsOf(title)?.name; return typeof name === 'string' ? [name] : []; }) : [];
  return names.length > 0 ? `${message} (${names.join(', ')})` : message;
}

/**
 * "Keep removing" would start more than the chosen titles. Only the words of
 * the server say on which list, and for the Default Allowlist why: those are
 * shown as they are. A text that names neither list gets words without a list.
 */
function wouldArmMessage(body: unknown): string {
  const said = serverText(body);
  if (said?.includes(DEFAULT_ALLOWLIST)) return withTitles(said, body);
  if (!said?.includes(DEFAULT_BLOCKLIST)) return withTitles(i18n.t('errors:KEEP_REMOVING_WOULD_ARM_LIST'), body);
  const { lists } = namedDefaultLists();
  const named = fieldsOf(body)?.titles;
  // The server names the other titles that are set to be removed. Without them the reason is automatic uninstall of the whole list.
  return Array.isArray(named) && named.length > 0
    ? withTitles(i18n.t('policies:software.titleRemoval.wouldArmBlocklist', { lists }), body)
    : i18n.t('policies:software.titleRemoval.wouldArmWholeList', { lists });
}

function refusalText(code: string, body: unknown): string | undefined {
  switch (code) {
    case 'SOFTWARE_DEFAULT_LIST_OFF': return listOffMessage(body);
    case 'SOFTWARE_MANAGED_BY_POLICY': return managedMessage(body);
    case 'SOFTWARE_TITLE_REQUIRED': return requiredMessage(body);
    case 'KEEP_REMOVING_WOULD_ARM_LIST': return wouldArmMessage(body);
    case 'SOFTWARE_LIST_ANSWERS_NOT_READY': return i18n.t('policies:software.softwareInventory.listQuestion.notReady');
    // A question that could not be read: see `readListQuestion`.
    case TAKEOVER_UNCONFIRMED:
    case DENY_OTHER_VENDORS: return i18n.t('policies:software.softwareInventory.listQuestion.unreadable');
    default: return undefined;
  }
}

/** The words of a refused write to a default list of `orgId`; undefined for a code that keeps the words of the server. */
export function listRefusalMessage(code: string, body: unknown, orgId: string | null): string | undefined {
  if (code === SOFTWARE_POLICY_WOULD_NOT_APPLY) return wouldNotApplyMessage(body);
  const text = refusalText(code, body);
  return text && [text, ...(orgId ? movedOrganizationLine(orgId) : [])].join(' ');
}
