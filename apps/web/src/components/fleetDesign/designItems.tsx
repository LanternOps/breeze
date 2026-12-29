import { useTranslation } from "react-i18next";
import type { FleetDesignOutcome } from "@breeze/shared";
import { getDeviceFunctionLabel } from "@/lib/deviceFunctions";
import { EntityLink } from "../shared/EntityLink";

type T = (key: string, options?: Record<string, unknown>) => string;

/** What an item reference (`monitoring:file_server:rule:1`) stands for, by the names the design shows; a reference it does not hold stays as it is. */
export function designItemName(t: T, ref: string, outcome?: FleetDesignOutcome, deviceNames: Record<string, string> = {}): string {
  const [section = "", key = "", kind = "", index = ""] = splitRef(ref);
  const sections = outcome?.sections;
  switch (section) {
    case "policy":
    case "functions": {
      const entry = [...(sections?.functions ?? []), ...(sections?.unsure.lowConfidenceFunctions ?? [])].find((f) => f.functionKey === key);
      const name = getDeviceFunctionLabel(key, entry?.label);
      // One function has both: the group of its devices, and the policy with its monitoring.
      return section === "policy" ? t("items.functionPolicy", { name }) : t("items.functionGroup", { name });
    }
    case "monitoring": {
      const entry = sections?.monitoring.find((m) => m.functionKey === key);
      return (kind === "watch" ? entry?.watches : entry?.alertRules)?.[Number(index)]?.name ?? ref;
    }
    case "automation":
      return sections?.automation.find((a) => a.functionKey === key)?.scripts[Number(index)]?.name ?? ref;
    case "retired":
      return sections?.retired[Number(key)]?.itemName ?? ref;
    case "roleCorrections":
      return deviceNames[key] ?? t("items.unnamedDevice");
    default:
      return ref;
  }
}

/** `section:key:kind:index`; a custom function key (`custom:kiosk`) holds a colon of its own. */
function splitRef(ref: string): string[] {
  const at = ref.indexOf(":");
  if (at === -1) return [ref];
  const section = ref.slice(0, at);
  const rest = ref.slice(at + 1);
  const item = /^(.*):(watch|rule|script):(\d+)$/.exec(rest);
  return item ? [section, item[1]!, item[2]!, item[3]!] : [section, rest];
}

/** Why an item stands in the way of an apply or a rollback. Literal keys for the key-usage scanner; an unknown reason is shown as sent. */
function reasonText(t: T, reason: string): string {
  switch (reason) {
    case "not_in_design":
    case "malformed_ref": return t("reasons.notInDesign");
    case "legacy_monitor_proposal": return t("reasons.olderFormat");
    case "function_not_approved": return t("reasons.functionNotSelected");
    case "retired_item_not_found": return t("reasons.retiredGone");
    case "partner_wide_write_denied": return t("reasons.partnerWide");
    case "legacy_source_retired": return t("reasons.sourceRetired");
    case "script_scope_denied": return t("reasons.scriptNotAllowed");
    case "script_invalid": return t("reasons.scriptInvalid");
    case "script_secret_reference": return t("reasons.scriptSecret");
    case "device_missing": return t("reasons.deviceGone");
    case "invalid_role": return t("reasons.unknownRole");
    case "role_is_manual": return t("reasons.roleByHand");
    case "modified_since_apply": return t("reasons.changedSince");
    case "group_has_other_members": return t("reasons.groupInUse");
    case "policy_missing": return t("reasons.policyGone");
    case "scripts_write_required": return t("reasons.needsScriptsWrite");
    default: return reason;
  }
}

/** Where an apply stopped, by the number of its step; the server's own reason is technical text. */
export function applyStoppedText(t: T, step: number): string {
  switch (step) {
    case 1: return t("result.stoppedAt.groups");
    case 3: return t("result.stoppedAt.policies");
    case 4: return t("result.stoppedAt.scripts");
    case 5: return t("result.stoppedAt.roles");
    default: return t("result.stoppedAt.other");
  }
}

/** A device the viewer may see is a link to it; every other item is its name. */
function ProblemName({ itemRef, name, deviceNames }: { itemRef: string; name: string; deviceNames?: Record<string, string> }) {
  const [section, key = ""] = splitRef(itemRef);
  return section === "roleCorrections" && deviceNames?.[key] ? <EntityLink kind="device" id={key} name={name} /> : <>{name}</>;
}

/** The items that cannot be applied or rolled back, each by its name and with its reason. */
export function DesignProblemList({
  problems,
  outcome,
  deviceNames,
  className,
}: {
  problems: ReadonlyArray<{ itemRef: string; reason: string }>;
  outcome?: FleetDesignOutcome;
  deviceNames?: Record<string, string>;
  className: string;
}) {
  const { t } = useTranslation("fleetDesign");
  return (
    <ul className={className}>
      {problems.map((p, i) => (
        <li key={`${p.itemRef}-${i}`}>
          <ProblemName itemRef={p.itemRef} name={designItemName(t, p.itemRef, outcome, deviceNames)} deviceNames={deviceNames} />: {reasonText(t, p.reason)}
        </li>
      ))}
    </ul>
  );
}
