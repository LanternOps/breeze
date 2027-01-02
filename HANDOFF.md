# Handoff: after a part was refused, a person sees which and goes on with those

Branch `fix/after-a-part-was-refused`, from `origin/fix/shared-parts-joined-66`. No pull request is open. Web only: no route, no migration, no setting.

| # | Point | Result |
|---|---|---|
| 1 | Software wizard: "Next" seems to do nothing | **Fixed now.** The reason stands in the bar with "Next", linked by `aria-describedby`; over 500 it gives the limit |
| 2 | Software for all customers: a group of 5,000 can be ticked | **Fixed now under the choice. At the group itself: left**, because `W/filters/DeviceTargetSelector.tsx` is not ours; the lines are below |
| 3 | After a part was refused, nobody sees which devices | **Fixed now** for the bulk commands and "Move to site" |
| 4 | The answer of a script run hides the refused devices | **Fixed now** |
| 5 | Every line of the menu repeats the same reason | **Fixed now.** The menu is drawn in `W/shared/list/BulkBar.tsx` and `W/shared/ActionMenu.tsx`, not in `W/devices/list/**` |
| 6 | The device list stays grey for ever | **Fixed now** |

All six points still stood in the state the work started from.

## Measured before and after

Built pages with the answers of the large company, 1280 x 800 and 360 x 740. "Before" is a build of the starting branch. English and German gave the same result except where both are given.

| # | What | Width | Before | After |
|---|---|---|---|---|
| 1 | 2 devices ticked, "Next" pressed: where the reason is | 1280 | 3,232 px down, out of view | in view, linked to "Next" |
| 1 | same | 360 | in view, not linked | in view, linked |
| 1 | all 640 matching, "Next" pressed | 1280 | 3,256 px down; "Choose Add to deployment" (which is off) | in view: "Add to deployment takes up to 500; 640 are eligible. Narrow the filter." |
| 1 | same | 360 | in view, but the same useless advice | in view, the limit |
| 2 | a group over the limit ticked | 1280, 360 | nothing said | in view, above "Next": "The chosen groups hold 5,000 devices together; one request reaches at most 500. …" |
| 3 | Reboot of 200, 20 refused: what stays selected | 1280, 360 | "All 200 matching selected" | "20 selected", the refused ones |
| 3 | the message | 1280, 360 | counts for each reason | names and "and 5 more" for each reason, then "The 20 that failed are still selected." |
| 3 | buttons of the bar under the message | 1280 | 0 | 0 (German: the message reaches 20 px into the height of the bar, beside the buttons) |
| 3 | same | 360 | 5 | 0; the message ends 8 px above the bar |
| 3 | top edge of the message, screen 740 high | 360 | en 510, de 430 | en 217, de 9 |
| 3 | Move of 30 devices, 3 refused | 1280, 360 | nothing selected, focus lost to the page | "3 selected", focus on the bar, no button covered |
| 4 | Run on 40 devices, 4 refused: height of the answer | 1280 | 1,508 px, refused between the others | en 300, de 364 px, refused first |
| 4 | same | 360 | 1,524 px | en 490, de 554 px |
| 4 | "Run on the 4 refused devices again" | 1280, 360 | not there | exactly 4 ticked, focus on "Devices" |
| 5 | all 5,000 selected, menu: how often the limit of 500 is said | 1280, 360 | 8 times | once; all 8 lines it holds for are linked to it |
| 5 | height of the content of the menu | 1280, 360 | en 824, de 904 px | en 617, de 697 px |
| 6 | `/orgs/sites` never answers, looked at after 41 s | 1280, 360 | still grey, no row | 100 rows and "These filter choices could not be loaded: sites. Retry" |
| 6 | the same with `/orgs`, `/device-groups?ownerScope=all` | 1280, en | still grey after 42 s | rows and the same notice |
| 6 | `/agent-versions/effective` never answers | 1280, en | still grey after 42 s | rows without waiting for the 30 s limit |

Both numbers in point 2 come from a made-up answer of the preview route. Point 4 ran with devices of one customer; the customer in the name is covered by a test only.

## Deviations

