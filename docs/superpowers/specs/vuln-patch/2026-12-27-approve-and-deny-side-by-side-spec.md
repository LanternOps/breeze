---
title: Approved and denied software titles side by side
status: approved 2026-12-27
date: 2026-12-27
issues: "Refs #14905"
related: "#7947, #9635, #14797"
---

# Approved and denied software titles side by side

API paths are relative to `apps/api/src/`. Everything about today's behaviour was read in the code at `74630a288` and checked again at `3781738233`. The plan is `docs/superpowers/plans/vuln-patch/2026-12-27-approve-and-deny-side-by-side.md`.

**The ruling (2026-12-26).** In one organization a person can approve some titles and deny others from the software inventory at the same time. Where both match, Deny wins.

**In short.** A device keeps following one software policy. Each default list also stores the opposite answer, in an array of its own: a blocklist can hold `approved`, an allowlist can hold `denied`. Deny is written to whichever default list decides devices, and asks first where it would change which policy decides a device. Approve only ever records an answer: it never creates an allowlist, never changes a required rule and never puts a list into force. Section 6 has the four rulings.

## 1. How it works today

### 1.1 What the three actions write

`POST /software-inventory/approve`, `/deny` and `/clear` (`routes/softwareInventory.ts`) and the bulk route `/software-inventory/bulk` (`routes/softwareInventoryBulk.ts`, at most 1,000 titles) share one write path: `writeInventoryDefaultLists` (`services/softwareInventoryPolicy.ts`), then `applyDefaultListChange` (`services/softwareInventoryDefaultLists.ts`). The assistant's `manage_software_inventory` tool uses the same services. One write per organization runs at a time (`takeDefaultListsLock`).

| Action | "Default Allowlist" | "Default Blocklist" |
|---|---|---|
| Approve | adds `{name, vendor, permittedOnly: true}`, or sets `permittedOnly` on the title's own rule; created when missing, with `allowUnknown: false` | the title's own rule comes off; its automatic uninstalls not yet sent are cancelled |
| Deny | the title's own rule comes off | adds `{name, vendor}`, or keeps the title's own rule as it is; created when missing |
| Clear | the title's own rule comes off, if the list is active | the same, and automatic uninstalls not yet sent are cancelled |

- Approve and Deny also write a default list that is switched off, and leave it off. Clear passes over it.
- A new default list is active, with enforcement off.
- A title is a name and a vendor, compared without case (`ruleMatchesTitle`). A wildcard rule is nobody's own rule: Approve leaves it, and the answer names it in `stillCoveredBy`.
- `permittedOnly` means "allowed where installed, asked for nowhere", so an approved title never counts as missing.
- After Approve and Deny, `ensureDefaultConfigPolicyLink` gives the list its own configuration policy ("Default Allowlist Config" or "Default Blocklist Config"), assigned to the organization at priority 0. This happens on every Approve and Deny that writes to its own list, not only the first, so it can put a list back into force. An assignment that already exists keeps its priority.
- The rules and the link are two steps. When the link step fails or is refused, the rules stay stored. The page gets a success answer that carries `defaultConfigPolicyLink` with the reason; the assistant gets an error that says the entry was saved.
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
| Status on the page | `policyStatusCtes` (`services/softwareInventoryReads.ts`) reads the rules of **all** active policies in the caller's scope, whichever one decides: those of the selected organization, or of every organization the caller reaches, folded into one row per title. Partner-wide policies count for callers at partner level only. Blocked beats allowed, allowed beats audit, else no policy. |
| Finding on the device | `evaluateSoftwareInventoryDetailed` (`services/softwarePolicyService.ts`) with the deciding policy only. Blocklist match: `unauthorized`, critical. Allowlist without `allowUnknown`: every title that no rule matches is `unauthorized`, medium. Audit match: `unauthorized`, medium. A required allowlist rule that nothing matches is a separate `missing` finding, high. Approve and Deny queue no check; the regular compliance pass picks the change up. |
| Alert | None. The compliance worker raises no alert for a software finding. Findings count in the compliance figures and in the user risk score (`services/userRiskScoring.ts`), which can announce a high or fast-rising score. |
| Removal by a person | "Remediate" on a policy removes the `unauthorized` titles found on the chosen devices, also with enforcement off, except protected titles; it is refused in audit mode. It works from the findings of the last compliance pass. "Remove" from the inventory works on one title and skips devices where the deciding allowlist, or the active Default Allowlist whatever policy decides, names the title (`findPolicySkips`, `services/softwareRemoval/refusals.ts`). |
| Automatic uninstall | Only with enforcement on, and one of two switches: automatic uninstall for the whole policy, or "keep removing" (`autoRemove`) on one blocklist rule. Never in audit mode, never for a protected title. The uninstall is judged again when it is delivered (`services/softwareUninstallRevalidation.ts`). |
| Elevation requests | `services/pamBridge.ts` reads only the `executable` rules of the deciding policy. Approve and Deny never write those. A default list that takes over a device does change whose executable rules apply. |

