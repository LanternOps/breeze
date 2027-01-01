import { describe, expect, it } from "vitest";
import { softwarePolicyChanges, type SoftwarePolicyRules } from "./softwarePolicyChanges";

const allowlist = (
  rules: SoftwarePolicyRules["rules"],
  options: SoftwarePolicyRules["remediationOptions"] = {},
  enforceMode = true,
) => softwarePolicyChanges({ mode: "allowlist", enforceMode, rules, remediationOptions: options });
const ARMED = { name: "Torrent*", autoRemove: true };
const PLAIN = { name: "Games *" };

describe("softwarePolicyChanges: the denied titles of an allowlist", () => {
  it.each([
    ["an armed denial, unknown software allowed", { denied: [PLAIN, ARMED], allowUnknown: true }, {}, "deniedMarked"],
    ["an armed denial on a strict list", { denied: [ARMED] }, {}, "deniedMarked"],
    ["Auto-uninstall with unknown software allowed", { denied: [PLAIN], allowUnknown: true }, { autoUninstall: true }, "denied"],
    ["Auto-uninstall on a strict list", { denied: [PLAIN] }, { autoUninstall: true }, "notListedAndDenied"],
    ["Auto-uninstall on a strict list without denials", { denied: [] }, { autoUninstall: true }, "notListed"],
    ["a denial without a switch", { denied: [PLAIN], allowUnknown: true }, {}, null],
    ["Auto-uninstall, nothing denied, unknown software allowed", { denied: [], allowUnknown: true }, { autoUninstall: true }, null],
  ] as Array<[string, NonNullable<SoftwarePolicyRules["rules"]>, { autoUninstall?: boolean }, string | null]>)(
    "an armed denial on an allowlist counts as something the policy uninstalls by itself: %s",
    (_name, rules, options, uninstalls) => {
      expect(allowlist({ software: [{}], ...rules }, options).uninstalls).toBe(uninstalls);
    },
  );

  it("removes nothing without enforcement", () => {
    expect(allowlist({ denied: [ARMED] }, { autoUninstall: true }, false).uninstalls).toBeNull();
  });

  it("denied titles left in a blocklist or an audit policy, and approved ones, remove nothing", () => {
    for (const mode of ["blocklist", "audit"])
      expect(
        softwarePolicyChanges({ mode, enforceMode: true, rules: { software: [], denied: [ARMED], approved: [PLAIN] }, remediationOptions: { autoUninstall: true } }).uninstalls,
      ).toBeNull();
  });

  it("a version limit of a denied title counts only where it decides", () => {
    const limited = { ...ARMED, maxVersion: "2" };
    expect(allowlist({ software: [], denied: [limited] }).limitsVersions).toBe(true);
    expect(allowlist({ software: [{ minVersion: "1" }], denied: [ARMED] }).limitsVersions).toBe(false);
    expect(allowlist({ software: [{ minVersion: "1" }], denied: [] }, { autoUninstall: true }).limitsVersions).toBe(true);
  });
});
