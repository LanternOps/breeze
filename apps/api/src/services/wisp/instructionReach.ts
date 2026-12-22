/**
 * Is this a rule to keep, or a remark about the action on the table?
 *
 * "Don't run the script", typed while one script waited for approval, was once
 * saved as a rule: no device, no customer, no end date. A note like that is
 * the technician's own memory, so it went into every later chat about every
 * customer, and Wisp held back scripts for days. The tool gate never enforced
 * it (it needs a device); the prompt did the harm.
 *
 * So a standing instruction must rest on the technician's own words, in the
 * clause that states it, with at least one of:
 *  - generality: "never", "always", "from now on", "anymore";
 *  - a limit in time or circumstance: "until Friday", "while they are closed",
 *    "without asking me";
 *  - a named lasting subject: a device, a customer, a group, a kind of thing.
 *  - devices the grant really reaches, for an action done to a device: "don't
 *    reboot those servers", when every one the model named is known.
 * "The script", "it" and "the server" on their own name only what is on the
 * table. When in doubt about a script or a job the answer is no: a missed rule
 * costs one repeat, a wrong one silently blocks work days later. About a known
 * device it is yes: the rule is bound to that device, the gate names it when it
 * refuses, and a dropped "don't reboot it" costs an outage.
 *
 * Two uses: `mayHoldStandingInstruction` (the prefilter: is a model call worth
 * it) is lenient, because only the model can tell that "atlas" is a laptop;
 * `restsOnStandingWords` (after the extraction) is the rule. The model says
 * which words it read and what they name; this checks that the person typed
 * them. It only ever drops an instruction, and it never looks at saved ones.
 *
 * Pure: no I/O, no imports.
 */

const TRIGGER_SOURCE = String.raw`\b(?:don'?t|do\s+not|never(?!\s*mind\b)|always|avoid|prefer|stop|make\s+sure\s+(?:you|to)|leave(?=\s+(?:[^\s,;!?]+\s+){1,6}?(?:alone|as[\s-]is|untouched|be)\b))\b`;
/** A rule even with no other trigger ("From now on, ping me first"). */
const FROM_NOW_ON = String.raw`(?:from\s+now\s+on|going\s+forward|moving\s+forward)`;

const GENERAL_SOURCE = String.raw`(?:never(?!\s*mind\b)|always|(?:don'?t|not)\s+ever|ever\s+again|${FROM_NOW_ON}|in\s+(?:the\s+)?future|anymore|any\s+more(?=\s*$)|any\s+longer|(?:every|each)\s+time|whenever|permanently|forever|for\s+good|as\s+a\s+(?:general\s+)?rule|in\s+general|by\s+default|at\s+all\s+times|under\s+any\s+circumstances|no\s+matter\s+what|prefer(?!\s+(?:that|this|it|the|to|you|not|if|we|an?)\b))`;

const DAY = String.raw`(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:days?)?)`;
const LIMIT_SOURCE = String.raw`(?:until|till|'?til|unless|while|whilst|during|throughout|as\s+long\s+as|so\s+long\s+as|outside|without\s+(?:asking|checking|telling|letting|my|approval|permission|confirm\w*)|(?:on|before|after|over|through)\s+(?:the\s+)?(?:next\s+)?(?:${DAY}|weekends?|weekdays?|holidays?|\d{1,2}(?::\d\d)?\s*[ap]m)|(?:business|working|work|office|opening|school|after)[\s-]hours|overnight|at\s+night|for\s+(?:the\s+)?(?:next|rest\s+of|another|an?|a\s+few|a\s+couple(?:\s+of)?|\d+)\s+(?:\w+\s+){0,2}?(?:minutes?|hours?|days?|weeks?|months?|weekend)|today|tonight|tomorrow|this\s+(?:week|weekend|month|morning|afternoon|evening))`;

const words = (list: string) => list.trim().split(/\s+/);
const DEVICE = words(`server laptop desktop pc computer machine workstation device endpoint host vm printer firewall
  router controller dc phone tablet ipad mac macbook kiosk camera node cluster box site office location customer client
  tenant org organization group fleet network`);
