# Device groups: find one, open exactly it, see its policies

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Fleet → Device Groups | 5: "View devices" of a group for all customers | fixed | Same condition as the name and the number: offered only where the Devices list shows the same rows as the number. |
| 2 | Fleet → Device Groups | 5: the number on the card | left, needs the API | The number counts every membership; the list behind it leaves removed devices out. |
| 3 | Fleet → Device Groups | 13: search by name | fixed | `SearchBox`, words in the address (`q`). |
| 4 | Fleet → Device Groups | 13: order by name and number of devices | fixed | `ListSortSelect`, order in the address (`sort`). |
| 5 | Fleet → Device Groups | 13: pages | fixed | `ListPager` through `useSortedPages`, `page` and `size` in the address. |
| 6 | Fleet → Device Groups | 13: `#edit=<id>` while the page is open | fixed | Opens that group; an open form with typed text stays. |
| 7 | Delete question of a group | 13: link to another group | fixed | Leads to `#edit=<id>` of exactly that group. |
| 8 | Fleet → Device Groups, card | 14: names all active policies | fixed | Reads the assignments of the group; a failed read says so, with Retry. |
| 9 | Fleet → Device Groups, card | 14: new state at once after applying | fixed | |
| 10 | Apply configuration policy, dialog | 14: picker reads every active policy | fixed | Page by page; a failed read says so, with Retry. |
| 11 | Fleet → Device Groups, dialogs | 14: the word is "configuration policy" | fixed | 8 languages and two docs pages. |

## What was asked and where it stands

Web only, on `fix/device-groups-find-and-open`, made from `fix/shared-parts-joined-15` at `edf514efbf`. Everything that the web can do is done. The number on the card (row 2) needs the API. No pull request was opened.

### Deviations

- **The first of the two commits is titled "WIP".** It was pushed for the review. The pull request title is the one to keep when the branch is squashed.
- **No `ObjectList`.** It was measured first. `renderBody` could draw the cards, but it always draws a column chooser, which means nothing on cards, and it would replace this page's own selection, bulk bar and drag and drop: more than half of the work. So `SearchBox`, `ListSortSelect` and `ListPager`, as the brief allows.
- **The box above the list ticks this page only** once there are several pages ("Select all on this page"). Ticks stay when you turn the page and go when a search or filter hides the group.
- **The session's default branch name was not used**; the brief names the branch.
- **Outside the named files:** `locales/humanizedKeyBaseline.json` lost three entries that are no longer needed (its test asks for that), and two docs pages name the new controls.
- **Added after the review:** changes of a group are offered to people with `devices:write`, and the picker leaves out policies that only the MSP may assign.

## What to look at in a browser

1. Two or more groups: search by name, then reload. The words and the rows stay.
2. Groups with different numbers of devices: sort by "Number of devices" and compare with the cards.
3. More than 10 groups: choose 10 per page, go to page 2, reload. Tick "Select all on this page", turn the page, tick again: the number of ticked groups adds up.
4. A dynamic group B whose rule names group A: press Delete on A, then B in the question. B's form opens; nothing is deleted. Close it: search and order are as before.
5. A group form with typed text, then `#edit=<another id>` put in the address: the text stays.
6. A group with two active policies and an inactive one: the card names the two, each a link.
7. One group with a policy and one without: tick both, apply another active policy. Both cards name it at once.
8. More than 100 active policies: the last one by name is in the picker.
9. A group for all organizations, with one organization selected at the top: no link on name and number, no "View devices". With all organizations: all three are there.
10. A person with `devices:read` only: no Create, Edit, Delete, more actions or dragging; `#edit=<id>` shows the group in the list.
11. A policy name of about 90 characters at a width of 390: nothing goes sideways.

## What next waves must know

- The address keys of this page are `q`, `owner`, `review`, `sort`, `page`, `size`, `edit`, and `#create`. `DashboardGroupsCard.tsx` and `DeviceGroupMenu.tsx` link to the page without naming a group; they can use `/devices/groups#edit=<id>` or `#q=<name>` now.
- Dragging works between groups on the same page of the list. The move menu of a device reaches every group.
- `GroupPolicies` asks once per shown card that has a policy. With the API change below that read can go.
- `e2e-tests/tests/schedule-script.spec.ts` uses the card's checkbox and `groups-run-script`. Both are unchanged, so the spec was not changed. It was not run.

## Missing in the API

- `GET /device-groups` should answer all active policies of a group in place of the first one: `policies: [{ id, name }]`.
- `GET /device-groups` should leave removed devices out of `deviceCount`, as the Devices list does. In `countRows` of `apps/api/src/routes/groups.ts`, both reads: `.innerJoin(devices, eq(deviceGroupMemberships.deviceId, devices.id))` (one has it already) and `.where(and(countScope, ne(devices.status, 'decommissioned')))`. `getDeviceCountForGroup` needs the same.

No shared part is missing for this work. To move the page onto `ObjectList` later, it would need a way to leave out the column chooser when `renderBody` draws cards, for example `columnChooser={false}`.

## Decisions for the owner

1. **First order of the list.** It stays as the server gives it, newest first. *Recommendation:* keep it until somebody asks for name order.
2. **The dialog opened by a link is no step for Back**, like every dialog of this page. *Recommendation:* keep.
3. **Review counts of a reviewed group for all organizations** (`admissions/GroupReviewCounts.tsx`, not in this work) still link to the Devices list while one organization is selected, and an existing test expects that. *Recommendation:* give them the condition of the name and the number in the wave that owns the file.
4. **While a person's permissions are not known yet, the controls are shown** and the server decides, as on the page of a configuration policy. *Recommendation:* keep.

