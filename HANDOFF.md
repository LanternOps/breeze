# Handoff: schedule a script from the run dialog (spec), round 2

**PR:** #15627, https://github.com/LanternOps/breeze/pull/15627 (draft, to `main`, `Refs #14941, #14970`)
**Branch:** `docs/spec-schedule-script` at `ea53ba36b7`
**File:** `docs/superpowers/specs/2026-12-28-schedule-script-from-run-dialog-design.md` (380 lines)

## Summary

- **Stage 1, web only, about 1,900 lines:** **Schedule…** in the run dialogs opens the flow editor filled in. S8 passes.
- **Stage 2, about 2,500 lines:** the "once" trigger and how it ended.
- **Stage 3, about 2,100 lines:** what is scheduled for this script, device or group, with **Stop**.
- The form inside the run dialog (old option B, `POST /flows/publish`) is "later": worth it when people often open the
  editor from **Schedule…** and leave without enabling.
- The choice travels in `sessionStorage` under a short key in the hash, as the software hand-off does, but it is kept
  after reading, so reload, Back and Forward work.

## Round 2

| Point | Result | Section |
|---|---|---|
| Main change: three stages | Taken. Confirmed: the editor saves and opens the enable step in place, and a new flow already has a schedule and a script action. It cannot be opened with values today, and it empties the target when the organization changes, so the hand-off must set both together | 3, 4, 5, 6, 8 |
| 1. Old and new versions | Holds. The lookup gets its own address, `GET /flows/scheduled`: an older API answers 400 instead of other flows, and the answer repeats what was asked. Readers ship one release before the writer (part 1b). What a step back does is written down, also that a cron rule in the same flow stops with it | 5.5, 6.2 |
| 2. "Once" and a changed flow | Holds. Scheduled starts do not pass the version they were read from; manual, webhook and tool starts do. "Once" starts will | 5.2 |
| 3. Finished | Holds, **one part does not:** "refused" cannot be read from the runs, because a refused start leaves no run. It is read from the refusal the flow already stores. The other results come from the runs of that version | 5.3 |
| 4. Listing | Holds, **two parts do not.** (a) `groupConsumers.ts` itself searches the document's text, so only its rule for what may be named is reused, and its flow branch moves to the new condition. (b) "No migration" holds only for a lookup in one organization. For all organizations every published version is read, and an index on the document did not change that. That view is left for later, with a small table | 6.2 |
| 5. Groups | Holds. One preview for both dialogs in stage 1; owner, time zone and numbers per organization are added to its answer in stage 2, because that is a server change. The two limits are compared | 4.4 |
| 6. What a run promises | Holds. One moved device in a fixed list refuses the whole step, and the flow stays on and fails each time. Numbers count sent scripts | 7.1 |
| 7. Who started it | Holds. Dispatch writes the flow run into three columns that exist; the lists look up the name in one read. Runs from before stage 2 keep saying "Flow" | 5.4, 6.1 |
| 8. Order | Holds. Reader before writer, end-to-end test last in each stage. The first version was wrong about `/automations`: it leads to `/flows` when flows are on | 7.2, 8 |

## Owner questions (final list)

| | Question | Recommendation | No answer |
|---|---|---|---|
| 1 | Should the two built-in technician roles be able to schedule? | change no role now | the button stays disabled for them, with the reason |
| 2 | Is the approval in advance ticked for a flow from a run dialog? | no, because it also covers starts by hand; the enable step stays as it is | not ticked |
| 3 | Is stage 1 enough for version 1.0? | yes, with 2 and 3 after it | yes |
| 4 | What do offline devices do by default? | wait in stage 1; skip for a daily rule from stage 2 | the same |
| 5 | Does "Run now" on a "once" flow use up its start? | no, it is an extra run, and the question before it says so | no |
| 6 | What becomes of a "once" flow afterwards? | it stays, with its result | it stays |

Question 1 still matters most: without a role change, technicians of a new installation cannot use the feature.

## Decisions taken without asking

- The brief allows six questions; the new ones made seven. The one about a selection of several organizations is now
  a decision: not possible, because a flow belongs to one organization (section 4.1 and 10).
- Seen with all organizations, the list on a script or a partner-wide group asks for an organization first. The
  alternative is the small table of references now, as a new table with a migration.
- Stage 1 starts at 02:00 each day, as every new flow does, not at a weekly rule.

## Checks

| Check | Result |
|---|---|
| `pnpm pre-pr` on `ea53ba36b7`, after merging `main` | 58 passed, 0 failed, 0 skipped |
| Lookup measured on a local database, 100,000 flows, 180,000 versions, all migrations | done; what each form reads is in section 6.2 |

- `pre-pr` included no typecheck or lint: it selects them by changed package, and none changed.
- API, web, contract and integration suites were not run. They are left to CI. CI results were not read.
- **Seen red:** the first start of the migrations for the measurement stopped, because a setting for the
  local database role was missing; with it they ran through.
- **Refused calls:** none.
- The database for the measurement was temporary and is removed. No stack is running.

## Not verified

- Nothing was run in a browser. Statements about today were read in code at `347c9de17c`.
- The measurement used made-up flows and one lookup at a time. The next-start calculation was not measured.
- That the Devices list can tick devices again from the entry on Back: designed, not tried.
- Line counts per part are estimates.
- This version was not reviewed again; round 1 had one round by an in-session reviewer subagent (13 findings, taken).

## Release note

None now (design only). For stage 1: "Schedule a script from the dialog that runs it: the flow editor opens with the
script and the devices filled in."

## Private notes for the orchestrator

One private note for the orchestrator: `apps/api/src/services/groupConsumers.ts`.
