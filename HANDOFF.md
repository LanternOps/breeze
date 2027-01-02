| Point | Result |
|---|---|
| ST1: one tool with a long name, and a tool source never gets any tool | **fixed now** |
| ST9: AI for Office on a phone, tabs | **was fixed already**: `AiForOfficePage.tsx` uses the shared `OverflowTabs` with `mobileMode="scroll"` (commit `8d85a81f23`) |
| ST9: AI for Office on a phone, steps of the set-up | **fixed now** |
| ST21: the provider's switch is reported as a missing server setting | **fixed now** |
| ST26: AI for Office, Usage, on a phone | **fixed now** |
| WB9 (added later): switching the organization closes the open tab | **fixed now** for `/ai-for-office`. `SignedAgreementsPage.tsx` was not part of this package |
| WB18 (added later): the tabs at 360 and 390 | **was fixed already**, the same strip as in ST9 |

Branch: `fix/office-setup-and-tool-sources-after-the-walk`, from `origin/fix/shared-parts-joined-44`. One commit for each point that was fixed, and one for the review. No migration, no pull request.

## Deviations

1. **ST1, what is measured.** Only the full name `<slug>__<name>` is compared with 64. It is always longer than the name, so this covers both columns.
2. **ST1, stored tools go on.** The tried line would also have skipped a tool that is stored already. An organization merge can lengthen a slug and leaves such rows, turned off. They are still refreshed. Found in the review.
3. **ST1, other texts with a limit.** `name` and `qualified_name` are the only columns with a limit that the loop writes. The summary has limits of its own, and its cut could fall inside a character of two units (an emoji). Postgres refused that as well (22P02) and the run ended in the same way, so the cut now avoids it.
4. **ST26, the filter.** The choice of the organization was wider than the window at 360 and 375 when a name is long. It now stays inside.
5. **ST26, desktop.** The frame of the table now comes from the shared `ResponsiveTable`: corners of 6 px in place of 8.
6. **ST9, the line between two steps.** As in the tried repair, the second row of steps begins with the short connecting line.
7. **WB9.** The page and the filter of a list are dropped as well as an open session and a policy.
8. **The branch of this file** is replaced with a forced push each time, because it must hold one commit.

## Checks

| Check | Result |
|---|---|
| API: `services/toolSources`, `routes/clientAi`, the discovery worker, three coverage and contract tests that name these files | 42 of 42 files, 769 tests passed |
| API integration, real Postgres 16 and Redis: tool sources, client AI, and every suite that names `clientAi/admin` | 11 of 11 files, 125 tests passed |
| Web: every test that reads files from disk, plus `clientAi`, `locales`, `i18n`, `orgSwitch`, `siteLimitPages` | 250 files: 249 passed, 1 failed (`aiVocabulary.tasks.test.ts`: the new English sentence used the word "operator") |
| Web, after the sentence was changed: the vocabulary tests, `i18n`, `locales`, `clientAi` | 74 of 74 files, 1627 tests passed |
| `npx astro check` | 7216 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 79 of 80 passed. `golangci-lint` failed because the machine had no `pcap.h`; after `libpcap-dev` was installed, the same command, run alone, gave 0 issues. This package changes no Go code |

The 250 files were not all run again after the review commit, which changed six language files, `discovery.ts` and its test. The whole API and web suites were not run.

There is no Docker on the machine, so the integration tests ran against a Postgres and a Redis started by hand with the settings of the test stack.

## Seen red

- **ST1:** unit test and integration test, both with `value too long for type character varying(64)`. With only the first line repaired, the integration test was red again with `22P02 Unicode low surrogate must follow a high surrogate`. The test for a stored tool was red with `updated: 0`.
- **ST9:** no `flex-wrap` on the row of steps.
- **ST21:** no `code` in either answer; the page named `CLIENT_AI_ENTRA_CLIENT_ID` for the partner's switch.
- **ST26:** no card for the organization, no cards for an empty period.
- **WB9:** all six addresses kept nothing (`null`).
- **Not seen red, it only guards:** "a failure of the server is no switch".

## Measured in a browser

The page ran with made-up answers of the API: long names, two organizations, three people. Windows of 360, 375, 390, 768, 1024 and 1280 px (390 only after the changes, and before them for the German steps), English and German, light and dark. Light and dark gave the same numbers. The page itself was never wider than the window.

