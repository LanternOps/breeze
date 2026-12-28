import { SCRIPT_PARAMETER_KEY_PATTERN, scriptParameterEnvSuffix } from '@breeze/shared';

export type ParameterValues = Record<string, string | number | boolean>;
/**
 * A name as typed that the document does not hold yet. `declared`: the script's
 * own parameter that has the name. It is kept with the name, so that the
 * refusal stands while the list of scripts is read again or cannot be read.
 */
export interface TypedName { name: string; declared?: string }
/** Typed names by the name the document holds for the row. */
export type TypedNames = Readonly<Record<string, TypedName>>;
export type NameProblem = { kind: 'invalid' } | { kind: 'taken'; by: string };
/** The names of the script's own parameters; null while they are not known. */
export type Declared = readonly string[] | null;

const has = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);
/** One name on the device: the agent hands a parameter over in an environment variable, where `log-level` is `log_level`. */
const sameName = (a: string, b: string) => scriptParameterEnvSuffix(a) === scriptParameterEnvSuffix(b);

/** The name a row shows: what was typed, else the one in the document. */
export const shownName = (typed: TypedNames, stored: string): string => (has(typed, stored) ? typed[stored]!.name : stored);

/**
 * The typed names that wait. Not one whose row became a parameter of the
 * script: that has a field of its own, which shows no name to correct.
 */
export function openNames(parameters: ParameterValues, typed: TypedNames, declared: Declared): TypedNames {
  return Object.fromEntries(Object.entries(typed).filter(([stored, { name }]) => has(parameters, stored) && !declared?.includes(stored) && name !== stored));
}

/**
 * What is wrong with the names of the rows, by the stored name. A document
 * holds one value for each name, and the device takes one for each variable, so
 * a second one would drop a row. Two stored names that are one on the device are marked too.
 */
export function nameProblems(parameters: ParameterValues, all: TypedNames, declared: Declared): Map<string, NameProblem> {
  const typed = openNames(parameters, all, declared);
  const rows = Object.keys(parameters);
  const problems = new Map<string, NameProblem>();
  for (const stored of rows) {
    if (declared?.includes(stored)) continue;
    const name = shownName(typed, stored);
    const waits = has(typed, stored);
    if (waits && !SCRIPT_PARAMETER_KEY_PATTERN.test(name)) {
      problems.set(stored, { kind: 'invalid' });
      continue;
    }
    const by = (declared ? declared.find((own) => sameName(own, name)) : typed[stored]?.declared)
      // The row that was there first is not at fault for a name that is only typed in another.
      ?? rows.filter((other) => other !== stored && (waits || !has(typed, other))).map((other) => shownName(typed, other)).find((other) => sameName(other, name));
    if (by !== undefined) problems.set(stored, { kind: 'taken', by });
  }
  return problems;
}

const sameNames = (a: TypedNames, b: TypedNames) =>
  Object.keys(a).length === Object.keys(b).length
  && Object.entries(a).every(([stored, { name, declared }]) => has(b, stored) && b[stored]!.name === name && b[stored]!.declared === declared);

/**
 * Takes the typed names over once none of them is refused; until then the
 * document keeps the names it has. A name that no longer applies is forgotten.
 * What did not change is answered as the same object.
 */
export function settleNames(parameters: ParameterValues, typed: TypedNames, declared: Declared): { parameters: ParameterValues; typed: TypedNames } {
  const waiting = Object.fromEntries(Object.entries(openNames(parameters, typed, declared)).map(([stored, entry]) => {
    if (!declared) return [stored, entry];
    const own = declared.find((name) => sameName(name, entry.name));
    return [stored, own === undefined ? { name: entry.name } : { name: entry.name, declared: own }];
  }));
  const rows = Object.keys(waiting);
  const problems = nameProblems(parameters, waiting, declared);
  if (rows.length === 0 || rows.some((stored) => problems.has(stored))) return { parameters, typed: sameNames(waiting, typed) ? typed : waiting };
  return { parameters: Object.fromEntries(Object.entries(parameters).map(([stored, value]) => [shownName(waiting, stored), value])), typed: {} };
}

/** The first free PARAM1, PARAM2, … */
export function freeName(parameters: ParameterValues, typed: TypedNames, declared: Declared): string {
  const used = [...Object.keys(parameters), ...Object.values(typed).map(({ name }) => name), ...(declared ?? [])];
  let n = 1;
  while (used.some((name) => sameName(name, `PARAM${n}`))) n += 1;
  return `PARAM${n}`;
}

/** Which row is which, over a rename and over the change from an extra parameter to one of the script. */
export interface RowIds { names: readonly string[]; ids: readonly number[]; next: number }

/** The ids for the names as they are now. As many rows as before are the same rows: a rename keeps the place. */
export function trackRows(before: RowIds, names: readonly string[]): RowIds {
  if (names.length === before.names.length) return { ...before, names };
  let { next } = before;
  const ids = names.map((name) => before.ids[before.names.indexOf(name)] ?? next++);
  return { names, ids, next };
}
