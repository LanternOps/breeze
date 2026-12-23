# Handoff, round 2: act on a device, an alert, a ticket or an old version where it is shown

PR: https://github.com/LanternOps/breeze/pull/15147 (#15147)
Branch: `fix/actions-where-they-stand`, base `main`.

## Points

| Point | State | Notes |
|---|---|---|
| 1. No menu opens by itself after the person went on | done | `devices/nextStep.ts` notes any press, key or focus elsewhere since the press; Escape and leaving the window count too. It does not look at which element has the focus. One menu open at a time, in `ActionMenu`, so everywhere. |
| 2. One name | done | `deviceLabelWithHostname` in rows, ticket panel and line, menus, questions and messages. "Install Homebrew" names the device in 8 languages; the isolation dialog does as well. What is typed to confirm Force reboot stays the hostname. The record page's questions show the fuller name too. |
| 3. The ticket's menu works on the present state | done | Read at each opening, state stays visible. Open questions keep their button off until the state is known and say why when it is not possible. Actions without a question here wait for it. |
| 4. Scripts of the device's organization | done | Corrects the record page too. |
| 5. Removed device on an incident | done, second way | The list route always leaves removed devices out, so it cannot be asked for them. The row keeps the name (if it was read before) and says "Removed, or cannot be shown". Restore and Delete permanently last until the next read only. |
| 6. Older list answer | done | Requests are numbered as they are sent; the later one holds. |
| 7. Attach form after Cancel | done | |
| 8. Tests | done | See below. |

Left out: an incident opened after the removal shows the short id for that device, because no request gives its name.

## Actions by place

| Action | Device list | Record | Ticket | Incident |
|---|---|---|---|---|
| Connect | row, card | header | Remote in | row |
| Choice of tool | "Connect with…" | menu of Connect | in Remote in | – |
| Remote terminal | row menu | Remote tools | Remote tools | Remote tools |
| Run script, Start chat, Reboot, Safe mode, Wake, Deploy software, Maintenance, Move to site, Remove | yes | yes | menu | menu |
| Restore, Delete permanently | yes | yes | menu | menu, until the next read only |
| Shut down, Force reboot, Refresh, Vendor updates, Homebrew, Clear sessions, Restart agent, Move to organization, Remote tools | – | yes | menu | menu |
| Isolate / Release | – | menu | menu | own section |
| Edit details | row menu | menu | – | – |
| Acknowledge / Resolve an alert | – | alert history | both alert lists | – |

## Requests before and after

Bodies did not change. New: `GET /devices/:id` each time the ticket's menu is opened, and after Isolate or Release from a ticket. Changed: the script picker's `GET /scripts` carries the device's `orgId`.

## Seen red

- Points 1 to 7: 27 tests failed before the code was there, 7 more for the review's findings.
- Point 8, and three of the new rules: 20 faults were put in one at a time, and each made at least one test fail: a session started for a device that cannot have one (headless and policy), late acknowledge on the next ticket, one acknowledge paints all, Resolve on suppressed/dismissed, older device answer, gone device keeps menu and Connect, second press replaces the connection, closing a version drops other hash keys, no read on a later opening, no read after Force reboot, none after Isolate, wrong menu name (incident, ticket), failed second read blanks the panel, or says nothing, run's organization not handed on (page, section), menu without any permission, list order ignored, a late choice opens anyway.
- One test of the script outcome failed after merging `main`: `main` had changed code that this branch moved to `useDeviceRecordActions`. The change was carried over.

## Review

By an in-session reviewer subagent, on the new commits only: 4 findings and 3 small ones, none severe. All fixed: isolation did not wait for the present state; a ticket's menu could go without a word; a check could end too early when another read overtook it; an incident row could miss the device's own answer; a waiting action held the menu; two translations; missing tests for these.

## Checks

| Command | Result |
|---|---|
| `src/components/devices` | 381 files, 6121 passed |
| `src/components/remote`, `shared` | 154 files, 2431 passed |
| `src/components/tickets`, `incidents` | 59 files, 1340 passed |
| `src/components/alerts`, `aiAgents`, `agreements` | 94 files, 1468 passed |
| `src/lib`, `src/locales` | 314 files, 5197 passed, 1 todo |
| `eslint src` | clean |
| `astro check` | 0 errors |
| After merging `main` again: guards, i18n, locales, shared, incidents, tickets, alerts, AI, agreements, `devices/Device*`, isolation | 536 files, 9051 passed, 1 todo |
| `cd apps/api && npx vitest run contract` (final state) | 285 files, 9480 passed, 3 skipped |
| `pnpm pre-pr` (complete, after the last code change) | 57 passed, 0 failed |

After `pre-pr` one more commit of `main` was merged; it holds no web file.

Left to CI: the rest of the web suite, the whole API unit suite and the integration shards.

## Not verified

- Nothing was looked at in a browser. Safari's focus behaviour is covered only by a test in which the press gives no focus.
- Translations were not read by native speakers.
- The points of round 1 under this heading stand.

## Refused calls

None.

## Decisions for the owner

No new decision is needed. Chosen here: leaving the window counts as "went on", so the menu is then only ready; and an action that waited is not started when the person went on, with a message.

## Release note

- Connect to a device straight from the device list, and choose the tool with "Connect with…".
- Tickets and incidents offer the device's own actions: reboot, scripts, maintenance and more.
- Acknowledge and resolve alerts from the ticket they belong to.
- Attach a file from an AI run to a ticket by searching for the ticket's number or subject.
- Open older versions of an agreement template to read them.
- A device's menu on a ticket or an incident checks the device's present state before anything is sent.
- Devices with a display name are named with their hostname in every question.
- Run script offers the scripts of the device's own organization, whichever organization is selected in the header.
