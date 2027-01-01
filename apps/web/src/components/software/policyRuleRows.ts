/**
 * The rule lists of a software policy between the server and the editor's form
 * (#15430): what a row holds of a stored rule, and what a save sends.
 */
import { ERROR_CODES, MODE_ONLY_RULE_LISTS, SOFTWARE_RULE_LISTS, type SoftwarePolicyRuleMode, type SoftwareRuleList } from "@breeze/shared";

/** `approved` and `denied`: the opposite answer beside the software rules. */
export type OppositeRuleList = keyof typeof MODE_ONLY_RULE_LISTS;
export const OPPOSITE_RULE_LISTS = ["approved", "denied"] as const satisfies readonly OppositeRuleList[];

/** A row of the form. */
export type PolicyRuleValues = {
  name: string;
  vendor?: string;
  minVersion?: string;
  maxVersion?: string;
  reason?: string;
  catalogId?: string;
  autoRemove?: boolean;
  permittedOnly?: boolean;
  literalName?: boolean;
  /** The rule as it was read, for the fields that the form does not show. */
  stored?: Record<string, unknown>;
};

const text = (value: unknown) => (typeof value === "string" ? value : "");
const folded = (value: unknown) => text(value).trim().toLowerCase();

/** The list beside the software rules that a policy of this mode may hold; null under audit. */
export const oppositeListOf = (mode: SoftwarePolicyRuleMode): OppositeRuleList | null =>
  OPPOSITE_RULE_LISTS.find((list) => MODE_ONLY_RULE_LISTS[list] === mode) ?? null;

/** Whether a rule of the list denies what it names. An audit policy denies nothing. */
export const listDenies = (list: SoftwareRuleList, mode: SoftwarePolicyRuleMode) =>
  list === "denied" || (list === "software" && mode === "blocklist");

/** A stored list as rows of the form. */
export function rulesToRows(rules: unknown): PolicyRuleValues[] {
  if (!Array.isArray(rules)) return [];
  return rules
    .filter((rule): rule is Record<string, unknown> => !!rule && typeof rule === "object")
    .map((rule) => ({
      name: text(rule.name),
      vendor: text(rule.vendor),
      minVersion: text(rule.minVersion),
      maxVersion: text(rule.maxVersion),
      reason: text(rule.reason),
      catalogId: text(rule.catalogId),
      ...(rule.permittedOnly ? { permittedOnly: true } : {}),
      ...(rule.literalName ? { literalName: true } : {}),
      ...(rule.autoRemove ? { autoRemove: true } : {}),
      stored: rule,
    }));
}

/**
 * The rows of a list as a request holds them under a mode. A field that the
 * form does not show goes back as it was read. `since` never does: only the
 * server sets it.
 */
export function rowsToSend(rows: readonly PolicyRuleValues[], list: SoftwareRuleList, mode: SoftwarePolicyRuleMode) {
  return rows.map((row) => {
    const { since: _since, ...kept } = row.stored ?? {};
    return {
      ...kept,
      name: row.name,
      vendor: row.vendor || undefined,
      minVersion: row.minVersion || undefined,
      maxVersion: row.maxVersion || undefined,
      reason: row.reason || undefined,
      catalogId: row.catalogId || undefined,
      // Each only where the server takes it: an allow rule, a denial.
      permittedOnly: list === "software" && mode === "allowlist" && row.permittedOnly ? true : undefined,
      literalName: row.literalName ? true : undefined,
      autoRemove: listDenies(list, mode) && row.autoRemove ? true : undefined,
    };
  });
}

/**
 * What a rule matches. The server takes two rules with the same one as the same
 * entry, and keeps its `since`; a reason or a switch does not count. Belongs
 * together with `softwareRuleIdentity` in
 * apps/api/src/services/softwarePolicyRuleLists.ts, which the web cannot
 * import: change both. The server folds a few special letters differently.
 */
export const ruleIdentity = (rule: Partial<Record<keyof PolicyRuleValues, unknown>>) =>
  JSON.stringify([
    folded(rule.name),
    folded(rule.vendor),
    text(rule.minVersion).trim(),
    text(rule.maxVersion).trim(),
    text(rule.catalogId).trim(),
    rule.literalName === true,
  ]);

/** The named rows of a list that are not in `stored` as they are: a save that leaves the list alone loses them. */
export function rowsNotStored(
  rows: readonly PolicyRuleValues[],
  stored: readonly PolicyRuleValues[],
  list: OppositeRuleList,
  mode: SoftwarePolicyRuleMode,
): PolicyRuleValues[] {
  const known = new Set(rowsToSend(stored, list, mode).map((rule) => JSON.stringify(rule)));
  return rows.filter((row) => row?.name?.trim() && !known.has(JSON.stringify(rowsToSend([row], list, mode)[0])));
}

type RuleLists = {
  mode: SoftwarePolicyRuleMode;
  software?: PolicyRuleValues[];
  approved?: PolicyRuleValues[];
  denied?: PolicyRuleValues[];
  allowUnknown?: boolean;
};
export type SentRules = Partial<Record<SoftwareRuleList, ReturnType<typeof rowsToSend>>> & { allowUnknown?: boolean };