### 1.5 Partner-wide policies

A partner-wide software policy (no organization, `partner_id` set) reaches a device through a configuration policy. One that the partner owns can be assigned at partner level, or to a single organization, site, device group or device (`validateAssignmentTarget`, `services/configurationPolicy.ts`).

- **Assigned at partner level:** a new default list at organization level is closer. After the first Approve or Deny in an organization, the default list decides its devices.
- **Assigned to the organization or below:** it ranks like the organization's own policies. A default list may win or lose against it (1.2).

When the list's assignment is new, the answer names each displaced policy in `overrides`, and the page shows it after the write.

## 2. Behaviour after this change

"Approved" and "denied" are answers a person gave in the inventory. "Mode" is the mode of the policy that decides the device. The rule for the whole table: **a denied title is judged as if no approval existed.**

**The table holds where the list that stores the answer decides the device.** Where another policy decides (partner-wide, or closer to the device), that policy's own rules alone set the finding, Remediate and the automatic uninstall, as today. A title can then read "allowed" and still be a finding, so the answer to the Approve and the title's row say that another policy decides.

An automatic uninstall below always also needs enforcement on, a switch from 1.4, and an unprotected title.

| Mode | Title | Page status | Finding | Remove by a person | Automatic uninstall |
|---|---|---|---|---|---|
| Strict allowlist | approved | allowed | none; a required title can still be missing | Remediate: not touched. Remove: skipped as approved | never |
| | denied | blocked | critical | both act | yes, when switched on |
| | both | blocked | critical | both act | yes, when switched on |
| | neither | no policy | medium, as today | both act, as today | yes, with the whole-policy switch, as today |
| Allowlist that allows unknown software | approved | allowed | none; a required title can still be missing | Remediate: not touched. Remove: skipped as approved | never |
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
- **Timing:** findings change at the next compliance pass, as today. After an Approve, Remediate leaves the title out at once (4.6).
- **Software that Breeze manages:** "denied" does not remove it where a security agents policy installs it (4.7).
- **How "both" can happen:** one title's own two rules cannot coexist, because each write removes the other. It happens with a wildcard, or with a rule without a vendor: "Example*" is denied and "Example Reader" is approved. Deny wins, and the answer to the Approve names the wildcard (`stillCoveredBy`, exists today). The page status must follow these wider rules, so that the row reads "blocked". It does so from release 1 on, before the first such approval can be stored.
- **Several policies:** the closest policy still decides a device whole. The page status still reads all policies, so a title can read "blocked" while the policy that decides a certain device does not name it.

## 3. The dangerous case

**An organization has only denied titles, and someone approves the first one.**

Today the allowlist that Approve creates is strict: `allowUnknown` is false. Where it takes effect, every title nobody named becomes a finding. With a blocklist on all devices the write is refused, which is what protects organizations today. Lifting that refusal therefore needs another guard, because findings on unnamed titles can lead to their removal.

**What must never happen.** Approving a title must never, for any other title or device:

1. add a finding, or turn a milder finding into a worse one;
2. queue, arm or allow an uninstall, or an install;
3. change which policy decides a device;
4. change a policy's mode, `allowUnknown`, enforcement or options.

**How the design rules it out.** Approve adds permissions and takes denials away. It changes nothing else.

