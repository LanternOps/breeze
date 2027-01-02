# The organization switcher and the Trust Center after a walk in the browser

Branch `fix/header-and-trust-after-the-walk`, from `origin/fix/shared-parts-joined-44` (`d2e301851f`). No pull request, no migration, no API change.

| Point | Result | Where |
|---|---|---|
| ST4 organization switcher, Enter | fixed now | `layout/OrgSwitcher.tsx` |
| ST14 "choose one to continue" on an organization's settings | fixed now | `layout/ContextScopeLine.tsx` |
| ST16 status of the controls is English | fixed now | `trustCenter/trustCenterPill.ts`, `TrustControlsSection.tsx` |
| ST18 "Publish" of the trust page has no title | fixed now | `trustCenter/TrustPublishDialog.tsx` |
| ST18 "Add source" | left: not part of this package | |
| ST25 focus after "Try again" | fixed now | `trustCenter/TrustCenterTab.tsx` |
| ST26 counter of the introduction | fixed now | `trustCenter/TrustContentSection.tsx`, `TrustTemplateSettings.tsx` |
| ST26 shortcut on the switcher | fixed now for the tooltip of the switcher ("Cmd+O"); the visible "(⌘O)" is in `shared/OrgRequiredState.tsx` and left to its owner, lines below | `layout/OrgSwitcher.tsx` |

One commit for each point, and one for what the review found.

## Deviations

1. **ST4, the mark follows the typing.** With the chosen organization among the matches, the mark and the side panel stayed on it while Enter would have entered the first match. Each typed letter now puts the mark on the first match.
2. **ST4, the second press.** The guard is in the function that switches, so it holds for a click on a row and for the side panel too, not only for Enter. The shortcut can still open the list during a switch.
3. **ST4, input methods.** The Enter that confirms a composed text (Japanese, Chinese, Korean) does not switch, also in Safari.
4. **ST4, focus.** Entering the organization that is shown already closes the list and gives the focus back to the switcher, as Escape does.
5. **ST14, also with an organization chosen.** On a phone the same line named the organization of the switcher above the settings of another one. The line is gone from `/settings/organizations/<id>` altogether; breadcrumb and description name the organization.
6. **ST25, also the second "Try again".** The notice above sections that stay had the same fault. Both use the shared parts now (`ErrorState`, `LoadingState`, `ReadFailed`, `StateRegion`), so their look changes a little: the first failure is the red box of the other pages, and while it tries again the page shows that it loads. The notice has a region of its own; with one region for the whole tab the focus could jump to a section further down that had failed by itself.
7. **ST26, what the server counts.** The limit is 5,000 characters of the text with its markup (`introHtml` in `packages/shared/src/validators/trustCenter.ts`), so the number was right and the words were missing: "234 of 5,000 characters, formatting included". An emptied text is sent as none and counts 0. The partner default (Settings, Partner, Trust Center) had the same counter and got the same line.
8. **French tooltip.** It said "selected organization"; it now says "Sélectionner une organisation".

## Checks

| Check | Result |
|---|---|
| Web tests: `layout`, `trustCenter`, `organizations/record`, `settings/partnerSettings`, `lib/i18n`, and the 226 files that read the source from disk | 365 of 365 files passed (of 3,699 web test files); 7,267 tests passed, 1 todo |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 79 passed, 1 failed: `golangci-lint` |
| Production build of `apps/web` | passed |
| Review by one reviewer, one round | 6 findings: 5 fixed, 1 under "Decisions for the owner" |

`golangci-lint` could not compile the packet capture package, because the header `pcap.h` is missing on the machine. This branch changes no Go file, so CI has to give that answer.

API tests, contract tests and integration tests: none run, because no route, service, schema or shared package changed.

### Seen red first

23 tests, each for the reason of its point:

- ST4: nothing was called after Enter (list, record page, second press, question before typed text is lost); Arrow down stood on "All organizations"; the mark stood on the chosen organization. From the review: key code 229 switched; the focus was on the page after Enter on the chosen organization.
- ST14: the line was there, under "All organizations" and with another organization chosen.
- ST16: "Met" where "Erfüllt" belongs.
- ST18: no heading in the window.
- ST25: the focus was on `body`; no loading state; a second press asked the server again.
- ST26: "9 / 5,000", and "1,234" in German; the emptied texts counted 7; "Cmd+O" on Windows and Linux.

### Seen in a browser

The built application before and after, Chromium, with the made-up answers of `e2e-tests/narrow-windows` and twelve organizations. 360, 768, 1024 and 1280 px, English and German, light and dark: 16 combinations for each page.

