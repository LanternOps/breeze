import { complianceRuleSchema } from "@breeze/shared/validators/complianceInlineSettings";

/** What a field lacks: any text, a version (or "any version"), or a number above 0. */
export type RuleProblem = "value" | "version" | "number";
/** The rule field that shows it, by the name the form gives that field. */
export type RuleProblems = Readonly<Record<string, RuleProblem | undefined>>;

const REQUIRED_TEXT = new Set([
  "softwareName",
  "prohibitedName",
  "registryPath",
  "registryValueName",
  "configFilePath",
  "configKey",
]);

/**
 * The fields without which the server fails a rule on every device, read from
 * the schema that mirrors its evaluator. Anything else the schema refuses has
 * no field here to point at: the server's own answer names it.
 */
export function complianceRuleProblems(rule: object): RuleProblems {
  const parsed = complianceRuleSchema.safeParse(rule);
  if (parsed.success) return {};
  const problems: Record<string, RuleProblem> = {};
  for (const issue of parsed.error.issues) {
    const field = String(issue.path[0] ?? "");
    const value = (rule as Record<string, unknown>)[field];
    const blank = value == null || String(value).trim() === "";
    if (field === "softwareVersion" && blank) problems.softwareVersion = "version";
    // The evaluator reads a number stored as text; its form is the server's to refuse.
    else if (field === "minGb" || field === "diskSpaceGB") {
      if (!(Number(value) > 0)) problems.minGb = "number";
    }
    else if (REQUIRED_TEXT.has(field) && blank) problems[field] = "value";
  }
  return problems;
}

const OPERATOR_SHOWN: Record<string, string> = { exact: "eq", minimum: "gte", maximum: "lte" };

/** The offered operator that means what the stored one does; without one the server asks for no version. */
export function shownVersionOperator(stored: string | undefined): string {
  // The evaluator reads it in any case.
  const operator = stored?.trim().toLowerCase();
  return operator ? (OPERATOR_SHOWN[operator] ?? operator) : "any";
}
