# Handoff: release note lines for merged changes without a line

Product: `RELEASE-NOTE-LINES.md` on this branch, from `bf92d16907`. No pull request, no code change. `docs/release-notes/next-release-draft.md` is not changed.

## How it was made

Sources: the squashed commits of `v0.133.0..bf92d16907`, code and docs at `bf92d16907`, and the draft. The body of the v0.133.0 release was read for its style only. No issues and no pull request pages were read.

Subagents read 252 of the 285 commits and checked them against the code. The other 33 (AI, viewer, remote desktop) were read in the main session: the summary part of each commit message, with checks in the code only for switches, defaults and labels. All text was written in the main session.

## Result of the check script

| Check | Result |
|---|---|
| Numbers from the brief that occur in the file | 285 of 285, none missing |
| Numbers in the file that are not in the range | 0 (291 distinct numbers) |
| Numbers in the range but not in the list of 285 | 6: #14051, #14584, #14630, #14632, #14871, #14944. Each is the pull request of a migration |
| New migration files named exactly once under "Migrations" | 22 of 22, no unknown file names |
| Words the brief forbids | 0 |
| Bold and quoted labels against `apps/web/src/locales/en` and the viewer texts | all found, except section words, names from code ("Default Allowlist"), the docs page title "Command reconcile", and labels removed since v0.133.0 ("Use the classic list", "Coverage scope") |

A label that is found exists somewhere in the English texts. The script does not prove that it is on the page the line names.

## Not verified

Nothing was run: no tests, no stack, no browser, no device. Every statement comes from commits and code.

## Lines to look at again

1. **Hourly policy automations and the 60-minute quiet period** (#14451). That an hourly run can fall inside the period is read from the code, not seen in a run.
2. **Holding a version refuses all versions of that package** (#14602). The code refuses the package for every agent below `PATCH_OUTCOME_MIN_AGENT_VERSION`, which is `999.0.0`. The message tells people to update the agent, which does not help yet.
3. **`patch.installed` and `patch.failed`** (#14593). A search of v0.133.0 found no code that sends them, so the note says that they start now.
4. **Redis data loss** (#13794). A later change in the range (#14281) adds a helper that restores lost recurring jobs, but no job uses it at `bf92d16907`. The note therefore says to restart.
5. **Uninstalls stuck as queued before the upgrade** (#14700). No automatic repair was found in the code. The file does not mention it.
6. **Existing antivirus monitors** (#14485). "Edit and save to get the new text" is read from the code.
7. **Lock** (#14391, #14443). The commits record a lab run on Windows 11 only. Checks of disconnected sessions and of a host with two users are still owed.
8. **Resolved template of a notification channel** (#14433). It is stored, but no notification is sent when an alert resolves. The file does not mention it.
9. **Capture handle and Linux helper start** (#14730, #13691). Their commits say that the final build was not tested on a real device for these points.

## Documentation that does not match the code

- `features/devices.mdx` still describes a VPN filter that the new Devices list does not have.
- `features/reports.mdx` still says that deleting a device group gives no warning.
- `agents/helper` and `agents/commands` still describe the manual step to enable the Linux helper.
- No public page describes the setup with several API processes.
- `deploy/upgrades` says that logs are "shipped again" with Alloy. v0.133.0 had already dropped the health check in question, so the note does not say it.

## Decisions for the owner

1. **Default quiet period of 60 minutes for existing automations.** Ship as it is with the note, or change the default for existing items to 0 before the tag?
2. **Switches marked "not available yet".** `COMMAND_RECONCILE`, `BACKUP_PROGRESSIVE_SEEDING` and `BREEZE_BROWSER_DESKTOP_ENABLED` can be switched on, so each has a short line with "off by default and not recommended yet". Keep these lines or drop them?
3. **Empty "Missing apps" tab.** It is visible to everybody and stays empty. Keep the line that explains it, or hide the tab for this release?
4. **Hold a version.** Announce it in the Summary although it stops the whole package for now?
5. **Several API processes.** Announce as Beta now, or wait for a public documentation page?
6. **Agent version.** The section is called "Agent 0.134.0" as asked. In the code only Lock names that version. Change the heading if the tag differs.
7. **Overlap with the draft.** When both files are merged, put these together: site policies (#14546 with #14513 in the draft), VM guests (#14461 with #14585), patch advisories (#14631 with #14135 and #14137), the holding area (#14798 with the draft's entry), and the four migrations that both files describe.

## Session notes

- One subagent stopped at a permission prompt that nobody answered. It was stopped, and its 33 commits were read in the main session.
- No write to GitHub was tried except the push of this branch. No calls were refused.