## Release note

On the Device Groups page you can now search groups by name, sort them by name or number of devices, and share a link that opens one exact group. Each group shows all of its active configuration policies, and you can choose among every active policy when you apply one to several groups.

## Pull request text

Title: `fix(web): find a device group, open exactly it, and see its configuration policies`

```markdown
## Summary

- **Find a group.** The Device Groups page has a search by name, an order by name or number of devices, and pages. All of it is in the address, so a reload or a copied link shows the same groups.
- **Open exactly it.** `/devices/groups#edit=<id>` opens that group also while the page is open. The links in the delete question use it. A form with typed text stays as it is.
- **See its policies.** The card of a group names every active configuration policy assigned to it, and a policy applied here is on the card at once. The picker offers every active policy that the person may assign, not the first page only. A read that fails says so and has Retry.
- "View devices" of a group for all organizations is offered only where the Devices list shows the same devices as the number beside it.
- Creating and changing groups is offered to people with `devices:write`. A link to a group shows the others that group in the list.
- The page says "configuration policy" throughout, in all 8 languages.

## Linked Issues

Refs #14905

This is the web part for the Device Groups page. The number of devices on a card needs a change in the API and is not in here.

## Merge Danger

**Door:** two-way

**Blast radius:** the Device Groups page

## Type of Change

- [x] Bug fix

## UI statement (`docs/agents/ui-coherence.md`, section 6)

- Page type: list. It is the existing page of device groups; no page is added.
- Shared parts: `SearchBox`, `ListSortSelect`, `ListPager` (through `useSortedPages`), `NoMatchState`, `ErrorState`, `StateRegion`, `ReadFailed`, `EntityLink`, `Dialog`, `ActionMenu`, `useHashParam`, `useRead`.
- `ObjectList` is not used: it always draws a column chooser, which means nothing on cards, and it would replace the page's own selection, bulk bar and drag and drop.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.
- New nouns: none. "Policy" became "configuration policy", the word the glossary has.

## Testing

- [x] Added new tests
- All tests of `src/components/devices`, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and every web test that reads source from disk: 793 of 793 files, 14133 tests passed, 1 todo.
- `astro check`: 0 errors, 0 warnings.
- `pnpm pre-pr`: 68 passed, 0 failed, 0 skipped
- Browser with prepared answers at 390, 1024 and 1280 pixels: nothing goes sideways, also with a policy name of 90 characters (245 pixels too wide at 390 without the change, 0 with it).

**Not verified**

- No run against a real API or database.
- Playwright specs were not run.
- The whole web suite and the API suites were not run; they are left to CI.
- The translations were not read by native speakers.

Review run: in-session reviewer subagent

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuttMBgN7mzXPne8TsY
```

## Review summary

Review run: in-session reviewer subagent

It found four medium and three low points, all taken up:

1. The picker shows the policies that the person may assign; a person for some sites sees those of their organization.
2. The page offers changes of a group to people with `devices:write`, and a link to a group leads the others to it in the list.
3. A link in the delete question could be pressed while the deletion ran, and replaced its outcome. It is plain text until the answer is there.
4. A long policy name pushed the card sideways. Confirmed in a browser: 245 px at a width of 390 without the change, 0 with it.
5. A policy replaced elsewhere stayed on the card after the list was read again. The card reads again now.
6. A newer read that failed threw away the good answer before it. It is kept now.
7. A failed read of the list after deploying a monitor or applying a policy was silent. It says so now.

It also named three gaps in the tests (older answers, the form of a new group, a failed first read); each has a test now. There was no second review of these fixes.

## Checks

| command | result |
|---|---|
| vitest: all tests of `src/components/devices` (447 files), `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and every web test that reads source from disk, in two parts | 793 of 793 files passed (396 and 397); 14133 tests passed, 1 todo, 0 failed |
| `astro check` in `apps/web` | 0 errors, 0 warnings, 513 hints |
| `pnpm pre-pr` (with lint), after the last code change | 68 passed, 0 failed, 0 skipped |
| Browser (Chromium, dev server, prepared answers) at 390, 1024 and 1280 | nothing goes sideways, no control beyond the edge, no hydration message; search, order, size and a reload of page 2 of 60 groups work; the link in the delete question opens the group it names |
| Search in `apps/docs` and `e2e-tests` for the renamed controls | two docs pages changed, nothing else names them |

### Seen red

- Before the first code: 22 of 25 new tests failed, 3 passed. The tests of the dialog failed at its renamed button, so their deeper reasons were not seen red one by one.
- Before the fixes of the review: 8 of the 12 added tests failed, each for the reason it names. The other 4 cover behaviour that was there already and were never red.

### Refused calls

None.

### Not verified

- No run against a real API or database: the browser check used prepared answers.
- Playwright specs were not run.
- The whole web suite and the whole API suite were not run.
- The translations were not read by native speakers.

### Left to CI

Test API, Integration Tests, the rest of the web suite, E2E, and the agent jobs.

## Pull request

None was opened, as asked.

## Each point

- 5: **open**: "View devices" is done; the number on the card still counts removed devices until the API leaves them out.
- 13: **closed**
- 14: **closed**