- **It never edits or removes a rule in an allowlist's `software`.** If the title's own rule there is a required one that covers every version, the title is already allowed. The rule stays, and the answer is "already allowed, and required". If the title's own rules cover only some versions or one catalog item, they stay too, and a separate permitted rule is added beside them.
- That matters because required rules depend on each other. `applyServiceRules` (`services/softwarePolicyServiceRules.ts`) settles `missing` findings by rule name and catalog item, so one required rule can settle the finding of another. If Approve turned the first into a permitted rule, the second could become `missing`, and `decideInstallRemediation` could start an install.
- **A permitted rule never counts as the match of a required rule with the same name.** Matched rules are kept per rule and not per name, also for the count of install attempts.
- Taking a title off a blocklist, or off `denied`, takes findings away. No required rule can be waiting behind it, because a title cannot be denied and required at once (4.3).
- `approved` on a blocklist is **not read by the evaluator at all**. It serves the page status, the skip in "Remove" and the refusal in "keep removing".
- Approve creates no allowlist and calls neither the link nor the assignment step. If the organization has no default list to write to, it creates a Default Blocklist holding only `approved`, assigned to nothing.

**The claim that is proved.** On every device, with the same inventory, service states and deciding policy, each finding after an Approve existed before it. Findings are compared by type, title or required rule, and severity. This covers `unauthorized`, `missing` and the service findings, so no Approve can start an uninstall or an install. A finding that a wider denial still causes can name that rule instead.

**Tests that prove it.** Each goes red when the guard it covers is removed.

| Test | Kind |
|---|---|
| For generated lists, modes and inventories, findings after Approve are a subset of those before, as defined above. The generator makes several required rules with the same name or catalog item, version limits and service states | unit, on the plan, the evaluator, `applyServiceRules` and `decideInstallRemediation` |
| Two required rules for one catalog item, the second settled only by the first, automatic install on; approve the title: both rules unchanged, no `missing` finding, no install | unit and integration |
| A required rule with a version limit, an older version installed, no service state; approve the title: the count of install attempts is not reset | unit |
| Approve of an unnamed title on a strict allowlist that removes by itself: its automatic uninstalls not yet sent are cancelled | integration |
| Only denied titles, first Approve, single and bulk: same deciding policy per device, no new assignment, link or allowlist, no command queued, and after a compliance pass no new finding | integration |
| The same with enforcement and automatic uninstall on, with an unnamed title installed: it stays | integration |
| No list at all; blocklist on some devices only; no devices; a partner-wide blocklist decides; a stored allowlist that is not in force: same assertions | integration |
| Remediate straight after Approve, before a compliance pass: the approved title stays | integration |
| Approve and Deny of the same and of different titles at the same time: one consistent result, never the same title in both | integration |
| The rules with the new arrays taken out, which is what an older server sees: no new finding after Approve | unit |

Deny needs its own tests, because it can lead to an uninstall:

- Deny on an allowlist, strict and with `allowUnknown`, single and bulk: findings on that title only.
- The question (4.2), for each case in its table: nothing is written without the answer. A device, a rule, a switch or an assignment that changes between question and answer: asked again. A failed or refused link: no rule stored.
- Each switch of 4.4 on its own, turned on before and after the denial, through the inventory, the policy save and both assistant tools: refused without the permission, and without the sign-in step. One case starts from a list that already removes denied titles and turns `allowUnknown` off. Others take away or narrow an allow rule on a strict allowlist that removes by itself: with Deny, Clear and a policy save.
- What a rule covers (4.5): no vendor, a rule limited to some versions or a catalog item, and an armed rule beside an unarmed one that made the finding.
- Time (4.6): a denial of a title with an old finding waits its full time. A second denial on the same device waits its own. A list that comes back into force on a device starts its waiting time again. An Approve or Clear never shortens a wait. A `since` sent by a client is ignored, and an unchanged rule keeps its own. A title denied after a Remediate order is not removed by that order.
- Managed software (4.7): Deny refused; a wildcard denial leaves it alone; the managed policy is switched on after the denial.
- A denied wildcard over an approved title: blocked. A title or wildcard that a required rule also covers: Deny and the save are refused.
- A list left with only `denied`: saved, and refused where it would remove everything (4.8).
- An organization-level caller under a partner-wide policy gets the question.
- Approve, Clear and a policy save that take a title off `denied`: its uninstalls not yet sent are cancelled.
- A default list that is switched off: refused, nothing written.
- Policy saves with and without the arrays, through the route and both assistant tools.
- Release 1 and release 2 on the same lists, both ways. The check of the running servers (section 5): one API process without the feature; one worker without the name on each queue; no worker; Redis that cannot be read or cannot list its clients; a note that is too young or too old. Each time the write is refused with the reason and nothing is stored.

Existing cases change on purpose, one by one, in waves A7, A9 and A10: those that expect a refusal or a skip, and those that expect Approve to create, link or take over with an allowlist. They are in `softwarePolicyTie`, the inventory bulk suites, and the suites for the default list's assignment and link.