- **Point 2** asks the preview route that the review uses, 300 ms after the last change of the choice. The sizes shown at the groups cannot be added up: a device of two groups would count twice. When that read fails, nothing is said here and the review says it as before.
- **Point 3, fewer than three names.** With three reasons and customer names, three names for each made the message higher than a phone in German (its top was 51 px above the screen). When all names together are longer than 240 characters, each reason names two, or one. Short names keep three.
- **Point 3, why the message covered the bar.** The list's spacing lifted the docked bar 12 px off the lower edge, so the message did not recognise it as docked. One class in `W/shared/list/BulkBar.tsx` puts it at the edge; this holds for every list with that bar.
- **Point 3, "all matching".** The refused rows are read again to be ticked; the message waits for that, at most 4 s. If it fails, or the filter, the address or the organization changed meanwhile, the selection stays as it is and the message does not claim otherwise.
- **Point 3, "Move to site".** A device refused because its site had changed is moved from the site the server named on the next try; otherwise it would be refused the same way again.
- **Point 3, not touched:** maintenance on and off, wake, restore, and remove. They keep their messages and selection.
- **Point 4.** The button leaves out devices that the choice cannot offer (removed, no longer found, no access, script of another organization) and counts only the others; without any there is no button. All refused ones are still listed.
- **Point 5.** In the real case the lines do not all have the same reason (Wake counts other devices, some need at least one). So the reason most lines share is said once, and a line with its own reason keeps it. The note says which lines it means. A single action in the bar itself shows its reason as before.
- **Commits.** One for each point, then five small ones: two from the measurement, one that shortens the names, one with the findings of the review, one for a type.

## Checks

All on the final state of the branch:

| Check | Result |
|---|---|
| Web tests of the changed folders (`components/devices`, `scripts`, `software`, `shared`, and `services`, `lib`, `hooks`) | 1,224 of 1,224 files, 20,765 tests passed, 1 todo |
| Every other web test that reads the source from disk, and the language tests | 142 of 142 files, 2,964 tests passed |
| `npx astro check` | 7,454 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 79 passed, 1 failed: the Go linter, because a system header (`pcap.h`) was missing. With the header installed, the same linter command gives 0 issues. No Go file is changed here. The whole command was not run again |
| Review | one reviewer, eight findings. Six fixed. Left: a Spanish verb form that the same file also uses, and a class test whose effect was measured in the browser |

That is 1,366 of the 3,879 test files of `apps/web`; the others were not run.

Not run: API, contract and integration tests (nothing outside `apps/web` is changed). Nothing was tried against a real API.

## Seen red

- Point 1: 2 tests. Point 2: the wizard's test without the sentence mounted. Point 3: 4 of 6 tests of the page with the old page and service (the other 2 hold what stays as it was). Point 4: all 4. Point 5: 3 of 4 (the fourth holds that a single line keeps its reason). Point 6: 4.
- The bar at the lower edge: 1. Fewer long names: red while each reason was counted alone. Findings of the review: 5.

## To look at in a browser

1. **Real refusals of a command.** Several online devices and one that has since been removed or whose agent is too old. Devices, tick all, "Reboot": only the refused one stays ticked, and the message names it.
2. **The same with "Select all N matching"** (more than 200 devices that match, some refused). How long the message takes; whether exactly the refused ones are ticked, also those on later pages.
3. **Move to site after a conflict.** One organization, two sites; move a device in a second window, then move it with others in the first. It stays ticked; a second "Move to site" works.
4. **A script run over two customers**, one device in maintenance. Each name carries its customer; "Run on the refused device again" goes back with that one ticked.
5. **Software for all customers**, partner-wide groups with more than 500 devices together. The sentence appears under the groups and goes when one is unticked.
6. **Screen reader** in the menu with 5,000 devices selected: each greyed line reads the note at the top.
7. **A phone less than 700 px high, in German**, with three reasons for refusal: see the lines for `Toast.tsx` below.

## Decisions for the owner

1. **Should maintenance, wake, restore and remove also leave the refused devices selected?** Recommended: yes, in a change of its own; `useRefusedTicks` can be used for it.
2. **A long message on a very low phone.** Recommended: take the lines for `Toast.tsx` below, so that it scrolls and its first line is never off the screen.

## Lines for files of others

**`W/filters/DeviceTargetSelector.tsx`** (point 2, "at the group"). In the props type, after `executionTarget?: boolean;`, and in the destructured props:

```tsx
  /** The most devices one run takes: a group with more says so. */
  maxDevices?: number;
```

