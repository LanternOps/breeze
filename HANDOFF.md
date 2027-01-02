# The chat, the editors and the panels load when they are opened

Branch `fix/code-loads-when-it-is-needed`, from `origin/fix/shared-parts-joined-60`. No pull request is open.

| Point | Result | In short |
|---|---|---|
| 1. The closed dock loads the chat | fixed now | The chat is loaded with its first look. The reply tool is loaded with the ticket that is carried. |
| 2. The editor's style is on every page | fixed now | Point 1 alone did not do it (built and measured: 127 kB stayed on every page). The style is now a link that is added with the first editor. |
| 3. Links bring their page along | fixed now | `encodeAlertsHash` and the site's software link are in small files of their own. |
| 4. The text editor on the organization record | fixed now | The Trust Center tab is loaded when it is opened. |
| 5. `ProxyConnectPopover` in every row | fixed now | The panel is loaded on the press, beside the read of the asset. |
| 6. A test that keeps it so | fixed now | `L/layouts/everyPageImports.test.ts` |

## Sizes before and after

Measured in the built application with made-up answers, first visit, kB after gzip. "API" is the number of requests to the API until the page is quiet; it moves by one from run to run.

| Page | JS files | JS kB | CSS kB | API |
|---|---|---|---|---|
| `/settings` | 346 → 266 | 1311 → 1134 | 238 → 111 | 21 → 19 |
| `/alerts` | 493 → 441 | 1637 → 1481 | 238 → 111 | 27 → 25/26 |
| `/devices/:id` | 602 → 554 | 2079 → 1920 | 238 → 111 | 45 → 44 |
| `/organizations/:id` | 575 → 527 | 2023 → 1687 | 238 → 111 | 26 → 25/26 |
| `/devices` | 455 → 402 | 1579 → 1420 | 238 → 111 | 32 → 29/30 |
| `/` | 430 → 371 | 1450 → 1287 | 238 → 111 | 36 → 34 |
| `/scripts/new` (has an editor) | 436 → 379 | 2637 → 2527 | 365 → 239 | 21 → 19 |

`/scripts/new` loaded the editor's style twice before: once in the bundle and once as the file that the editor adds by itself.
Measured again after the fixes from the review: the same numbers.

## Deviations from the brief

1. **The reply tool is loaded with the carried ticket, not with its first look.** Its first read is what the number of new replies in the header counts from. Without a carried ticket nothing is loaded. If the load fails, it is tried again when the tool is opened.
2. **Help stays as it is.** It is small, and its documentation already waits for the first look.
3. **The button says "Retry", not "Try again".** That is the word of the shared `ErrorState`.
4. **New small files beside the list "Yours"**: `L/lib/useLoadedCode.ts` (the one way to load a part; used for points 1 and 5), `W/software/softwareLink.ts`, `W/devices/networkDevice/webUi.ts`, `W/organizations/record/OrgTrustTab.tsx`, and two language keys, `stateParts.code.loadFailed` and `loadFailedHint`, in `common.json` of all 8 languages. None of the words equals the English, so `translationCoverage.test.ts` needs no new count.
5. **The dock does three things for the chat until the chat is loaded**, since the closed chat did them on every page: it hears Ctrl/Cmd+Shift+A, it looks again at a waiting approval when the person comes back to the window (the Wisp pages draw that card without the chat), and it keeps the place of the focus for a question from a page.
6. **One rare case is different.** If a Wisp thread ends before the chat was ever opened on that page, the chat no longer knows that it ended, and the answer of the server alone decides whether the Wisp tab is offered. The memory of it is in `W/ai/**`, which was not to be changed.

## Does a saved read leave an old answer?

- **1:** No read was moved or kept. The chat reads when it is opened, as before (conversation, models, connections); a change of the organization and "Retry" are handled in the chat as before. After a failed load nothing is kept: a new look or "Retry" loads again. Checked with the existing tests of the dock and of a running answer, and in the browser.
- **2, 3, 6:** No read is concerned.
- **4:** The tab reads when it is opened, as before; only its code comes later.
- **5:** Each press reads the asset anew, as before. Only the code of the panel stays.

## Checks

| Check | Result |
|---|---|
| Web tests: every folder that was changed (`alerts`, `software`, `layout`, `layouts`, `devices/networkDevice`, `organizations`, `lib`) and each of the 249 test files that read the source from disk | 881 of the 3815 web test files ran, 881 passed: 15003 tests passed, 1 todo |
| `npx astro check` in `apps/web` | 7351 files, 0 errors. The first run found 1 error, in `OrgTrustTab.test.tsx`; it is corrected, and the type check in `pnpm pre-pr` ran again |
| `pnpm pre-pr` | 82 passed, 0 failed, 0 skipped. The Go lint first failed because the machine had no libpcap headers; they were installed. No Go file was changed |
| Production build | OK |
| "No page is wider than a phone" (`playwright.narrow-windows.config.ts`) against that build | 144 of 144 passed |
| Own browser checks and size measurements against that build (not committed) | 16 of 16 passed |