| What | Before | After |
|---|---|---|
| Strip of tabs at 360 | each tab 46 px high, one line; the strip scrolls (521 px English, 585 German, in 328) | the same |
| Steps of the set-up at 360 | English 369 px in 278, German 453 in 278 (the window scrolls to 477 in 326); all four steps cut | English and German: 278 in 278, two rows, none cut |
| Steps of the set-up at 768 and wider | one row | one row |
| Usage at 360 | table 985 px (German 1023) in 326 | cards, nothing past the edge |
| Usage at 768, 1024 and 1280 | the table scrolls inside its frame with these long names | the same |
| "No usage recorded in this range" at 360 | from 192 to 401 px (German 198 to 516), cut at 343 | from 76 to 285 (German 45 to 315), whole |
| Filter for the organization at 360 | past the edge | inside |
| Partner's switch is off | names `CLIENT_AI_ENTRA_CLIENT_ID` | says that it is off for the partner, and who turns it on |

Organization picked in the switcher, at 1280 px: `#sessions`, `#templates` and `#usage` keep their tab; an open session becomes `#sessions`; a policy becomes `#orgs`.

All views were measured once more after the review commit, with 390 px added: nothing is cut there either, and the page is never wider than the window.

## To look at in a browser

1. **A real tool server.** Data: a tool source whose server offers `get_widget` and a tool with a name of 65 letters. Choose "Look again". `get_widget` arrives, and the long one stands under "Skipped operations" with the reason. Only the database side was tested here, not this page.
2. **The partner's switch on a real server.** Data: a partner with AI for Office off, on a server with the app registration. Open `/ai-for-office`.
3. **The server's setting.** Data: the same without `CLIENT_AI_ENTRA_CLIENT_ID`. The page still names the setting.
4. **Usage on a real phone.** Data: two organizations with usage by several people. Open one with a tap, and check the total.
5. **Usage with a screen reader on a phone.** The button of a card says whether it is open.

## Decisions for the owner

1. **Who reads the sentence about the partner's switch?** People of a customer organization can reach this page too, and may not know who runs the server. Recommendation: keep one sentence for now.
2. **The heading "Skipped operations"** also stands above tools of an MCP server. Recommendation: "Skipped tools and operations", in the package that owns `toolSources/**`.
3. **The other tabs while AI for Office is off.** Usage still says only that the report could not be loaded. Recommendation: one notice above all tabs, as a point of its own.

## Seen on the way, not changed

- A name with a NUL character, or with half a character in its middle, is probably refused by Postgres too and would end the run. Read from the code, not tried.
- A server that lists the same tool twice probably ends the run on the unique index `tool_source_tools_source_name_uq`. Read from the code, not tried.

## Lines for files of others

`apps/docs/src/content/docs/features/tool-sources.mdx`, line 65, in place of the sentence about **Name not usable**:

> - **Name not usable** — the tool's name cannot be addressed as `<slug>__<name>` because it has characters Breeze cannot route. It can never resolve, so it cannot be enabled. A tool whose full name is longer than 64 characters is not in this list: it is named under **Skipped operations**, and the server's other tools arrive as usual.

`apps/docs/src/content/docs/features/ai-for-office.mdx`, after line 21:

> While the entitlement is off, the **Breeze AI for Office** page says that it is turned off for your partner. If the page names `CLIENT_AI_ENTRA_CLIENT_ID` instead, the server has no app registration yet.

`apps/docs/src/content/docs/deploy/environment.mdx`, line 1546, after "until this is set":

> , with the code `client_ai_not_configured`. A partner without the entitlement gets the same `404` with the code `client_ai_partner_not_enabled`

`apps/web/src/components/agreements/SignedAgreementsPage.tsx` (the other half of WB9) still needs its own call of `keepHashAcrossOrgSwitch` that keeps the status only. I did not read that file, so there are no exact lines.

## Release note

- A tool source now takes in all usable tools of a server when one of them has a name that is too long. That one is listed as skipped, with the reason.
- AI for Office says whether it is turned off for your partner or not set up on the server.
- On a phone, the usage of AI for Office is shown as cards, and the steps of the set-up fit the window.
- AI for Office stays on the open tab when you switch to another organization.

## Pull request text

**fix: AI for Office set-up and tool sources after a walk in the browser**

Refs #14905

- **Tool sources:** a tool whose full name (`<slug>__<name>`) is longer than 64 characters no longer ends the discovery. It is left out and listed as skipped with the reason, and the other tools of the server arrive. Stored tools are still refreshed. The summary no longer cuts a name inside a character, which `jsonb` refuses.
- **AI for Office, switched off:** the two 404 answers of `/client-ai/admin/*` keep their status and text and now carry a `code` (`client_ai_not_configured`, `client_ai_partner_not_enabled`). The page has a sentence for each, in all 8 languages. Without a code it says what it said before.
- **AI for Office on a phone:** usage is drawn as cards with the shared `ResponsiveTable`, and the steps of the set-up wrap.
- **AI for Office, another organization:** the open tab stays. An open session, a policy and the filters of a list do not.

No migration. Nothing changes about who may do what.

Tested with unit tests, integration tests against Postgres, and a browser at 360 to 1280 px in English and German, light and dark.