| Page | Before | After |
|---|---|---|
| Switcher, "juni" and Enter twice | stays, 16 of 16 | enters the match, 16 of 16 |
| Switcher, "har", Arrow down, Enter | "All organizations", 16 of 16 | enters the match, 16 of 16 |
| Settings of an organization under "All organizations" | "choose one to continue", 16 of 16 | no line |
| The same with another organization chosen, 360 px | names the other organization, 4 of 4 | no line |
| Trust tab in German, status | English, 8 of 8 | German, 8 of 8 |
| Publish window | no heading, 242 px high (302 at 360 px) | heading; 282 px high (342 to 366 at 360 px); fits |
| Trust tab, "Try again" works | focus on `body` | on the heading "Trust Center" |
| Trust tab, it fails again | focus on the button | on the button |
| Trust tab, notice above the sections | focus on `body` | on the heading of the status card |
| Typed text in the settings, then the switcher and Enter | no switch, no question | asks; Stay keeps text and organization |

Width: nothing is wider than before. Three pages were too wide before and are so still, with these long names: the Trust tab (135 px at 360 px, 10 px at 1280 px in German), the partner's Trust Center settings (110 px at 360 px) and the settings of an organization (21 to 57 px at 360 px). None of the points is about that.

Settings, Partner, Trust Center: "1,307 / 5,000" in both languages before; "1,307 of 5,000 characters, formatting included" and "1.307 von 5.000 Zeichen, Formatierung eingerechnet" after, 16 of 16. In one German cell the words were still English 200 ms after the line appeared, while the language file loaded; with a longer wait they were German.

## To look at in a browser

1. Switcher with the real server: six or more organizations. Type a part of a name, press Enter. The page shows the other organization and one message says so.
2. The same on the page of a device and of a ticket: the record stays.
3. Text typed in the settings of an organization, then the switcher and Enter: the question comes once; Leave switches.
4. Safari with a Japanese input method: the Enter that confirms the text does not switch. Needs an organization with a Japanese name.
5. Trust tab with a screen reader: stop the API, open the tab, start the API, "Try again". It reads the heading "Trust Center". Needs one organization.
6. Publish window with a screen reader: the title is read once. Needs a page that may be published.
7. A Mac: the tooltip of the switcher says "Cmd+O".

## Decisions for the owner

1. **The pointer and Enter.** After typing, moving the pointer over another row moves the mark there, and Enter still enters the first match, as decided. Recommendation: leave it. If Enter followed the mark, a pointer that only rests on the list could choose the organization.
2. **Focus after a switch by keyboard.** After a real switch, or after Stay, the focus is on the page, as it was for a click on a row. Recommendation: a small point of its own that gives it back to the switcher in all cases.
3. **"Try again" inside the sections** (declared controls, subprocessors, FAQ, partner default) is still a button of its own, outside the shared region. Recommendation: the same change, in a later package.

## Lines for files of others

`apps/web/src/components/shared/OrgRequiredState.tsx` (the visible "(⌘O)"), together with the eight language files:

```tsx
import { useEffect, useState } from 'react';
// beside the other state:
const [shortcut, setShortcut] = useState('Ctrl+O');
useEffect(() => {
  if (/mac/i.test(navigator.platform)) setShortcut('⌘O');
}, []);
// in the last paragraph:
{t('layout.orgRequired.moreHint', { shortcut })}
```

`apps/web/src/locales/*/common.json`, `layout.orgRequired.moreHint`: `(⌘O)` becomes `({{shortcut}})`. The two changes belong in one commit.

`apps/web/src/components/layout/Header.tsx:458`: `layout.header.aiTitle` says "⌘⇧A" on every system, the same fault.

`apps/docs/src/content/docs/security/trust-center.mdx:17`, at the end of the line: "The introduction can have up to 5,000 characters; formatting counts towards this limit."

The documentation has no page on the search of the switcher, so nothing there is wrong.

## Release note

- In the organization switcher, type a name and press Enter to go to the first match. Arrow down goes to the match as well.
- The settings of one organization no longer ask you to choose an organization.
- The Trust Center tab shows the status of each control in your language, its publish window has a title, and the counter of the introduction says that formatting counts.

## Pull request text

fix(web): Enter in the organization switcher, and the Trust Center tab after a walk in the browser

Typing a name in the organization switcher and pressing Enter did nothing, and Arrow down led to "All organizations" instead of the match. Both now go to the first match. A record page stays on its record, a switch that would lose typed text asks first, and a second press during a switch does nothing. The tooltip names the shortcut of the system.

The settings of one organization no longer say "choose one to continue", and on a phone no longer name the organization of the switcher.

In the Trust Center tab:

- The status of a control is in the language of the person, with the words of the public page.
- The publish window shows its title.
- After "Try again" the focus goes to the first heading, or back to the button when it fails again. The tab uses the shared parts for failed reads.
- The counter of the introduction says that formatting counts, which is what the server limits, and writes numbers as the language does. The partner default has the same line.

No API change and no migration. Each fix has a test that was red before it. The built application was compared before and after at 360, 768, 1024 and 1280 px, in English and German, light and dark.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuuxUkpbK5Ukx3jh7Yt