No file of the API was changed, so no API, contract or integration test of the API was run.

### Seen red first, for the right reason

- `DockShell.loading.test.tsx`: the closed dock loaded both tools at import; the shortcut did not open the dock without the chat. After the review: a waiting approval was not checked when the person came back; a question from a page left its request for the focus behind; a reply tool that did not arrive stayed away.
- `everyPageImports.test.ts`: `Sidebar`, `Header`, `GlobalShortcuts` and the four link files reached the alert filter; `siteLinks.ts` reached `softwareDeviceList.tsx`; the row reached `ProxyConnectPopover`; the organization record reached the text editor. `DockShell` reached the chat and the editor's style until point 1 and 2.
- `monacoEditorCss.test.ts`: the style came with the module, was not a link, and did not survive a page change.
- **Not seen red by themselves:** `NetworkAssetWebUiButton.loading.test.tsx` and `OrgTrustTab.test.tsx`. They were written after the code; that the code is loaded late was seen red in `everyPageImports.test.ts`.

### Looked at in Chromium, built application, made-up answers

- Closed dock: no request for the chat. Opened with the header button, the shortcut and from the search: the focus is in the field. Close gives the focus back to the button. The draft is there after closing and reopening, after a page change and after going back; the chat was loaded once.
- Open dock over a page change: in every frame that was drawn it was in the page, open, with the chat visible, and it was the same element.
- The file of the chat answers 404: the dock names the problem and offers "Retry", also at 360 px; Chromium asks for the file again, and the focus is in the field afterwards.
- A person who goes on while the chat loads keeps the focus.
- Editor on `/scripts/new`, at first, after a page change and after going back: the gutter, the lines and the text stand where they belong, and the style was not read again.
- Trust Center tab: its code and the text editor come with the tab; the focus stays on the button "More", where it was pressed.
- Web page of a network device: nothing is loaded for the row; during the load the button keeps the focus and has `aria-busy`; then the panel opens with the focus on its first field, as today.

### Review