## 4. Design

### 4.1 One list decides, and stores both answers

The rules of a software policy get two optional arrays with the same rule shape as `software`:

- `denied`, on an allowlist: these titles are findings, whatever else the list says.
- `approved`, on a blocklist: these titles were looked at and are fine.

Every action writes its answer to **every default list that is active**, so the active lists cannot disagree:

| Action | Default Allowlist | Default Blocklist |
|---|---|---|
| Approve | on `software` as a permitted rule, unless a required rule already allows every version; off `denied` | on `approved`, off `software` |
| Deny | on `denied`; the title's own rules off `software`, also required ones | on `software`, off `approved` |
| Clear | off both | off both |

**Where the answer goes**

- **Approve** records its answer unless every list it could write to is switched off. If another policy decides every device, the answer says so, with that policy's name where the caller may see it, and no finding changes. This replaces the skip and the refusal of today.
- **Deny, and the Default Blocklist would decide at least one device:** the list is created if missing, and linked and assigned if needed. 4.2 says when it asks first.
- **Deny, and it would decide none, but the active Default Allowlist decides devices:** the title goes to that list's `denied`. No refusal. This is the case the ruling is about.
- **Deny, and neither default list would decide a device:** refused as today, with the name of the policy that decides.
- **A default list that is switched off** still holds its place in the order (the resolver does not look at the switch), and it finds nothing. An action never switches a list on and never writes to one that is off. Deny is refused if only a switched-off list would decide the devices. Both refusals name the list. Each answer names a switched-off list that still holds the title, also with the opposite answer.
- **All or nothing:** the rules, the link, the assignment and the cancelled uninstalls of one action are one unit. If the link is refused or fails, no rule is stored.

**In the evaluator** only the allowlist branch changes: a title that matches `denied` is `unauthorized`, critical, before anything else is asked, also with `allowUnknown`. Blocklist and audit do not change.

### 4.2 When a write changes what is in force, it asks first

Putting a list into force does more than add one title. Every denial stored on the list starts to work on every device it gains, also wildcards and rules that remove by themselves. The list's configuration policy may have further assignments, and child policies that inherit its software policy link. They change with it.

Deny and "keep removing" therefore ask before the write in each of these cases:

| Case | Example |
|---|---|
| Another policy decides a device now, and the default list would decide it afterwards | a partner-wide policy, or an organization policy with a lower rank |
| A stored list with rules gains devices | it was assigned nowhere, to fewer devices, or its link named another policy |
| One of the two would hold for a device that is not there yet | an organization without devices, an empty site, or an assignment limited to a role or system that no device has. Judged on the assignments that reach the organization, also from partner level |

There is no question when the list already decides the same devices, or when a new list takes over nothing.

- **What the question names:** each displaced policy with the number of devices it loses (without its name where the caller may not see it); the number of devices the list gains, through all assignments and child policies; how many stored rules come into force; and by name each rule that would remove software by itself, with its waiting time.
- **How it is asked:** the server answers 409 `SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED` with these facts and a code for exactly this state. The person's yes repeats the request with the code. Single, bulk and assistant calls work the same way. The assistant shows the facts and cannot answer for the person.
- **What the code covers:** the organization, the action and its titles; each device that would change hands, with its deciding policy; the assignments judged for future devices; the list with its rules, switches and `approvalGeneration`; the links, assignments and child policies involved.
- **Checked again in the write's transaction,** under the organization's lock: once before anything is written, and once on what the write did, before it commits. If the state differs, nothing is stored and the new question comes back. A new device that would not change hands does not cause a second question.
- The transaction also locks the rows it judged: the list, its configuration policy with links and children, and the assignments. A save that comes later is judged by its own check. The devices are read in batches, as `checkDefaultListPlacement` does.
- The yes does not replace a permission. The checks for executable rules, automatic removal and assignments stay.

### 4.3 A title is not required and denied at once

Otherwise a device could install and remove it in turns. Deny and Clear take the title's own required rule off the list, as today. Deny is refused if another required rule covers the title (a wildcard, or the name without a vendor) or names the same catalog item. A policy save is refused if a denial and a required rule in the result can match the same title, also when both are wildcards. Clear leaves no denial behind, so it is not refused. The message names the rule.

### 4.4 When a denial removes software by itself

Four things decide it, and each can change alone:

