/** What a field lacks: any text, a version (or "any version"), a number, or a script to run. */
export type RuleProblem = "value" | "version" | "number" | "script";
/** The rule field that shows it, by the name the form gives that field. */
export type RuleProblems = Readonly<Record<string, RuleProblem | undefined>>;

// These readers do what the evaluator does with a stored rule
// (apps/api/src/services/policyEvaluationService.ts: readString, readNumber and
// the function of each rule type). A stored rule can hold any JSON: saving a
// policy does not check the shape of its rules on the server.
const readString = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

const readNumber = (value: unknown): number | null => {
  const number = typeof value === "string" ? Number.parseFloat(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : null;
};

type StoredRule = Record<string, unknown>;

/** An entry the evaluator reads as a rule. A list can also hold `null` or text. */
export const isRuleEntry = (entry: unknown): entry is object =>
  typeof entry === "object" && entry !== null;

/** The type a rule is evaluated as: its `type`, or without one its `name`. */
export function evaluatedRuleType(rule: object): string | null {
  const { type, name } = rule as StoredRule;
  return readString(typeof type === "string" ? type : name);
}

/** The free space a disk rule asks for; null when it has none, and then it can only fail. */
export function minimumFreeGb(rule: object): number | null {
  const { minGb, diskSpaceGB } = rule as StoredRule;
  return readNumber(minGb ?? diskSpaceGB);
}

const OPERATOR_SHOWN: Record<string, string> = {
  exact: "eq",
  eq: "eq",
  minimum: "gte",
  gte: "gte",
  // The check reads "above" as "at least" (evaluateRequiredSoftwareRule in the API), so that is what is shown.
  gt: "gte",
  maximum: "lte",
  lte: "lte",
};

/** The offered operator that means what the stored one does. Any other asks for no version. */
export const shownVersionOperator = (stored: unknown): string =>
  OPERATOR_SHOWN[readString(stored)?.toLowerCase() ?? ""] ?? "any";

/**
 * The fields without which the server fails a rule on every device, whatever
 * the device reports. Each is judged by the one value the evaluator uses, so a
 * stored rule that a device can pass has no problem here, also when an unused
 * older field beside it is wrong. A type the evaluator does not know has no
 * such field to point at. A remedy that names no script can never run
 * (triggerConfigPolicyRemediation there), so that is a problem for every type.
 */
export function complianceRuleProblems(entry: object): RuleProblems {
  const rule = entry as StoredRule;
  const problems: Record<string, RuleProblem> = {};
  const needText = (field: string, value: unknown = rule[field]) => {
    if (readString(value) === null) problems[field] = "value";
  };
  switch (evaluatedRuleType(rule)) {
    case "required_software":
      needText("softwareName");
      if (shownVersionOperator(rule.versionOperator) !== "any" && readString(rule.softwareVersion) === null)
        problems.softwareVersion = "version";
      break;
    case "prohibited_software":
      needText("prohibitedName", rule.prohibitedName ?? rule.softwareName);
      break;
    case "disk_space_minimum":
      if (minimumFreeGb(rule) === null) problems.minGb = "number";
      break;
    case "registry_check":
      needText("registryPath");
      needText("registryValueName");
      break;
    case "config_check":
      needText("configFilePath");
      needText("configKey");
      break;
  }
  const remediation = rule.remediation as StoredRule | null | undefined;
  if (remediation?.type === "script" && readString(remediation.scriptId) === null)
    problems.remediation = "script";
  return problems;
}
