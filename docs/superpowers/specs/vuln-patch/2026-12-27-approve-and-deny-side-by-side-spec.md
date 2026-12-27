---
title: Approved and denied software titles side by side
status: Draft
date: 2026-12-27
issues: "Refs #14905"
related: "#7947, #9635, #14797"
---

# Approved and denied software titles side by side

API paths are relative to `apps/api/src/`. Everything about today's behaviour was read in the code at `74630a288`.

**The ruling (2026-12-26).** In one organization a person can approve some titles and deny others from the software inventory at the same time. Where both match, Deny wins.

**The proposal in short.** A device keeps following one software policy. Each default list also stores the opposite answer, in an array of its own: a blocklist can hold `approved`, an allowlist can hold `denied`. Deny is written to whichever default list decides devices. Approve only ever records an answer: it never creates an allowlist and never puts a list into force. Section 6 has three decisions for the owner.

## 1. How it works today

### 1.1 What the three actions write

`POST /software-inventory/approve`, `/deny` and `/clear` (`routes/softwareInventory.ts`) and the bulk route `/software-inventory/bulk` (`routes/softwareInventoryBulk.ts`, at most 1,000 titles) share one write path: `writeInventoryDefaultLists` (`services/softwareInventoryPolicy.ts`), then `applyDefaultListChange` (`services/softwareInventoryDefaultLists.ts`). The assistant's `manage_software_inventory` tool uses the same services. One write per organization runs at a time (`takeDefaultListsLock`).

| Action | "Default Allowlist" | "Default Blocklist" |
|---|---|---|
| Approve | adds `{name, vendor, permittedOnly: true}`; created when missing, with `allowUnknown: false` | the title's own rule comes off; its automatic uninstalls not yet sent are cancelled |
| Deny | the title's own rule comes off | adds `{name, vendor}`; created when missing |
| Clear | the title's own rule comes off | the title's own rule comes off |

- A new default list is active, with enforcement off.
- A title is a name and a vendor, compared without case (`ruleMatchesTitle`). A wildcard rule is nobody's own rule: Approve leaves it, and the answer names it in `stillCoveredBy`.
- `permittedOnly` means "allowed where installed, asked for nowhere", so an approved title never counts as missing.
- After Approve and Deny, `ensureDefaultConfigPolicyLink` gives the list its own configuration policy ("Default Allowlist Config" or "Default Blocklist Config"), assigned to the organization at priority 0. This happens on every Approve and Deny that writes to its own list, not only the first, so it can put a list back into force. An assignment that already exists keeps its priority.
- The bulk route does the same in one write. It first checks each title against the organization's inventory (`findInventoryTitlesInOrg`) and reports a result per title.

### 1.2 Which policy decides a device

A device follows **one** software policy. `resolveSoftwarePolicyWinnerForDevice` (`services/featureConfigResolver.ts`) picks it with `compareByHierarchy`: closest level first, then lowest priority number, then the oldest assignment. The other policies are ignored whole, not merged. **An allowlist and a blocklist therefore never both apply to one device.** One configuration policy holds at most one software policy link, so one configuration policy cannot carry both.

Policies generated from the security agents setting (`managedByLinkId` set) are resolved separately and sit beside the winner. They are not part of this change.

### 1.3 Why one blocks the other

1. The first Approve creates the Default Allowlist and assigns it at organization level, priority 0.
2. A later Deny needs the Default Blocklist at the same level and the same priority, with a newer assignment. It would lose the tie on every device.
3. `checkDefaultListPlacement` (`services/softwarePolicyCoverage.ts`) asks the real resolver before the write. A list that would decide no device is refused with 409 `SOFTWARE_POLICY_WOULD_NOT_APPLY`, and nothing is written. The reverse order fails the same way.

`__tests__/integration/softwarePolicyTie.integration.test.ts` holds this behaviour. The refusal is honest: without it the second list would be stored and do nothing.

Three edges:

- Approve of a title on the Default Blocklist succeeds, but only takes it off that list (`planBlocklistTakeOff`, #14797). No approval is stored. In bulk, such titles report `TAKEN_OFF_BLOCKLIST` and the others are skipped with `ALLOWLIST_WOULD_NOT_APPLY`.
- If the second list would decide at least one device (the first reaches only some sites or systems), it is allowed. Each list then decides its own devices.
- An organization with no devices is judged by its assignments, and refused the same way.

### 1.4 What each answer leads to

| Effect | How it works today |
|---|---|
| Status on the page | `policyStatusCtes` (`services/softwareInventoryReads.ts`) reads the rules of **all** active policies the caller can read, whichever one decides. Blocked beats allowed, allowed beats audit, else no policy. |
| Finding on the device | `evaluateSoftwareInventoryDetailed` (`services/softwarePolicyService.ts`) with the deciding policy only. Blocklist match: `unauthorized`, critical. Allowlist without `allowUnknown`: every title that no rule matches is `unauthorized`, medium. Audit match: `unauthorized`, medium. A required allowlist rule that nothing matches is a separate `missing` finding, high. Approve and Deny queue no check; the regular compliance pass picks the change up. |
| Alert | None. The compliance worker raises no alert for a software finding. Findings count in the compliance figures and in the user risk score (`services/userRiskScoring.ts`), which can announce a high or fast-rising score. |
| Removal by a person | "Remediate" on a policy removes the `unauthorized` titles found on the chosen devices, also with enforcement off, except protected titles; it is refused in audit mode. It works from the findings of the last compliance pass. "Remove" from the inventory works on one title and skips devices where the deciding allowlist, or the active Default Allowlist whatever policy decides, names the title (`findPolicySkips`, `services/softwareRemoval/refusals.ts`). |
| Automatic uninstall | Only with enforcement on, and one of two switches: automatic uninstall for the whole policy, or "keep removing" (`autoRemove`) on one blocklist rule. Never in audit mode, never for a protected title. The uninstall is judged again when it is delivered (`services/softwareUninstallRevalidation.ts`). |
| Elevation requests | `services/pamBridge.ts` reads only the `executable` rules of the deciding policy. Approve and Deny never write those. A default list that takes over a device does change whose executable rules apply. |

### 1.5 Partner-wide policies

A partner-wide software policy (no organization, `partner_id` set) reaches a device through an assignment at partner level. Any organization-level assignment is closer, so the first Approve or Deny in an organization can take its devices away from the partner-wide policy, including everything that policy denies. The answer names it in `overrides` and the page shows a warning **after** the write.

## 2. Behaviour after this change

"Approved" and "denied" are answers a person gave in the inventory. "Mode" is the mode of the policy that decides the device. The rule for the whole table: **a denied title is judged as if no approval existed.**

**The table holds where the list that stores the answer decides the device.** Where another policy decides (partner-wide, or closer to the device), that policy's own rules alone set the finding, Remediate and the automatic uninstall, as today. A title can then read "allowed" and still be a finding, so the answer to the Approve and the title's row say that another policy decides.

An automatic uninstall below always also needs enforcement on, a switch from 1.4, and an unprotected title.

| Mode | Title | Page status | Finding | Remove by a person | Automatic uninstall |
|---|---|---|---|---|---|
| Strict allowlist | approved | allowed | none | Remediate: not touched. Remove: skipped as approved | never |
| | denied | blocked | critical | both act | yes, when switched on |
| | both | blocked | critical | both act | yes, when switched on |
| | neither | no policy | medium, as today | both act, as today | yes, with the whole-policy switch, as today |
| Allowlist that allows unknown software | approved | allowed | none | Remediate: not touched. Remove: skipped as approved | never |
| | denied | blocked | critical | both act | yes, when switched on |
| | both | blocked | critical | both act | yes, when switched on |
| | neither | no policy | none | Remediate: not touched. Remove acts | never |
| Blocklist | approved | allowed | none | Remediate: not touched. Remove: skipped as approved | never |
| | denied | blocked | critical | both act | yes, when switched on |
| | both | blocked | critical | both act | yes, when switched on |
| | neither | no policy | none | Remediate: not touched. Remove acts | never |
| Audit | approved | allowed | medium if an audit rule names it, else none | Remediate: refused. Remove: skipped as approved | never |
| | denied | blocked | medium if an audit rule names it, else none | Remediate: refused. Remove acts | never |
| | both | blocked | as denied | as denied | never |
| | neither | audit if a rule names it, else no policy | medium if a rule names it, else none | Remediate: refused. Remove acts | never |
| No policy decides the device | approved | allowed | none | Remediate: nothing to act on. Remove: skipped as approved | never |
| | denied, or both | blocked | none | Remediate: nothing to act on. Remove acts | never |
| | neither | no policy | none | Remediate: nothing to act on. Remove acts | never |

"Denied" without a deciding policy happens only on devices the Default Blocklist does not reach.

- **Alert:** none in any row, as today.
- **Elevation requests:** the same in every row. A title's answer never approves or refuses one; the `executable` rules of the deciding policy do. Approve no longer changes which policy decides.
- **Audit:** the inventory actions never write an audit policy. An approval next to it is recorded and does not remove the audit finding.
- **Timing:** findings change at the next compliance pass, as today. Remediate closes the gap itself: it leaves out a title that the deciding list allows at that moment, even if the last pass still lists it (wave 2).
- **How "both" can happen:** one title's own two rules cannot coexist, because each write removes the other. It happens with a wildcard, or with a rule without a vendor: "Example*" is denied and "Example Reader" is approved. Deny wins, and the answer to the Approve names the wildcard (`stillCoveredBy`, exists today). Today's page status compares exact names and vendors only, so once the approval is stored such a row would read "allowed". Wave 3, which starts storing it, also makes the status follow these wider rules, so the row matches this table.
- **Several policies:** the closest policy still decides a device whole. The page status still reads all policies, so a title can read "blocked" while the policy that decides a certain device does not name it.

## 3. The dangerous case

**An organization has only denied titles, and someone approves the first one.**

Today the allowlist that Approve creates is strict: `allowUnknown` is false. Where it takes effect, every title nobody named becomes a finding. With a blocklist on all devices the write is refused, which is what protects organizations today. Simply lifting that refusal would remove the protection. One "Remediate", or enforcement with automatic uninstall, would then remove unnamed software.

**What must never happen.** Approving a title must never, for any other title or device:

1. add a finding, or turn a milder finding into a worse one;
2. queue, arm or allow an uninstall, or an install;
3. change which policy decides a device;
4. change a policy's mode, `allowUnknown`, enforcement or options.

**How the design rules it out.** Approve only writes to lists, and each write can only take findings away:

- In an allowlist's `software`, one more permitted title means fewer findings.
- Taking a title off a blocklist, or off `denied`, means fewer findings.
- `approved` on a blocklist is **not read by the evaluator at all**. It serves the page status, the skip in "Remove" and the refusal in "keep removing". No mistake in it can create a finding.
- Approve creates no allowlist and calls neither the link nor the assignment step. If the organization has no default list to write to, it creates a Default Blocklist holding only `approved`, assigned to nothing.

So the findings after an Approve are always a subset of the findings before it, on every device. Compared by title and severity: when the title's own blocklist rule goes, a finding that a wildcard still causes can name the wildcard instead.

**Tests that prove it.** Each goes red when the guard it covers is removed.

| Test | Kind |
|---|---|
| For generated lists, modes and inventories, findings after Approve are a subset of those before, by title and severity | unit, on the plan and the evaluator |
| Only denied titles, first Approve, single and bulk: same deciding policy per device, no new assignment, link or allowlist, no command queued, and after a compliance pass no new finding | integration |
| The same with enforcement and automatic uninstall on, with an unnamed title installed: it stays | integration |
| No list at all; blocklist on some devices only; no devices; a partner-wide blocklist decides; a stored allowlist that is not in force: same assertions | integration |
| Remediate straight after Approve, before a compliance pass: the approved title stays | integration |
| Approve and Deny of the same and of different titles at the same time: one consistent result, never the same title in both | integration |
| The rules with the new arrays taken out, which is what an older server sees: no new finding after Approve | unit |

Deny needs its own tests, because it can lead to an uninstall:

- Deny on an allowlist, strict and with `allowUnknown`, single and bulk: one finding, on that title only.
- Deny that would start an automatic uninstall: refused without the permission and the sign-in step, through the inventory, the policy save and the assistant's tools.
- A denied wildcard over an approved title; a denied title that a required rule still covers.
- Approve, Clear and a policy save that take a title off `denied`: its uninstalls not yet sent are cancelled.
- A default list that is switched off: refused, nothing written.
- Policy saves with and without the arrays, through the route and both assistant tools.
- Writers of the wave 1 release on rules that already hold the arrays (section 5).

Existing cases change on purpose, one by one, in wave 3: those that expect a refusal or a skip, and those that expect Approve to create, link or take over with an allowlist. They are in `softwarePolicyTie`, the inventory bulk suites, and the suites for the default list's assignment and link.

## 4. Designs

### 4.1 Design 1 (recommended): one list decides, and stores both answers

The rules of a software policy get two optional arrays with the same rule shape as `software`:

- `denied`, on an allowlist: these titles are findings, whatever else the list says.
- `approved`, on a blocklist: these titles were looked at and are fine.

Every action writes its answer to **every default list that exists**, so the lists cannot disagree:

| Action | Default Allowlist | Default Blocklist |
|---|---|---|
| Approve | on `software` (`permittedOnly`), off `denied` | on `approved`, off `software` |
| Deny | on `denied`, off `software` | on `software`, off `approved` |
| Clear | off both | off both |

**Which list is created or put into force**

- **Approve** never puts a list into force, and records its answer unless every list it could write to is switched off (last rule below). It creates only the unassigned Default Blocklist described in section 3. If another policy decides every device, the answer says so, with that policy's name where the caller may see it, and no finding changes. This replaces the skip and the refusal of today.
- **Deny, and the Default Blocklist would decide at least one device:** as today. The list is created if missing and assigned, and `overrides` names what it takes over. For a partner-wide policy see D3.
- **Deny, and it would decide none, but the active Default Allowlist decides devices:** the title goes to that list's `denied`. No refusal. This is the case the ruling is about.
- **Deny, and neither default list would decide a device:** refused as today, with the name of the policy that decides.
- **A default list that is switched off** still holds its place in the order (the resolver does not look at the switch), and it finds nothing. An action never switches a list on. Deny is refused, too, if only a switched-off list would hold it in force. Both refusals name the list.

**In the evaluator** only the allowlist branch changes: a title that matches `denied` is `unauthorized`, critical, before anything else is asked, also with `allowUnknown`. Blocklist and audit do not change.

**Rules that keep it safe**

- `denied` counts as removal rules wherever the code asks "does this policy uninstall by itself": `rulesArmedForRemoval`, `policyUninstallsByItself`, `willBeArmedForRemoval` (`services/softwarePolicyRemovalArming.ts`), `evaluateRuleArming` and `matchArmedUninstallViolations`. A Deny that would start an automatic uninstall needs the same permission and sign-in step as the same change in the policy editor.
- `denied` rules may carry `autoRemove`, so "keep removing" also works in organizations that use an allowlist. Today it needs the blocklist.
- A title cannot be required and denied at once, or a device could install and uninstall it in turns. Deny takes the title's own required rule off the list, as today. If another required rule still covers the title (a wildcard, or the name without a vendor), Deny and the policy save are refused, and the message names that rule.
- A policy save that leaves out `approved` or `denied` keeps the stored ones. Changing a policy between allowlist and blocklist must send all its lists in the same save, or it is refused.
- A policy may hold only `approved`. It then finds nothing. The route, the editor and the assistant's tools refuse a policy without rules today, so each must accept this case.
- When a title leaves `denied`, its automatic uninstalls not yet sent are cancelled, as on the blocklist. This holds for Approve, Clear and a policy save (`disarmsRemoval` counts `denied`).
- "Remove" asks for a denial first and an approval second. Otherwise an approved title under a denied wildcard would be skipped.
- The check that a rule key fits the mode (`ruleKeyModeIssues`) is made per array: `autoRemove` is valid in `denied`, and neither `autoRemove` nor `permittedOnly` in `approved`.

**Why separate arrays, and not a mark on each rule in `software`.** A server without this change ignores an array it does not know. It would read a marked rule in `software` as a normal one, so an approved title on a blocklist would count as denied, and could be uninstalled.

- **Cost:** medium. No table, no migration. Touches the evaluator, the arming checks, the write path, the page and the editor.
- **Risk:** an evaluator that forgets `denied` finds too little, never too much. A permission or cancel check that forgets it could let an uninstall through, so those checks are named above and each has its own test. A test also lists every reader of `rules.software` and fails on a new one that ignores the arrays.
- **Limit:** a strict allowlist stays strict. In an organization that already has one, unnamed titles stay findings, as today.

### 4.2 Design 2: both default lists apply together

The resolver returns up to two policies per device, and the results are merged with Deny first.

- **For:** the lists stay simple, one meaning each.
- **Cost:** large. Everything that asks for "the" policy of a device changes: compliance rows, coverage, remediation, the check at delivery, elevation requests, the reports.
- **Risk:** high. A second list that lost the tie and was stored before the refusal existed would come into force at the upgrade. An approval still creates a strict allowlist, so section 3 needs separate protection.

### 4.3 Design 3: Approve becomes a mark in its own table

Approvals move out of the policies into a table of their own. Only Deny stays a policy.

- **For:** Approve can never touch compliance, by construction.
- **Cost:** medium to large. A tenant table with row security, organization delete, merge and export registration, and a migration of the existing approvals.
- **Risk:** medium. Two sources for "allowed". In an organization with a strict allowlist, Approve must still write that list, or the title stays a finding. Deny there still has no place, so half of the ruling needs Design 1 anyway.

**Recommendation: Design 1.** It is the only one that solves both directions without a change in who decides a device, and an older server finds and automatically removes less, never more.

## 5. Upgrade, rollback and mixed versions

**Upgrade: no stored list changes its effect by itself.** There is no data migration. Rules without the new arrays are judged exactly as before.

- An organization with a strict Default Allowlist keeps it, and unnamed titles stay findings. The policy page says so and points to the existing "Allow unknown software" switch. Nobody's switch is changed.
- A default list that is stored but decides nothing stays that way. Its titles are not copied into the other list. To make them count, a person denies them again. The release notes say so.
- Existing approvals keep working where they are.

**Rollback to a server from before wave 1.** It ignores the arrays:

| Stored | Older server |
|---|---|
| `approved` on a blocklist | no effect on findings; the page shows "no policy", and "Remove" and "keep removing" no longer respect the approval, so a person can remove the title |
| `denied` on a strict allowlist | still a finding, medium instead of critical; none if a wider rule on the list allows it |
| `denied` on an allowlist that allows unknown software | not a finding: less is removed, never more |
| `autoRemove` in `denied` | stops |

An inventory action on the older server keeps the arrays (`readRules` copies unknown keys) but does not update them. The exact consequence: a title approved there can still be on `denied`, and counts as denied again after the next upgrade. Saving the policy's rules there, in the editor or with the assistant's tools, drops the arrays. Neither adds a removal while the older server runs. The rollback note tells people to review their denied titles before upgrading again.

**During a deployment, and on rollback by one release,** old and new servers share the lists. That is why the change ships in two steps (section 7). The first release reads the arrays, and its Approve, Deny and Clear already take a title off the opposite array. Without that, an Approve on a server of the first release would leave the title denied. Only the second release starts to fill the arrays, and by then every server beside it understands them.

**Old web page with a new server.** The status values and the existing response fields stay the same; new facts come in new fields that the old page ignores. Until it is reloaded:

- its save sends no arrays, and the server keeps the stored ones;
- its messages can name the wrong list, or miss that another policy decides;
- it cannot save the rules of a list that holds only `approved`, or change a list with both answers between allowlist and blocklist: it shows the refusal, and nothing is written;
- a Deny that needs the confirmation of D3 is refused with a message.

## 6. Decisions

**D1. Which design?**

- **Design 1, one list stores both answers.** For: solves both directions, no migration. Against: two more arrays that every reader must know.
- **Design 2, both lists apply.** For: simple lists. Against: large, and stored lists could wake up.
- **Design 3, a table for approvals.** For: Approve is harmless by construction. Against: Deny next to a strict allowlist stays unsolved.
- **Recommend Design 1.**

**D2. What does the first Approve do in an organization with no list?**

- **Records the approval only.** For: a click on one title never makes every other title a finding. Against: someone who wants a strict allowlist has to create that policy on the Software policies page.
- **Starts a strict allowlist, as today.** For: no change for people used to it. Against: it is the dangerous case of section 3, one step earlier.
- **Recommend: records the approval only.**

**D3. What does the first Deny do where a partner-wide policy decides?**

- **Ask first.** The organization's own list takes over as today, but the page names the partner-wide policy and asks before the write. The server enforces it: without a confirm flag, single, bulk and assistant calls get 409 `SOFTWARE_POLICY_OVERRIDE_UNCONFIRMED`, and nothing is written. For: small, and nobody loses partner denials unknowingly. Against: the partner's denials still stop in that organization.
- **Judge the partner's denials together with the organization's.** For: partner denials always hold. Against: a change in how all policies combine, with its own spec.
- **Recommend: ask first**, and a separate issue for the second if wanted.

## 7. Waves

No wave needs a migration. Waves 1 and 2 ship in a release before wave 3.

| Wave | Content | Size | Permissions touched |
|---|---|---|---|
| 1 | `approved` and `denied` in the shared rule schema; reading, saving and mode change keep them; removal-arming and cancel checks count `denied`; Approve, Deny and Clear take a title off the opposite array; the test that lists every reader | S–M | yes: when a policy save arms a removal |
| 2 | Evaluator, remediation and the check at delivery honour `denied`; Remediate leaves out titles allowed since the last pass; "Remove" honours both answers, denied first; "keep removing" honours `approved` | M | no |
| 3 | Approve, Deny, Clear, bulk with "all matching", the assistant tool and the page status write and read both answers; the tests of section 3; confirmation for D3; until wave 4, "keep removing" is refused where the Deny would go to an allowlist | M–L | yes: Approve no longer links a list, Deny can arm a removal on an allowlist |
| 4 | "Keep removing" in organizations with an allowlist. It needs enforcement, so it is refused where switching that on would also start installs or remove any other title | S–M | yes: same permission and sign-in step as on a blocklist |
| 5 | Page texts, both lists in the policy editor, user documentation, release notes | M | no |

**Settings home:** Software policies, per organization, as today. No new setting and no second place to edit one.

**Not in this change:** how policies at different levels combine, alerts for software findings, version-specific answers from the inventory, and audit policies.