/**
 * What a save sends about the rules; `before` is the policy as the form opened
 * with it, null for a new one. The server keeps a list that a request leaves
 * out, so only an edited one is sent (#15440). Another mode gives every list
 * another meaning: then each one that the policy has goes, and an empty one
 * clears what the new mode cannot hold. `replaced` is the version that the save
 * overwrites: when somebody else gave it another mode, its lists mean something
 * else too, so none of them may stay beside an edited one.
 */
export function rulesToSave(
  before: RuleLists | null,
  values: RuleLists,
  replaced: RuleLists | null = before,
): { mode?: SoftwarePolicyRuleMode; rules?: SentRules } {
  const { mode } = values;
  const held = (list: SoftwareRuleList) => list === "software" || oppositeListOf(mode) === list;
  const editedList = (list: SoftwareRuleList) =>
    held(list) &&
    JSON.stringify(rowsToSend(values[list] ?? [], list, mode)) !== JSON.stringify(rowsToSend(before?.[list] ?? [], list, mode));
  const allowUnknownEdited = mode === "allowlist" && values.allowUnknown !== before?.allowUnknown;
  const replacesOtherMode = replaced?.mode !== mode;
  const everyList =
    before?.mode !== mode || (replacesOtherMode && (allowUnknownEdited || SOFTWARE_RULE_LISTS.some(editedList)));
  const rules: SentRules = {};
  for (const list of SOFTWARE_RULE_LISTS) {
    const rows = held(list) ? rowsToSend(values[list] ?? [], list, mode) : [];
    const had = (before?.[list]?.length ?? 0) > 0 || (replacesOtherMode && (replaced?.[list]?.length ?? 0) > 0);
    if (everyList ? list === "software" || rows.length > 0 || had : editedList(list)) rules[list] = rows;
  }
  // The mode goes with the lists, because it says what they mean.
  const listsEdited = Object.keys(rules).length > 0;
  // The server reads `allowUnknown` as off when it is missing beside new software rules.
  if (mode === "allowlist" && (rules.software || allowUnknownEdited)) {
    rules.allowUnknown = values.allowUnknown;
  }
  return {
    ...(listsEdited ? { mode } : {}),
    ...(Object.keys(rules).length > 0 ? { rules } : {}),
  };
}

/**
 * True when the answer shows fewer titles than were sent, or than were stored
 * when the list was not sent: an older server drops all or some of them unsaid.
 */
export function answerLacksTitles(
  sent: SentRules | undefined,
  replaced: RuleLists | null,
  mode: SoftwarePolicyRuleMode,
  answered: unknown,
): boolean {
  const list = oppositeListOf(mode);
  if (!list || !answered || typeof answered !== "object") return false;
  const expected = sent?.[list] ?? (replaced?.mode === mode ? replaced[list] : undefined);
  const stored = (answered as Record<string, unknown>)[list];
  return (expected?.length ?? 0) > (Array.isArray(stored) ? stored.length : 0);
}

/** A refusal that belongs to one row of a list. */
export type RuleRefusal = { list: OppositeRuleList; index: number; message: string };

/** The server cannot take a new entry of the list: it is too old, or another one still is. */
const NEW_ENTRY_REFUSED: readonly string[] = [ERROR_CODES.SOFTWARE_ANSWER_NOT_STORABLE, "SOFTWARE_LIST_ANSWERS_NOT_READY"];

/**
 * The row that a refused save is about. The answer carries no position: a title
 * that is required and denied at once is named in `titles`, by an older server
 * only at the start of its text, and the others are about what is new. Null when
 * no row can be told.
 */
export function refusedRow(
  code: string | undefined,
  body: unknown,
  before: RuleLists | null,
  values: RuleLists,
): Pick<RuleRefusal, "list" | "index"> | null {
  const list = oppositeListOf(values.mode);
  if (!list || !code) return null;
  const sent = rowsToSend(values[list] ?? [], list, values.mode);
  const known = new Set(rowsToSend(before?.[list] ?? [], list, values.mode).map(ruleIdentity));
  const fresh = sent.map((rule) => !known.has(ruleIdentity(rule)));
  let index = -1;
  if (code === ERROR_CODES.SOFTWARE_TITLE_REQUIRED) {
    const { error, titles } = (body ?? {}) as { error?: unknown; titles?: unknown };
    const title = Array.isArray(titles) ? (titles[0] as { name?: unknown; vendor?: unknown } | undefined) : undefined;
    const named = sent.map((rule) =>
      title
        ? folded(rule.name) === folded(title.name) && folded(rule.vendor) === folded(title.vendor)
        : text(error).startsWith(`The rule "${rule.name.trim()}" denies `),
    );
    index = named.findIndex((hit, i) => hit && fresh[i]);
    if (index < 0) index = named.indexOf(true);
  } else if (NEW_ENTRY_REFUSED.includes(code)) {
    index = fresh.indexOf(true);
  }
  return index < 0 ? null : { list, index };
}
