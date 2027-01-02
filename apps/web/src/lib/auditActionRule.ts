import enAdmin from '../locales/en/admin.json';

/**
 * The one rule for an audit action that has no text of its own: what it is
 * about, then what was done ("Custom field: created", "Contract: activated").
 * The server writes more than a thousand actions, so most of them read like
 * this. Both halves come from the language files: the names of resources are
 * `admin:audit.resourceTypes`, the rest is `admin:audit.actionWords`. A part
 * that has no word there stays readable English.
 */
export interface AuditActionWords {
  /** `{subject}: {done}` */
  template: string;
  /** What was done: "created", "cancelled". */
  done: Record<string, string>;
  /** Parts of an action that are no resource type, in the singular. */
  parts: Record<string, string>;
  resourceTypes: Record<string, string>;
}

const { template, done, parts } = enAdmin.audit.actionWords;
export const ENGLISH_ACTION_WORDS: AuditActionWords = { template, done, parts, resourceTypes: enAdmin.audit.resourceTypes };

/** The words of the server for what was done, by the name of their text. */
const DONE: Record<keyof typeof done, string> = {
  accepted: 'accept accepted', acknowledged: 'acknowledge acknowledged', activated: 'activate activated reactivate enable enabled',
  added: 'add added attach attached', applied: 'apply applied', approved: 'approve approved', archived: 'archive archived',
  assigned: 'assign assigned', cancelled: 'cancel cancelled canceled abort aborted', checked: 'check checked', cleared: 'clear cleared',
  closed: 'close closed', completed: 'complete completed finish finished done', confirmed: 'confirm confirmed', connected: 'connect connected',
  converted: 'convert converted', copied: 'clone copy copied duplicate', created: 'create created', deactivated: 'deactivate deactivated disable disabled',
  declined: 'decline declined', deleted: 'delete deleted soft_deleted', denied: 'deny denied', disconnected: 'disconnect disconnected',
  detached: 'detach detached', authorized: 'authorize authorized reauthorize', promoted: 'promote promoted', extended: 'extend extended',
  dismissed: 'dismiss dismissed', downloaded: 'download downloaded', executed: 'execute executed run', expired: 'expire expired', exported: 'export exported', failed: 'failed',
  flagged: 'flag flagged', generated: 'generate generated', granted: 'grant granted', imported: 'import imported pull pulled', invited: 'invite invited bulk_invite sso_invite resend_invite',
  issued: 'issue issued minted', linked: 'link linked map mapped', merged: 'merge merged', moved: 'move moved', opened: 'open opened', paused: 'pause paused',
  previewed: 'preview previewed', published: 'publish published', purged: 'purge purged permanent_delete', queued: 'queue queued enqueue enqueued', recorded: 'record recorded',
  refreshed: 'refresh refreshed', refused: 'refuse refused reject rejected', registered: 'register registered', released: 'release released',
  removed: 'remove removed unregister unregistered', reopened: 'reopen reopened', reordered: 'reorder reordered', replaced: 'replace replaced',
  requested: 'request requested', resent: 'resend resent', reset: 'reset', resolved: 'resolve resolved', restored: 'restore restored', resumed: 'resume resumed continue',
  retired: 'retire retired', retried: 'retry retried', revoked: 'revoke revoked', rolledBack: 'rollback revert reverted reversed', rotated: 'rotate rotated',
  sent: 'send sent push pushed', set: 'set', started: 'start started trigger triggered manual_trigger', stopped: 'stop stopped interrupt',
  submitted: 'submit submitted', suspended: 'suspend suspended', synced: 'sync synced', tested: 'test tested', unlinked: 'unlink unlinked unmap', unpublished: 'unpublish unpublished',
  updated: 'update updated edit edited change changed upsert save', uploaded: 'upload uploaded', verified: 'verify verified', viewed: 'view viewed',
  voided: 'void voided', withdrawn: 'withdraw withdrawn',
};
const DONE_OF: ReadonlyMap<string, string> = new Map(
  Object.entries(DONE).flatMap(([name, words]) => words.split(' ').map((word) => [word, name] as const)),
);

/** The catch-all rows of the API are named `api.<method>.<path>`, with `:id` and `:n` for the ids. */
const METHOD_DONE: Readonly<Record<string, string>> = { post: 'submitted', put: 'updated', patch: 'updated', delete: 'deleted' };
const CATCH_ALL_RE = /^api\.(post|put|patch|delete)\.(.+)$/;
/**
 * Last parts of a route that are a thing and not what was done: a request to
 * `/pay-link` linked nothing, and one to `/accept-invite` invited nobody. Only
 * the method of the request then says what happened.
 */
const THING_RE = /_(?:links?|polic(?:y|ies)|invites?|updates?|requests?|tokens?)$|^(?:confirm_disabled|created_contacts|purge_expired|register_grant|schedule_send)$/;

/** Where the server has another word than the language files. */
const SAME_AS: Readonly<Record<string, string>> = {
  org: 'organization', config_policy: 'configuration_policy', filter: 'saved_filter', monitor: 'monitor_definition', bmr: 'bare_metal_recovery',
};

/** Names that are the same in every language. */
const PROPER_NAMES: Readonly<Record<string, string>> = {
  gmail: 'Gmail', google: 'Google', http_sse: 'HTTP/SSE', huntress: 'Huntress', hyperv: 'Hyper-V', m365: 'Microsoft 365', mssql: 'SQL Server', oauth: 'OAuth',
  pax8: 'Pax8', s1: 'SentinelOne', scim: 'SCIM', td_synnex_sftp: 'TD SYNNEX SFTP', unifi: 'UniFi', wake_on_lan: 'Wake-on-LAN', wisp: 'Wisp',
};