| Switch | What turning it on does to denied titles |
|---|---|
| The list is in force on the device and active | nothing is removed without it |
| Enforcement (`enforceMode`) | with one of the next two, removal starts |
| Automatic uninstall for the whole policy (`autoUninstall`) | removes every denied title, also on an allowlist with `allowUnknown` |
| "Keep removing" on one rule (`autoRemove`) | removes the titles of that rule |

`allowUnknown` is separate: turning it off adds every unnamed title to what the list removes. A shorter waiting time makes a removal earlier.

- The check compares **what the policy removes by itself before and after the change**: each armed denial, and on a list that does not allow unknown software everything its allow rules do not cover. If the policy would then remove any title it did not remove before, or remove it sooner, the person needs `devices.execute` and the sign-in step (MFA). An agent or flow run is refused.
- A title can be added by a new denial, by a switch, or by an allow rule that is taken away or narrowed. So the check runs for every such write: Deny, Clear, "keep removing", a policy save, the assistant's tools, and each change that puts the list into force. So an allowlist with `allowUnknown` and automatic uninstall on, which removes nothing today, asks for both with its first denial. It asks again when `allowUnknown` is turned off later, although the policy already removed something.
- There is one definition, in `services/softwarePolicyRemovalArming.ts` (`policyUninstallsByItself`, `rulesArmedForRemoval`, `willBeArmedForRemoval`), and it counts `denied`. So do its counterparts `evaluateRuleArming`, `hasArmedRemovalRule`, `matchArmedUninstallViolations`, `titleHasVersionRule` and `protectedAutoRemoveRefusal`. The opposite check, `disarmsRemoval`, does too: a title that leaves `denied` has its automatic uninstalls not yet sent cancelled.
- Turning on enforcement can also start installs. That keeps its own check (`willBeArmedForInstall`).
- `denied` rules may carry `autoRemove`, so "keep removing" also works in organizations that use an allowlist. `ruleKeyModeIssues` is asked per array: `autoRemove` is valid in `denied`, `permittedOnly` is not; neither `autoRemove` nor `permittedOnly` in `approved`.

### 4.5 What the stored rule covers

| Action | Vendor | Version | Catalog item | An older rule of the same title with a version or catalog limit |
|---|---|---|---|---|
| Approve | the row's; none if the row has none | none: all versions | none | an allow rule stays, and the new rule beside it covers the rest; every denial of the title goes |
| Deny | the same | the same | none | a deny rule stays with its own switch, and the new rule covers the rest; every allow rule of the title goes |
| Clear | | | | all go |

A rule without a vendor matches the name from **every** vendor. An exact "no vendor" mark is not used: an older server would ignore it and deny more than the person asked.

| Case | What the page says |
|---|---|
| Deny of a row without a vendor, and the inventory has the name with a vendor | asked before the write, with those rows: "This also denies … from …" |
| Approve of such a row | the answer names the other rows it also allows |
| Approve, and a wider denial still covers the title | "still denied by …" (`stillCoveredBy`); the row stays "blocked" |
| The answer holds on some devices only, because other policies decide the rest | the number of devices where it holds |

**The rule that arms a removal is the rule that made the finding.** A finding from a denial stores that rule: the array it is in, name, vendor, both versions, catalog item and `literalName`. If several rules match, an armed one is stored; among several armed ones, the one with the latest `since`. An automatic uninstall runs only if a rule equal in all these fields is still in the policy, is armed itself or through the whole policy, and matches the installed software with its real vendor, version and catalog item. The finding and the uninstall command therefore also carry the installed software's vendor and catalog item. This is asked when the removal is queued and again when it is delivered. A finding or command from before the upgrade lacks these facts: the finding waits for the next compliance pass, and the command is judged on the device's current inventory. A finding on an unnamed title has no rule, and is removed only through the whole policy.

### 4.6 Time, and orders a person gave