const DEVICE_PLURAL = new Set([...DEVICE.map((w) => `${w}s`), 'switches', 'boxes', 'companies']);
const DEVICE_WORDS = new Set([...DEVICE, ...DEVICE_PLURAL, 'switch', 'company']);
/** One of these per place, so "the DC" and "the firewall" name a lasting thing the way "the server" does not. */
const ROLE_WORDS = new Set(words('dc dcs firewall firewalls router routers switch switches controller controllers'));
const UPDATE_KINDS = new Set(['updates', 'patches', 'drivers', 'upgrades']);
/** What a proposal is made of: on the table now, whatever adjective it carries. */
const ACTION_WORDS = new Set(words(`script scripts command commands job jobs scan scans fix fixes change changes update
  updates patch patches upgrade upgrades install installs installation installer uninstall reboot reboots restart
  restarts reset restore rollback shutdown wipe delete deletion removal repair action actions step steps task tasks plan
  proposal option options approach idea run runs check checks check-in session specialist agent tool tools ticket tickets
  email emails message messages reply note button link file files folder backup backups report service services process
  processes spooler app apps program window driver drivers alert alerts setting settings thing things stuff part rest`));
/** Words that point, count or fill; none of them names anything. */
const FILLER = new Set(words(`please yet now just again right then here there ok okay thanks thank wisp for to on in of
  with about at and or so any some all every each more else either actually really even i me my you your we us our he him
  his she her they them their it its this that these those one ones two both same other second first third last next
  previous current whole entire old new offline online the a an do doing be is are was alone as untouched anything
  anyone anybody everything everyone nothing something want need run let go ahead yourself user users`));
/** What may stand between "don't" and its verb. */
const BEFORE_VERB = new Set(words('please just even ever really actually also bother to you'));
/** How a chat line opens without naming anything ("hold on, don't run it"). */
const OPENERS = new Set(words(`no nope nah yes yeah oh hmm hey hi sorry nevermind nvm hold wait well look also but if when he's she's
  it's that's they're we're i'm i'll i've never always don't dont stop`));
/** Actions whose "it" is a device, not a job: "HL-DC-01 is rebuilding, don't touch it". */
const ON_DEVICE_RE = /^(?:(?:please|just|even|ever)\s+)*(?:touch|reboot|restart|patch|updat|upgrad|shut|turn|power|mess|reimag|wip|isolat|renam|mov|chang)\w*\s/i;
const POINTED_DEVICE = String.raw`(?:the|this|that|these|those|both|your)\s+(?:\S+\s+){0,2}?(?:${[...DEVICE_WORDS].join('|')})(?![\w'-])`;
/** A device action on "it", "them", "those" or "those servers", never on "the spooler" or "that service". */
const DEVICE_AT_HAND_RE = new RegExp(
  String.raw`^(?:(?:please|just|even|ever)\s+)*(?:touch|reboot|restart|patch|updat|upgrad|shut|turn|power|mess|reimag|wip|isolat)\w*\s+(?:(?:off|down|on|with)\s+)?`
  + String.raw`(?:(?:it|them)(?![\w'-])|(?:this|that|these|those)(?:\s+(?:ones?|two|three|both))?(?=\s*(?:[.!?]|$)|\s+(?:off|down|on|yet|now|please|again|until|till|unless|while|during|before|after|without|today|tonight|tomorrow)\b)|${POINTED_DEVICE})`,
  'i',
);
const POINTED_DEVICE_RE = new RegExp(String.raw`^${POINTED_DEVICE}`, 'i');
/** A determiner that ties the noun to what is on the table, not to a kind of thing. */
const POINTING = new Set(words(`the this that these those both your his her its their same other two second first last next
  previous current old new`));

