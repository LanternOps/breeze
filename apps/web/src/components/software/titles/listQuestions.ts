/**
 * What the server asks or refuses before Deny and "keep removing" change the
 * organization's default lists (#15430): the two questions, read from their 409,
 * and the words of the refusals.
 */
import type { SoftwareListConfirm, SoftwareListTakeover, SoftwareTitleKey } from '@breeze/shared';
import { i18n } from '../../../lib/i18n';
import { ActionError } from '../../../lib/runAction';
import { SOFTWARE_POLICY_WOULD_NOT_APPLY, wouldNotApplyMessage } from '../softwarePolicyCompetitors';
import { softwarePolicyDisplayName } from '../softwarePolicyName';
import { movedOrganizationLine } from './defaultListNotes';

const TAKEOVER_UNCONFIRMED = 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED';
const DENY_OTHER_VENDORS = 'SOFTWARE_DENY_OTHER_VENDORS';

/** A question of the server. `kind` is the field of `SoftwareListConfirm` that takes its code. */
export type ListQuestion =
  | { kind: 'takeover'; confirmCode: string; facts: SoftwareListTakeover }
  /** The same name from other vendors, which the denial also covers. */
  | { kind: 'otherVendors'; confirmCode: string; titles: SoftwareTitleKey[] };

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
  if (code === TAKEOVER_UNCONFIRMED) {
    const facts = readTakeover(answer.takeover);
    return facts && { kind: 'takeover', confirmCode, facts };
  }
  if (code === DENY_OTHER_VENDORS) {
    const titles = Array.isArray(answer.titles)
      ? (answer.titles as SoftwareTitleKey[]).filter((title) => typeof title?.name === 'string')
      : [];
    return titles.length > 0 ? { kind: 'otherVendors', confirmCode, titles } : null;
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

/** The server's sentence, which names the rule or the policy, and where to change it; undefined when it sent none. */
function namedByServer(body: unknown, where: string): string | undefined {
  const text = fieldsOf(body)?.error;
  return typeof text === 'string' && text.trim() !== '' ? `${text.trim().replace(/([^.!?])$/, '$1.')} ${where}` : undefined;
}

function managedMessage(body: unknown): string {
  const policy = fieldsOf(body)?.configPolicyName;
  if (typeof policy === 'string' && policy !== '') return i18n.t('policies:software.softwareInventory.listQuestion.managedNamed', { policy });
  // Null: a policy the reader may not see. Absent: the server's sentence says what it can.
  const named = policy === undefined
    ? namedByServer(body, i18n.t('policies:software.softwareInventory.listQuestion.changeConfigPolicy'))
    : undefined;
  return named ?? i18n.t('policies:software.softwareInventory.listQuestion.managed');
}

function refusalText(code: string, body: unknown): string | undefined {
  switch (code) {
    case 'SOFTWARE_DEFAULT_LIST_OFF': return listOffMessage(body);
    case 'SOFTWARE_MANAGED_BY_POLICY': return managedMessage(body);
    case 'SOFTWARE_TITLE_REQUIRED':
      return namedByServer(body, i18n.t('policies:software.softwareInventory.listQuestion.changeRule'))
        ?? i18n.t('policies:software.softwareInventory.listQuestion.required');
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
