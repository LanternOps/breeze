import { SCRIPT_PARAMETER_KEY_PATTERN } from '@breeze/shared';

export type ParameterValues = Record<string, string | number | boolean>;
/** Names as typed that the document has not taken over yet, by the name it holds. */
export type TypedNames = Readonly<Record<string, string>>;
export type NameProblem = 'taken' | 'invalid';

const has = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);

/** The name a row shows: what was typed, else the one in the document. */
export const shownName = (typed: TypedNames, stored: string): string => (has(typed, stored) ? typed[stored]! : stored);

/**
 * Why a typed name is not taken over, by the stored name of its row. A document
 * holds one value for each name, so taking over a second one would drop a row.
 * `reserved`: the names of the script's own parameters.
 */
export function nameProblems(parameters: ParameterValues, typed: TypedNames, reserved: readonly string[] = []): Map<string, NameProblem> {
  const rows = Object.keys(parameters);
  const problems = new Map<string, NameProblem>();
  for (const stored of rows) {
    if (!has(typed, stored)) continue;
    const name = typed[stored]!;
    if (!SCRIPT_PARAMETER_KEY_PATTERN.test(name)) problems.set(stored, 'invalid');
    else if (reserved.includes(name) || rows.some((other) => other !== stored && shownName(typed, other) === name)) problems.set(stored, 'taken');
  }
  return problems;
}

/** Takes the typed names over once none of them is refused; until then the document keeps the names it has. */
export function takeOver(parameters: ParameterValues, typed: TypedNames, reserved: readonly string[] = []): { parameters: ParameterValues; typed: TypedNames } {
  const open = Object.fromEntries(Object.entries(typed).filter(([stored, name]) => has(parameters, stored) && name !== stored));
  if (Object.keys(open).length === 0 || nameProblems(parameters, open, reserved).size > 0) return { parameters, typed: open };
  return { parameters: Object.fromEntries(Object.entries(parameters).map(([stored, value]) => [shownName(open, stored), value])), typed: {} };
}

/** The first free PARAM1, PARAM2, … */
export function freeName(parameters: ParameterValues, typed: TypedNames, reserved: readonly string[] = []): string {
  const used = new Set([...Object.keys(parameters), ...Object.values(typed), ...reserved]);
  let n = 1;
  while (used.has(`PARAM${n}`)) n += 1;
  return `PARAM${n}`;
}