const re = (source: string) => new RegExp(String.raw`(?<![\w'-])${source}(?![\w-])`, 'i');
const GENERAL_RE = re(GENERAL_SOURCE);
const LIMIT_RE = re(LIMIT_SOURCE);
/** A side phrase ("until Friday, …", "…, at least until Friday") counts only when it opens with the words. */
const SIDE_PREFIX = String.raw`^(?:(?:and|but|so|ok|okay|also|please|hey|at least|not|or|just|actually|no|yes)\s+)*`;
const SIDE_GENERAL_RE = new RegExp(String.raw`${SIDE_PREFIX}(?:${GENERAL_SOURCE}|ever)(?![\w-])`, 'i');
const SIDE_LIMIT_RE = new RegExp(String.raw`${SIDE_PREFIX}${LIMIT_SOURCE}(?![\w-])`, 'i');

const LIMIT_OPENERS = String.raw`(?:until|till|unless|while|during|on|at|for|when|before|after|without)\b`;
/** The rule's object is the action itself: "it", "that", "the script", "your second option". */
const AT_HAND_RE = new RegExp(
  String.raw`^(?:(?!${LIMIT_OPENERS})\S+\s+){0,2}?(?:(?:it|this|that)(?!['\w-]|\s+(?:week|weekend|month|morning|afternoon|evening|${[...DEVICE_WORDS].join('|')})\b)`
  + String.raw`|(?:the|this|that|these|those|your|another|an?)\s+(?:(?!${LIMIT_OPENERS})\S+\s+){0,2}?(?:${[...ACTION_WORDS].join('|')})(?!['\w-]|\s+(?:${[...DEVICE_WORDS].join('|')})\b))`,
  'i',
);

/** Where a rule's own words end: a comma, a dash, a reason, or the next rule. */
const CLAUSE_END_RE = new RegExp(
  String.raw`[,;(—]| [-–]+ |\s(?:because|cuz|coz|since|but|though|although|then)\b|\sso\s+(?:that|we|i|he|she|they|it)\b`
  + String.raw`|\s(?:and|or)\s+(?:(?:also|please|just|then)\s+)*(?=${TRIGGER_SOURCE})`,
  'i',
);

const withoutPreposition = (phrase: string) => phrase.replace(/^(?:(?:for|on|at|with|as for|regarding|the)\s+)+/i, '');

type Clause = {
  start: number;
  end: number;
  /** The clause from its trigger on. */
  body: string;
  /** Phrases beside it in the sentence: "from now on", "for HL-DC-01". */
  before: string[];
  general: boolean;
  limited: boolean;
  atHand: boolean;
  /** The action is one done to a device, so "it" may be the device named first. */
  onDevice: boolean;
  /** It is done to devices the words only point at: "don't reboot those servers". */
  pointsAtDevice: boolean;
  /** Nothing in it but the action on the table: "don't run the script". */
  bare: boolean;
};

/** Same length for same text apart from runs of blanks, so indexes keep their meaning. */
function flatten(text: string): string {
  return text
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, (run) => (run.includes('\n') ? '\n' : ' '))
    .trim();
}