One reviewer read the finished difference, one round. Fixed: the waiting approval on the Wisp pages (the one real regression), the late focus, the reply tool that did not arrive, and two gaps in the guard (it now reads the files with the TypeScript parser, and has a check for the pattern of the editor's style). Left: the rare case under deviation 6, and the lines for files of others below.

## To look at in a browser

1. **Firefox and Safari: "Retry" after a failed load.** Needs: any user with Breeze AI. Block the address of `AiChatSidebar.*.js` in the network tools, open Breeze AI, allow it again, press "Retry". A browser may keep the failure; then only a reload of the page helps, which the message says. Only Chromium was tested.
2. **A running answer goes on while the dock is closed.** Needs: a live model. Ask a long question, close the dock during the answer, open it again: the answer has gone on. (Tested only in jsdom; the answer lives in the store, which was not changed.)
3. **A waiting approval on `/wisp` after coming back to the window.** Needs: a live model and an action that waits for approval. Do not open the dock. Let the card stand, cut the connection, decide the action in a second window, come back: the card shows the decision.
4. **"Talk to Wisp" from a concern on a slow connection.** Needs: an open concern. The dock opens and waits; the focus is in the field when the chat is there. Click into another field while it loads: the focus stays there.
5. **Carry a ticket.** Needs: a ticket with a device. Open the ticket, go to the device: the number of new replies in the header counts as before, and the reply tool is there at once.
6. **Screen reader on the button for a web page of a network device.** Needs: an approved network device with a web page and an online agent. On a slow connection the button says that it is busy, then the panel takes the focus.

## Decisions for the owner

1. **Should the dock offer "Reload page" beside "Retry" after a second failure?** Recommendation: no, not now. The message already says it, and a reload can cost a draft on the page.
2. **The next large part on every page is the file with the English words: 748 kB after gzip of the 1134 kB of JS that `/settings` still loads.** Should it be split? It holds the English words of every part of the application. Recommendation: load the words of a part with that part, as work of its own.

## Lines for files of others

- `apps/web/vitest.config.ts`: remove the alias `'monaco-editor/min/vs/editor/editor.main.css': monacoEditorMainCss,`, the lines `const require = …`, `const monacoRoot = …`, `const monacoEditorMainCss = …`, the imports of `createRequire` and `path`, and the comment above them. Nothing imports that file any more; the alias in `astro.config.mjs` is already gone.
- `W/scripts/ScriptForm.test.tsx`, the comment "Build-mechanism guard" and the title after it. New comment: "The style of the editor has to survive a page change (#1186). `lib/monacoLoader.ts` adds it as a link and keeps it; this pins ScriptForm to that module, and lib/monacoEditorCss.test.ts pins the link." New title: `gets the style of the editor through lib/monacoLoader (#1186)`.
- `W/ai/AiChatSidebar.tsx` (deviation 6, optional): keep the id of the last ended Wisp thread in `aiStore` in place of `endedGrantIdRef`.
- Documentation: no page under `D/` describes how code is loaded; nothing to change.

## Release note

Pages open faster: Breeze AI, the script editor, the text editor and the panel for a device's web page are now loaded when you open them, not with every page. A page such as Settings loads about 300 kB less. If one of these parts cannot be loaded, Breeze says so and offers to try again.

## Pull request text

perf(web): the chat, the editors and the panels load when they are opened

## Summary

- The closed dock no longer loads the chat. Each tool is loaded when it is first needed; a failed load says so and offers "Retry".
- The style of the script editor (127 kB) is a link that is added with the first editor and kept over page changes, not a part of every page.
- A link to the alerts or to the software of a site no longer brings that page along. The Trust Center tab of an organization and the panel for the web page of a network device are loaded when they are opened.
- A test follows the plain imports from the layout and fails with the chain of files when one of these parts is back on every page.

First visit, kB after gzip, built application:

| Page | JS | CSS |
|---|---|---|
| `/settings` | 1311 → 1134 | 238 → 111 |
| `/alerts` | 1637 → 1481 | 238 → 111 |
| `/devices/:id` | 2079 → 1920 | 238 → 111 |
| `/organizations/:id` | 2023 → 1687 | 238 → 111 |

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the dock on every page (Breeze AI, Help, ticket reply), script editors

## Type of Change

- [x] Other: performance of the web application

## Testing

- [x] Existing tests pass
- [x] Added new tests
- [x] Manual testing: Chromium against the built application: the dock (focus, draft, shortcut, search, page change, failed load), an editor after a page change and after going back, the Trust Center tab, the panel of a network device

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] UI coherence: no new page, list, table, filter, tab strip or overlay; the waiting and the failed state are the shared `LoadingState` and `ErrorState`; 0 hand-written tables, overlays, tab strips, search boxes and formatters added

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuuJG7WATPRcBvCVnd4

## Round 2

Three commits on `fix/code-loads-when-it-is-needed`, one for each point. No other branch was merged and no pull request is open. The lines above for `apps/web/vitest.config.ts` and `W/scripts/ScriptForm.test.tsx` are applied elsewhere and are not in this branch.

| Point | Result | Seen red first |
|---|---|---|
| 1. The focus goes to the wrong tool | fixed, `fe1b5faae0` | With Help in the dock and the chat closed, a question that the page takes itself moved the focus to the dock |
| 2. The Wisp drawer stays open over the chat | fixed, `af73881427` | With the dock and `WispRailStrip` mounted as two islands, the drawer was still open after the question |
| 3. The guard does not name `TicketReplyTool` | fixed, `cbfc3ff97a` | With a plain import in `DockShell` the guard fails: `components/layout/DockShell -> components/tickets/TicketReplyTool` |

- **1:** The dock asks for the focus only while the chat is open.
- **2:** The request stays in the store when it is made. It is set back when the code of the chat has arrived, before the chat is drawn. The same test checks why that is needed: without it the chat takes the focus from a person who went on (seen red by taking the line out).
- **Left at 2:** the drawer closes on every change of the request, so it also closes at the moment the chat arrives. Someone who opens the drawer again during that load sees it close once more. To avoid it, `WispRailStrip` would have to close only when the number grows.

| Check | Result |
|---|---|
| Web tests of `W/layout`, `W/wisp`, `W/ai`, `L/layouts` | 175 of 175 files passed, 2628 tests |
| `npx astro check` in `apps/web` | 7351 files, 0 errors |
| `pnpm pre-pr` | 82 passed, 0 failed, 0 skipped |

Not done again in this round: the production build, the size measurements and the checks in a browser. To look at in a browser, below 1024 px on a Wisp thread, with the chat not opened since the page was loaded: open "Details", press "Discuss" on a concern; the drawer closes and the focus is in the field of the page, also with Help in the dock.
