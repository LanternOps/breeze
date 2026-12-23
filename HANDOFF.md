# Handoff, round 3: device lists on the shared filter bar (#14887)

- **PR:** 15084, https://github.com/LanternOps/breeze/pull/15084, tip `c3ff031fd2`, open, not merged.
- Rounds 1 and 2 are in `HANDOFF.md` on `handoff/cloud-14887-device-bar` and `handoff/cloud-14887-device-bar-r2`. This file holds what is new.

## Release note

On a phone, device list filters open from one Filters button.

## The five points

Paths are under `apps/web/src/components/`. "List test" is `devices/list/DeviceListView.filterBar.test.tsx`, which uses the real `DeviceListView`. "Editor test" is the new `devices/filterEditors.drawing.test.tsx`.

| # | Now | Test |
|---|---|---|
| 1 | The effect in `devices/FilterValueEditor.tsx` is gone. An operator the field does not take is shown as stored, in the pickers, the plain list, and `filters/OperatorSelector.tsx`. | List test, "opening Advanced changes nothing": your three cases, each asserting no list request and the same address. Editor test: 19 stored conditions |
| 2 | See "Lists with a blank item" below. | `lib/filterConditionCompleteness.test.ts`, with and without the field; two list cases |
| 3 | "All" is drawn only where the field's operators contain it, or where it is what is stored. | Editor test |
| 4 | The draft test also asserts that the chip is gone. | List test: 4 cases fail with the guard taken out |
| 5 | A quick filter keeps a blank on the field it only requires. A click on the chip's own field still replaces a blank there. | `shared/filter/filterGroup.test.ts` |

The third case of point 1 starts from a link with `software.notInstalled hasAll [Chrome]` instead of the clicks, because "All" can no longer be clicked there.

## Every editor and picker: does drawing it change the filter?

Read for an effect or a first render that calls `onChange`. The only one was the effect in `FilterValueEditor`.

| Part | Effects | Writes when drawn |
|---|---|---|
| `devices/FilterValueEditor.tsx`: site, group and organization picker, software picker, plain operator list | none now | No (did) |
| `filters/ConditionRow.tsx` | none | No. Choosing another field sets operator and value |
| `filters/OperatorSelector.tsx`, `filters/ValueInput.tsx` with its list, range, duration and version inputs | none | No. Leaving the list input adds what was typed: a person's action |
| `filters/FieldSelector.tsx` | focus | No |
| `shared/filter/ConditionEditor.tsx` | none | No |
| `shared/filter/ActiveChips.tsx` | focus and position | No |
| `shared/filter/AdvancedFilter.tsx` | takes over a filter changed from outside | No |
| `shared/filter/SearchBox.tsx` | takes over a search changed from outside, stops its timer | No |
| `devices/DeviceGroupMenu.tsx` | focus, closes an outdated confirmation | No |
| `devices/useDeviceGroupMenuState.ts` | applies the default group once | **Yes, by design:** the person's own default, only when there is no filter and none that cannot be read |

`FilterValueEditor` has one product caller, `devices/DeviceFilterToolbar.tsx`; the others are tests.

## Lists with a blank item

Read from `apps/api/src/services/filterEngine.ts`.

| List | Has a value | Why |
|---|---|---|
| Only blanks, any operator | No | |
| `in`, `hasAny` with a blank beside others | No | Adds rows whose value is empty |
| `notContains` with a blank | No | Read as one text, `web,`, so it excludes less |
| Missing Software `contains`, `equals`, `hasAll` with a blank | No | The negation of a narrower match |
| Yes/no field, a "no" and a blank | No | A list of several is read as yes |
| Yes/no field, a "yes" and a blank | Yes | Read as yes |
| `contains`, `startsWith`, `endsWith`, `notIn`, `hasAll` with a blank beside others | Yes | The blank only narrows |
| Missing Software `in`, `hasAny` with a blank beside others | Yes | The blank only narrows |
| Device group, a blank beside others | Yes | The engine drops the blank. The device list itself refuses the request, as before |

Other users of the function: the group dialog, script and automation targets, flow templates and the previews. A group whose rule is not touched still saves. New there: a rule edited while it holds one of the "No" lists must be completed first.

## Seen red

- 40 tests before the first fix.
- 9 tests for the reviewer's findings, 1 for removing the name of a text match, 4 for `in` and `hasAny` with a blank.
- Point 4 by taking the guard out: 4 fail. Point 1 by putting the old editor back: the 3 list cases fail.
- The row and chip editor cases of the table test passed from the start. They are a guard, and the file says so.

## Checks

| Check | On | Result |
|---|---|---|
| Device, filter, list, patch, security, OneDrive, remote launcher, admin, fleet, software, organization, guard, locale and keyboard suites | `56fc1c839b`, one type annotation before the tip | 10,817 passed, 1 todo, 0 failed (659 files) |
| Filter suites | tip | 525 passed, 0 failed (27 files) |
| Web typecheck | tip | clean |
| `pnpm pre-pr` | tip | 58 passed, **1 failed**: the API typecheck ran out of memory and gave no result. Left to CI |
| API contract tests and `aiToolsDocs` | `39c8588884`; no API file changed after it | 9511 passed, 3 skipped, 0 failed (285 files) |

- `56fc1c839b` was pushed with a type error in `filters/ValueInput.tsx`. The next commit fixes it.
- `main` is merged in, including the software wizard, policy and hardening, and security page changes. It moved again after that, without conflicts; that part is not merged.

## Review

One in-session reviewer subagent, by reading only, on the first round 3 commit. 0 high, 2 medium, 6 low. The later commits were not reviewed.

- **Fixed:** a blank sent along with a pick; a program picked in place of a text match kept the old text; yes/no lists with a "no" and a blank; an unsuitable value kept when the operator changes; a no-value operator shown as "Any"; comments.
- **Left:** the software rules compare the exact catalog field name, and no page renames these fields; the guard cases named above.

## Refused calls

None.

## Not verified

- Round 3 in a browser: tests only.
- A real API or database, the Playwright E2E suite, the full unit and integration suites.
- CI on the PR: not looked at.

## Decisions for the owner

1. `hostname in ["web", ""]` can mean "web, or no value". By the rule in point 2 it now waits, and an edit drops the blank. The operator for a missing value (`isNull`) matches a value that was never set, not an empty text, so no filter asks for an empty text any more. `notIn` and `hasAll` lists keep their blank.
2. `software/titles/StatusFilter.tsx` still replaces the whole filter of the Software titles list, as noted in round 2.

## Private notes

None.