const ACRONYMS: ReadonlySet<string> = new Set(['ai', 'api', 'mcp', 'sso', 'dns', 'edr', 'psa', 'pam', 'sla', 'mfa', 'ip', 'url', 'cis', 'snmp', 'sms', 'id', 'oidc', 'dr', 'pdf', 'tpm', 'vm', 'imap', 'sftp']);

function singular(word: string): string {
  if (/(?:ss|us|is|sis)$/.test(word)) return word;
  return word.replace(/ies$/, 'y').replace(/(x|ch|sh|ss)es$/, '$1').replace(/s$/, '');
}

const own = (labels: Record<string, string>, key: string) => (Object.hasOwn(labels, key) ? labels[key] : undefined);

/** The name of a resource or of another part of an action, or undefined when there is none. */
function nameOf(key: string, words: AuditActionWords): string | undefined {
  for (const form of [key, singular(key)]) {
    const known = Object.hasOwn(SAME_AS, form) ? SAME_AS[form]! : form;
    const name = own(words.parts, known) ?? own(words.resourceTypes, known) ?? own(PROPER_NAMES, known) ?? own(ENGLISH_ACTION_WORDS.parts, known);
    if (name) return name;
  }
  return undefined;
}

function inWords(part: string): string {
  const text = part.split('_').filter(Boolean).map((word) => (ACRONYMS.has(word) ? word.toUpperCase() : word)).join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What the parts are about: the longest run of them that has a name, then the next one. */
function subjectOf(tokens: readonly string[], words: AuditActionWords): { text: string; named: number } {
  const names: string[] = [];
  let named = 0;
  for (let at = 0; at < tokens.length;) {
    let end = tokens.length;
    let name: string | undefined;
    for (; end > at; end -= 1) {
      name = nameOf(tokens.slice(at, end).map((token, n) => (n === end - at - 1 ? token : singular(token))).join('_'), words);
      if (name) break;
    }
    if (name) named += 1;
    const text = name ?? inWords(tokens[at]!);
    if (names.at(-1) !== text) names.push(text);
    at = name ? end : at + 1;
  }
  return { text: names.join(' › '), named };
}

/** The last part is the end of a longer name: `link_groups` after `devices`, but not alone. */
const isNamedWithOthers = (tokens: readonly string[], words: AuditActionWords): boolean =>
  tokens.slice(0, -1).some((_, at) => nameOf(tokens.slice(at).map((token, n, run) => (n === run.length - 1 ? token : singular(token))).join('_'), words) !== undefined);

/** `a-b` and `aB` are written `a_b`, as everywhere else; that many were meant at once is no word of its own. */
const snake = (segment: string) => segment.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase().replace(/^bulk_/, '');

/** The name of the first part of some actions, for the filter: `contact`, `agent.command`. */
export function auditSubject(prefix: string, words: AuditActionWords = ENGLISH_ACTION_WORDS): string {
  return subjectOf(prefix.split('.').map(snake), words).text;
}

/** The action in words by the rule above, or null when no part of it has a name. */
export function auditActionByRule(action: string, words: AuditActionWords = ENGLISH_ACTION_WORDS): string | null {
  const catchAll = CATCH_ALL_RE.exec(action);
  const tokens = (catchAll ? catchAll[2]! : action).split('.').filter((part) => part && !part.startsWith(':')).map(snake);
  if (tokens.length === 0) return null;

  const last = tokens.at(-1)!;
  // Who did it is a column of its own ("admin_suspend", "auto_suspended").
  let did = tokens.length > 1 ? DONE_OF.get(last) : undefined;
  const isThing = catchAll !== null && !did && (THING_RE.test(last) || isNamedWithOthers(tokens, words));
  if (!isThing && tokens.length > 1) did ??= DONE_OF.get(last.replace(/^(?:admin|auto|self)_/, ''));
  const removes = catchAll?.[1] === 'delete';
  let why = '';
  if (removes && did !== 'removed' && did !== 'purged') {
    // To delete `assets/:id/link` is the opposite of to link.
    if (did === 'deleted') tokens.pop();
    did = 'deleted';
  } else if (did) {
    tokens.pop();
  } else if (last.startsWith('refused_')) {
    // The rest is the reason, and not what was refused.
    did = 'refused';
    why = ` (${subjectOf([last.slice('refused_'.length)], words).text})`;
    tokens.pop();
  } else if (!isThing && !nameOf(last, words)) {
    // The last part says it at its end (`ticket_import.run_started`) or at its
    // start (`service_principal.rotate_key`), and the rest is what it is about.
    const end = last.lastIndexOf('_');
    const start = last.indexOf('_');
    did = end > 0 ? DONE_OF.get(last.slice(end + 1)) : undefined;
    if (did) {
      tokens[tokens.length - 1] = last.slice(0, end);
    } else if (start > 0 && nameOf(last.slice(start + 1), words)) {
      did = DONE_OF.get(last.slice(0, start));
      if (did) tokens[tokens.length - 1] = last.slice(start + 1);
    }
  }
  did ??= catchAll ? METHOD_DONE[catchAll[1]!] : undefined;
  if (!did) {
    // Nothing was done by its words ("ticket.merge.source"): what it is about still has names.
    const subject = subjectOf(tokens, words);
    return subject.named > 0 && tokens.length > 1 && tokens[0] !== 'api' ? subject.text : null;
  }
  const text = own(words.done, did) ?? own(ENGLISH_ACTION_WORDS.done, did);
  return text ? words.template.replace('{subject}', subjectOf(tokens, words).text).replace('{done}', text + why) : null;
}