After the `<span>` with `filters.targets.deviceCount`:

```tsx
{maxDevices !== undefined && (group.deviceCount ?? 0) > maxDevices && (
  <span className="mt-1 block text-xs text-destructive" data-testid={`group-over-limit-${group.id}`}>
    {t('filters.targets.groupOverLimit', { max: formatNumber(maxDevices) })}
  </span>
)}
```

with `import { formatNumber } from '@/lib/i18n/format';`. In `W/software/DeploymentWizard.tsx`, at the selector with `groupOwnerScope="partner"`: `maxDevices={MAX_FLEET_DEPLOYMENT_DEVICES}`. New key `filters.targets.groupOverLimit` beside `deviceCount`:

| Language | Text |
|---|---|
| en | More than the {{max}} devices one request reaches |
| de-DE | Mehr als die {{max}} Geräte, die eine Anfrage erreicht |
| es-419 | Más de los {{max}} dispositivos que alcanza una solicitud |
| fr-CA, fr-FR | Plus que les {{max}} appareils qu'une demande peut atteindre |
| it-IT | Più dei {{max}} dispositivi raggiunti da una richiesta |
| pt-BR | Mais do que os {{max}} dispositivos que uma solicitação alcança |
| tr-TR | Bir isteğin ulaştığı {{max}} cihazdan fazla |

**`W/shared/Toast.tsx`** (a single message higher than the room above the bar). In the stack's `className`, in place of `toasts.length > 4 ? …`:

```tsx
${toasts.length > 4 ? 'max-h-[calc(100dvh-8rem)] overflow-y-auto' : phonePlace && phonePlace.bottom !== 'auto' ? 'overflow-y-auto' : ''}
```

and in `style`:

```tsx
maxHeight: phonePlace && phonePlace.bottom !== 'auto' ? `min(100dvh - 8rem, 100dvh - ${phonePlace.bottom} - 1rem)` : undefined,
```

These lines were not tried.

**`D/features/devices.mdx`**, at the end of "Bulk power and lock actions":

> When some devices refuse a command, exactly those stay selected, so you can go on with them. The message names up to three devices for each reason and counts the rest.

In "Moving devices to another site", after "names any that did not (… reported as a conflict)":

> The devices that were not moved stay selected.

**`D/features/scripts.mdx`**, before "When the server does not answer":

> ### When some devices refuse a run
>
> The **Execute Script** dialog lists the refused devices first, each with its reason, and the queued ones as one line that you can open. **Run on the N refused devices again** goes back to the choice with those devices ticked. Devices that can no longer be chosen, such as removed ones, are left out.

**`D/features/software-inventory.mdx`**, at the bullet "At most 500 devices per request":

> The wizard says so under the groups as soon as the chosen ones hold more.

## Release note

After a bulk command, a move to another site or a script run that only some devices accepted, Breeze now names the refused devices and lets you go on with just those. The software wizard says beside **Next** why it does not go on, and warns as soon as the chosen groups hold too many devices. The device list no longer stays grey when one of its side reads does not answer.

## Pull request text

**fix(web): after a part was refused, show which devices and go on with those**

Refs #14905

When an action on many devices was refused by some of them, the page gave only numbers and kept everything selected. A second press then asked all devices again, also those that had already accepted.

- **Bulk commands and Move to site:** exactly the refused devices stay selected. The message names up to three for each reason (fewer when the names are long) and says that they are still selected. On a phone it stands above the bar with the actions, no longer over it.
- **Script run:** the refused devices come first, each with its reason; the queued ones are one line that opens. "Run on the N refused devices again" goes back to the choice with those. With more than one customer, each device is named with its own.
- **Bulk menu:** a limit that several actions share is said once at the top and linked to each line for a screen reader.
- **Software wizard:** the reason why "Next" does not go on stands beside it. In a deployment for all customers, a sentence under the groups says when they hold more than 500 devices together.
- **Device list:** each side read has a time limit, so the list shows its rows and a "Retry" in place of staying grey.

No API change, no migration, no setting. New words are in all 8 languages.

**Checked:** the web tests of every changed folder and every web test that reads the source, `astro check` and `pnpm pre-pr`. Each point was measured before and after in a browser with made-up answers, at 360 and 1280 px, in English and German. Not tried against a real API.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuuLgTa8Mf25SZ6Rpkb