- **A denial starts its own waiting time.** Deny, and a policy save that adds or changes a denial, stamps the rule with `since`. Only the server sets it: a value from a client is ignored, and a rule that is saved unchanged keeps its own. The time before an automatic uninstall runs from the latest of three: `since`, the finding, and the moment the list came into force on the device. For that, the compliance status of a device and a policy keeps when the list came into force and when it went out of force. An older finding on the same title does not shorten it, and neither does an Approve or a Clear that takes a newer denial away. Accepted (ruled 2026-12-27): a list that another change takes out of force and back between two compliance passes does not start the time again.
- **Each title waits for itself.** Only the titles whose own waiting time is over are queued, not every title on the device.
- Rules stored before the upgrade have no `since`. Their time runs from the later of the other two.
- **Remediate covers the titles the person saw.** The confirmed list of titles (name, vendor, version) is stored with the order for each device, on its authorization record (`software_remediation_requests`). The preview therefore gives the full list for each device, also where the page shows a summary. The worker removes only titles that are on that list, are still findings, and are not allowed by the deciding list at that moment. A title denied later is not part of the order. If the policy no longer decides the device, the order ends without a removal. A request without a title list, as an old page sends it, covers the findings stored at that moment.
- **Approve does not cancel a person's own removal.** It cancels the automatic uninstalls not yet sent. A removal by a person that is already queued for a device goes on, because someone ordered it by name. The answer to the Approve says on how many devices one is waiting, and links to where it can be stopped.

### 4.7 Software that Breeze itself manages

A policy generated from the security agents setting (`managedByLinkId`) installs its software and sits beside the deciding policy. One policy must not install what the other removes.

- **Deny** and "keep removing" of a title that such a policy installs on a device of the organization are refused with 409 `SOFTWARE_MANAGED_BY_POLICY`. The message names the configuration policy, where the caller may see it. In bulk that title is skipped, and the others are written.
- **A wildcard denial, or a setting switched on later,** can still cover it. The finding stays visible and says "managed by Breeze". Remediate, "Remove" and the automatic uninstall leave the title out on every device where the managed policy installs it. That is asked when the removal is queued and again at delivery. "Remove" already asks `findManagedDevices`, and the others use the same function. A managed title is recognised by the rule of the managed policy that matches the installed software. A product without such a rule name must bring one before it can be managed.
- Saving such a denial or such a setting shows a note that names the other side.

### 4.8 Saving policies

- A save that leaves out `approved` or `denied` keeps the stored ones. That holds for the policy page and for both assistant tools.
- Changing a policy between allowlist, blocklist and audit must send all its lists in the same save, or it is refused. An audit policy has neither array.
- A policy may hold only `approved`. It then finds nothing. An allowlist may hold only `denied`. If it does not allow unknown software and removes by itself, it stays refused, because it would remove everything (`emptyAllowlistRefusal`). The policy page, its route and `manage_software_policy` ask for at least one rule today, and accept both cases after the change. `manage_software_policies` does not ask.
- "Remove" asks for a denial first and an approval second. Otherwise an approved title under a denied wildcard would be skipped.

### 4.9 Storage, readers and limits

- **The opposite answers are arrays of their own, never a mark on a rule in `software`.** A server without this change ignores an array it does not know. It would read a marked rule in `software` as a normal one, so an approved title on a blocklist would count as denied and could be uninstalled.
- **No new table.** Three new columns: the titles of a Remediate order, and when a list came into force and went out of force on a device.
- **Every reader is known.** An evaluator that forgets `denied` finds too little, never too much. A permission or cancel check that forgets it could let an uninstall through, so those checks are named in 4.4 and each has its own test. A test also lists every reader of `rules.software` and fails on a new one that ignores the arrays.
- **A strict allowlist stays strict.** In an organization that already has one, unnamed titles stay findings, as today.

## 5. Upgrade, rollback and mixed versions

**Upgrade: no stored list changes its findings by itself.** Three new columns come with it (4.9), and no stored data is rewritten. Rules without the new arrays give the same findings as before. Automatic removal can only wait longer than before, because each title waits for itself (4.6).

- For a list already in force at the upgrade, the time it came into force is unknown and is not counted.
- An organization with a strict Default Allowlist keeps it, and unnamed titles stay findings. The policy page says so and points to the existing "Allow unknown software" switch. Nobody's switch is changed.
- A default list that is stored but decides nothing stays that way. Its titles are not copied into the other list. To make them count, a person denies them again. The release notes say so.
- Existing approvals keep working where they are.

### Two releases

| | Release 1 | Release 2 |
|---|---|---|
| Reads `approved`, `denied` and `since` | yes, everywhere | yes |
| Puts a title on `approved` or `denied` | never | yes, when every running server is new enough |
| Takes a title off them | yes | yes |

**Release 1 already writes as release 2 does, except that it does not fill the arrays:**