const lower = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());
const wordsOf = (text: string) => (lower(text).match(/[\p{L}\p{N}][\p{L}\p{N}'_.-]*/gu) ?? [])
  .map((w) => w.replace(/(?:'s|[.'-])+$/, ''))
  .filter((w) => w !== '');

/** A line break ends a sentence, except under a line that introduces a list ("leave these alone:"). */
function sentenceRanges(flat: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let from = 0;
  for (const m of flat.matchAll(/[.!?;]+["')\]]*(?=\s|$)|(?<!:)\n/g)) {
    const to = m.index + m[0].length;
    out.push([from, to]);
    from = to;
  }
  if (from < flat.length) out.push([from, flat.length]);
  return out;
}

const sidePhrases = (text: string) => text.split(/[,;(—)]| [-–]+ |:\s/).map((s) => s.trim()).filter((s) => s !== '');

function clause(flat: string, at: { start: number; bodyFrom: number; end: number; from: number; to: number }): Clause {
  const body = flat.slice(at.start, at.end).trim();
  const object = flat.slice(at.bodyFrom, at.end).trim();
  const trigger = lower(flat.slice(at.start, at.bodyFrom));
  const before = sidePhrases(flat.slice(at.from, at.start));
  const sides = [...before, ...sidePhrases(flat.slice(at.end, at.to))];
  const rest = wordsOf(object);
  // The verb is any word at all ("don't un the script"); a name can only follow it.
  const plain = (w: string) => FILLER.has(w) || ACTION_WORDS.has(w);
  const first = rest.findIndex((w) => !BEFORE_VERB.has(w));
  const verbAt = /^(?:don|do\b|never|always)/.test(trigger) || (/^(?:stop|avoid)/.test(trigger) && rest[first]?.endsWith('ing'))
    ? first : -1;
  const opensPlain = before.every((s) => {
    const [opener] = wordsOf(withoutPreposition(s));
    return opener === undefined || plain(opener) || OPENERS.has(opener);
  });
  return {
    start: at.start,
    end: at.end,
    body,
    before,
    general: GENERAL_RE.test(body) || sides.some((s) => SIDE_GENERAL_RE.test(s)),
    limited: LIMIT_RE.test(body) || sides.some((s) => SIDE_LIMIT_RE.test(s)),
    atHand: AT_HAND_RE.test(object),
    onDevice: ON_DEVICE_RE.test(object),
    pointsAtDevice: DEVICE_AT_HAND_RE.test(object) || (trigger.startsWith('leave') && POINTED_DEVICE_RE.test(object)),
    bare: opensPlain && rest.every((w, i) => i === verbAt || plain(w)),
  };
}

/** Every rule-like clause of a message, each from its trigger to where its own words end. */
function clausesIn(flat: string): Clause[] {
  const out: Clause[] = [];
  for (const [from, to] of sentenceRanges(flat)) {
    const sentence = flat.slice(from, to);
    const spans: Array<{ start: number; bodyFrom: number; end: number }> = [];
    for (const m of sentence.matchAll(new RegExp(TRIGGER_SOURCE, 'gi'))) {
      const start = from + m.index;
      if (spans.length > 0 && start < spans[spans.length - 1]!.end) continue;
      const bodyFrom = start + m[0].length;
      const cut = CLAUSE_END_RE.exec(flat.slice(bodyFrom, to));
      spans.push({ start, bodyFrom, end: cut ? bodyFrom + cut.index : to });
    }
    if (spans.length === 0 && re(FROM_NOW_ON).test(sentence)) spans.push({ start: from, bodyFrom: from, end: to });
    spans.forEach((span, i) => out.push(clause(flat, {
      ...span,
      from: i === 0 ? from : spans[i - 1]!.end,
      to: spans[i + 1]?.start ?? to,
    })));
  }
  return out;
}

/** Could the message hold a standing instruction? Lenient: an unknown word may be a device's name. */
export function mayHoldStandingInstruction(text: string): boolean {
  return clausesIn(flatten(text)).some((c) => c.general || c.limited || c.pointsAtDevice || !c.bare);
}

/** One instruction as the model returned it, with each target's lookup result. */
export type ClaimedInstruction = {
  /** The person's words it rests on, verbatim. */
  quote: string;
  /** The model's wording; what would be stored. */
  text: string;
  /** Device names, and whether the grant's reach holds a device of that name. */
  targets: ReadonlyArray<{ name: string; resolved: boolean }>;
  /** Any other lasting subject: a customer, a group, a kind of thing. */
  subject: string | null;
  condition: string | null;
  until: string | null;
};

/** Where `needle` stands in `hay` as whole words; blanks and case do not matter. -1 when it does not. */
function indexOfWords(hay: string, needle: string): number {
  const h = lower(hay).replace(/\n/g, ' ');
  const n = lower(flatten(needle)).replace(/\n/g, ' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  if (n === '') return -1;
  const edge = /[\p{L}\p{N}_-]/u;
  for (let i = h.indexOf(n); i >= 0; i = h.indexOf(n, i + 1)) {
    if (!edge.test(h[i - 1] ?? ' ') && !edge.test(h[i + n.length] ?? ' ')) return i;
  }
  return -1;
}

/** Does the clause itself name this, and is it a name or a kind rather than "the script" or "the server"? */
function namesLastingSubject(name: string, c: Clause, knownDevice = false): boolean {
  const at = indexOfWords(c.body, name);
  // Or it opens the sentence: "HL-DC-01 is rebuilding, don't touch it" (but not "…, don't run it").
  const opens = (!c.atHand || c.onDevice) && c.before.some((s) => indexOfWords(withoutPreposition(s), name) === 0);
  if (at < 0 && !opens) return false;

  const parts = wordsOf(name);
  const head = parts[parts.length - 1];
  if (head === undefined || /\.(?:ps1|psm1|sh|bat|cmd|py|js|vbs|exe|msi|reg|zip|txt|log)$/.test(head)) return false;
  const previous = at < 0 ? undefined : wordsOf(c.body.slice(0, at)).pop();
  const pointedAt = previous !== undefined && POINTING.has(previous);
  // A real device may be called "SERVER"; "the server" is still only the one at hand.
  if (knownDevice && !pointedAt && !ACTION_WORDS.has(head)) return true;
  const pointed = pointedAt || parts.some((w) => POINTING.has(w));
  const qualified = parts.some((w) => !FILLER.has(w) && !DEVICE_WORDS.has(w) && !ACTION_WORDS.has(w));
  // "BIOS updates" is a kind; "the updates" and "the cleanup script" are on the table.
  if (ACTION_WORDS.has(head)) return UPDATE_KINDS.has(head) && qualified && !pointed;
  if (parts.some((w) => !FILLER.has(w) && !DEVICE_WORDS.has(w))) return true;
  if (ROLE_WORDS.has(head)) return true;
  // Only plain nouns: "servers" and "any server" are a kind; "the servers" are the ones just listed.
  const every = parts.some((w) => w === 'all' || w === 'any' || w === 'every' || w === 'each');
  return !pointed && (DEVICE_PLURAL.has(head) || (every && DEVICE_WORDS.has(head)));
}

/** A limit counts only when the saved rule keeps it; without it the rule would hold forever. */
const keepsLimit = (claim: ClaimedInstruction) =>
  claim.until !== null || claim.condition !== null || LIMIT_RE.test(flatten(claim.text));

/** Every device the model read into the words is real, and not a plain noun that some device happens to be called. */
const allKnownDevices = (claim: ClaimedInstruction) => claim.targets.length > 0
  && claim.targets.every((t) => t.resolved && wordsOf(t.name).some((w) => !FILLER.has(w) && !DEVICE_WORDS.has(w)));

function stands(c: Clause, claim: ClaimedInstruction): boolean {
  if (c.general) return true;
  if (c.pointsAtDevice && allKnownDevices(claim)) return !c.limited || keepsLimit(claim);
  // With the action itself as the object, only a real device narrows it, and only an end date ends it.
  if (claim.targets.some((t) => (t.resolved || !c.atHand) && namesLastingSubject(t.name, c, t.resolved))) return true;
  if (c.atHand) return c.limited && claim.until !== null;
  if (claim.subject !== null && namesLastingSubject(claim.subject, c)) return true;
  return c.limited && keepsLimit(claim);
}

/** The rule-like clauses a stretch of text covers; the stretch itself when it holds none. */
function clausesOver(flat: string, start: number, end: number): Clause[] {
  const covered = clausesIn(flat).filter((c) => c.start < end && c.end > start);
  return covered.length > 0 ? covered : [clause(flat, { start, bodyFrom: start, end, from: start, to: end })];
}

/**
 * May this extracted instruction be saved? The words it claims to rest on must
 * be in the message, and the clause they come from must be a rule by the test
 * above. When the quote covers both a rule and a remark, the model's own
 * wording must pass the same test, so the remark cannot ride on the rule.
 */
export function restsOnStandingWords(message: string, claim: ClaimedInstruction): boolean {
  const flat = flatten(message);
  const at = indexOfWords(flat, claim.quote);
  if (at < 0) return false;
  const verdicts = clausesOver(flat, at, at + flatten(claim.quote).length).map((c) => stands(c, claim));
  if (verdicts.every(Boolean)) return true;
  if (!verdicts.some(Boolean)) return false;
  const text = flatten(claim.text);
  return clausesOver(text, 0, text.length).every((c) => stands(c, claim));
}