- Approve never creates, links or assigns an allowlist, and never changes a required rule. It writes an allowlist that exists, and takes a denied title off the blocklist.
- An approval that only the arrays could hold is refused, with the reason. That is the first Approve in an organization without an allowlist.
- Deny asks (4.2), is one unit with its link, stamps `since`, refuses managed software and checks each switch (4.4). Where only `denied` could hold it, it is refused as today. Where the blocklist decides some devices and an allowlist the others, it is written to the blocklist, and the answer gives the number of devices where it holds.
- Policy saves and the assistant's tools keep stored arrays, and refuse to add entries to them.

There are two releases, and not one, for the way back: a step back from release 2 lands on a server that reads the arrays.

### The server checks that every running server is new enough

Nobody turns anything on. Before a write fills an array, the server asks the running servers. The assistant's tools run inside the API and job processes, so these are all the readers and writers.

**One mechanism for this and for the deployment windows** (`2026-12-27-deployment-policy-windows-spec.md`, "The first deployment of the new kind waits for the last old server"). It is one module, `services/serverFeatures.ts`, with one list of feature names: `policy_window` there, `software_list_answers` here. This feature builds it, alone and first, for both (wave A1). The windows feature only adds its name. The plan holds the exact contract.

1. **API processes** name their features in their record in the instance registry (`services/instanceRegistry.ts`). An older record reads as none. At least one record must be live, and each one must name the feature.
2. **Processes that run jobs** carry the features in the name of their BullMQ workers (the `name` option). The queue lists its connected workers with their names (`getWorkers`, field `rawname`). An older process is in that list without the name.
3. **The scheduler checks every minute** (`jobs/softwareDeploymentScheduler.ts`), before its other work, for each feature: the API processes as in 1, and every worker on the feature's queues has the name. It notes in Redis since when this has been true, and when it last looked. A failed check deletes the note. A gap of more than 180 seconds between two checks starts the time again.
4. **A write that fills an array** needs a note that has been true for at least 120 seconds and was checked at most 180 seconds ago. It then asks the same question once more itself. 120 seconds is longer than the record of a dead process lives, and longer than a stopping worker may take for its last job.

Every time comes from the clock of Redis (`TIME`), so the clocks of different machines do not matter. Every read ends after 3 seconds and then counts as unreadable.

Release 1 names the feature, in its last API wave, when every reader, every save and every check handles the arrays. So a mix of release 1 and release 2 servers may fill them.

**The queues of this feature.** The workers that find, remove, and write policies (the windows feature asks `stale-command-reaper`):

| Queue | What its worker does with the rules | Asked |
|---|---|---|
| `software-compliance` | finds, and repairs the managed policies | at least one worker, all with the name |
| `software-remediation` | decides what is removed | the same |
| the action intents queue (`ACTION_INTENTS_QUEUE_NAME`) | carries out the assistant's approved policy writes | the same |
| `flow-runs` | flow steps read policies; their writes go through action intents | all with the name, if there is one |
| `ai-agent` | the same, and only where AI agents are switched on | all with the name, if there is one |

Every process that runs jobs starts the first three. So an older one is always seen, also when it touches the rules in another way: the last check before an uninstall is delivered, or the coverage of managed security agents (`security-agent-coverage`), which reads managed policies only.

**Unknown, unreadable or older: refused.** If a record or a name lacks the feature, if there is no worker, if Redis cannot be read or cannot list its clients, or if the note is missing, too young or old, the write answers 409 `SOFTWARE_LIST_ANSWERS_NOT_READY` and stores nothing: "Some servers are still being updated. Try again in a few minutes." That holds for Approve, Deny, "keep removing", a policy save that adds an entry to an array, and the assistant's tools. In bulk the whole request is refused. Taking a title off, and a save that leaves the arrays as they are, never ask.

With one server the answer is yes a few minutes after its start.

**What the check cannot see:**

| Case | What holds |
|---|---|
| An older process that started without Redis. It has no record and no worker | It runs no compliance or removal job, but its pages still answer. A policy save there drops the arrays, and an Approve there can create a strict allowlist. The release notes say to restart such a process first |
| A process that lost Redis for longer than its record lives | the same, until it reconnects. Then the next write is refused |
| An older server that is started after an array was filled | The next write that fills an array is refused. What is stored meets the table under Rollback |

A new process that has no Redis itself refuses every write that fills an array.

**The release notes tell operators:** update all services together, the worker too; first restart a server that was started while Redis was away; Redis must allow Breeze the commands `CLIENT SETNAME` and `CLIENT LIST`, or these answers stay refused, and the log says why once an hour; after an array was filled, go back no further than release 1.

### Rollback

**From release 2 to release 1:** everything stored keeps its effect, because release 1 reads it. Refused, with the reason: a new approval or denial that only the arrays could hold, an array entry in a policy save, and "keep removing" where the Deny would go to an allowlist. Approve and Clear still take titles off.

**To a server from before release 1:** not supported once an array has been filled. The release notes say so. Such a server cannot be made to refuse anything, and ignores the arrays:

| Stored | Server from before release 1 |
|---|---|
| `approved` on a blocklist | no effect on findings; the page shows "no policy", and "Remove" and "keep removing" no longer respect the approval |
| `denied` on a strict allowlist | still a finding, medium instead of critical; none if a wider rule on the list allows it |
| `denied` on an allowlist that allows unknown software | not a finding |
| `autoRemove` in `denied` | stops |
| `since` | not read; the waiting time runs from the finding, so a denied title can be removed sooner |
| the titles of a Remediate order | not read; an order still in the queue covers every stored finding |

Before such a step back, let open Remediate orders finish, and turn enforcement off on lists with new denials.

**Which writers there keep the arrays:** the inventory actions and "keep removing" copy unknown keys (`readRules`), so the arrays stay but go out of date. A policy save that sends rules, and an update with rules by either assistant tool, rebuild the rules and drop them. An update without rules, and switching a policy off, leave them alone.

**Old web page with a new server.** The status values and the existing response fields stay the same; new facts come in new fields that the old page ignores. Until it is reloaded:

- its save sends no arrays, and the server keeps the stored ones;
- its messages can name the wrong list, or miss that another policy decides;
- it cannot save the rules of a list that holds only `approved`, or change a list with both answers between allowlist and blocklist: it shows the refusal, and nothing is written;
- a Deny that has to ask is refused with a message that says to reload the page.

## 6. Decisions

**D1. The design.** Ruled 2026-12-27: Design 1, one list stores both answers (section 4).

**D2. The first Approve in an organization without a list.** Ruled 2026-12-27: it records the approval only (section 3).

**D3. A Deny that would override another policy, or put stored denials into force.** Ruled 2026-12-27: it asks first (4.2).

**D4. What starts the filling of the new arrays.** Ruled 2026-12-27: no switch for an operator. The server itself checks that every running server is new enough (section 5).

## 7. Waves

The plan has the tasks, files and tests. The order inside release 1 matters: readers and checks before new write behaviour.

| Wave | Release | Content | Migration | Permissions touched |
|---|---|---|---|---|
| A1 | 1 | The shared check of the running servers, for both features. Alone and first | no | no |
| A2 | 1 | `approved`, `denied` and `since` in the rule schema; every reader and every policy save handles them | no | no |
| A3 | 1 | The removal check of 4.4 | no | yes: when a write arms a removal |
| A4 | 1 | Evaluator, matched rules kept per rule, the rule stored on the finding, delivery check | no | no |
| A5 | 1 | Waiting time per title | yes: two columns on `software_compliance_status` | no |
| A6 | 1 | The titles of a Remediate order | yes: one column on `software_remediation_requests` | no |
| A7 | 1 | Approve without list creation, link or change to a required rule; page status with wider rules; "Remove" | no | yes: which checks an Approve runs |
| A8 | 1 | The facts for the question of 4.2; managed software left alone | no | no |
| A9 | 1 | Deny as one unit, with the questions and the refusals | no | yes: which checks a Deny runs |
| W1 to W3 | 1 | The policy page keeps the arrays; Remediate sends its titles; the page's answers and questions | no | no |
| A10 | 2 | Approve, Deny, bulk and "all matching" fill the arrays | no | yes: a Deny can arm a removal on an allowlist |
| A11 | 2 | "Keep removing" in organizations with an allowlist. Refused where turning enforcement on would also start installs or remove any other title. Refused altogether until this wave | no | yes: same permission and sign-in step as on a blocklist |
| W4, W5 | 2 | Both lists in the policy editor, texts, user documentation, release notes | no | no |

**Settings home:** Software policies, per organization, as today. No new setting, no second place to edit one, and no deployment variable.

**Not in this change:** how policies at different levels combine, alerts for software findings, version-specific answers from the inventory, exact "no vendor" rules, and audit policies.
