# Scripts after the reviews

Branch `fix/scripts-after-the-reviews`, from `origin/fix/shared-parts-joined-56` (`b897b9acf5`). No pull request is open.

| Point | Result | Where |
|---|---|---|
| 1. Execute on a group that was deleted | fixed now | `84e2bd8e8c`, `ScriptExecutionModal.tsx` (`goneGroupsRefusal`) |
| 2. Variables menu says that it loads | fixed now | `05aaf6b4a1`, `TenantVariableMenu.tsx`, `ScriptVariablePicker.tsx`, `ScriptForm.tsx` |
| 3. Equal group names in "too many devices" | fixed now, in the run window | `8f2b6975d7`, `lib/scriptExecute.ts` (the Device Groups page needs a line from you, see below) |
| 4. Heading "All organizations" | fixed now | `9fe51876e6`, `GroupTargetPicker.tsx` |
| 5. Texts of the script pages, 8 languages | fixed now; some left, with reasons below | `dd438fdd4a`, `b20baf3671` |
| Review, one round | right findings fixed | `5d0658d1c8` |

## Deviations

- **More than one commit per point.** Point 5 has a second commit (search field), and the review has its own, which touches points 1, 2 and 5. The marker that `keyUsage.test.ts` asks for in the code of point 2 came with the commit of point 5. Nothing was rewritten after a push.
- **Point 1 works from the list that the window has read.** That is the same check as Schedule, as decided. A group that is deleted while the window stays open, with no new read of the list, is still sent, and the server refuses it. See the decisions.
- **Point 1, also:** the refusal now goes when other groups are chosen or the choice is cleared. Before, it stayed.
- **Point 2:** the shared read of the variables does not say that it is loading. `ScriptForm` notices it because the list is still the same array (`beforeAnswer`). Lines for a cleaner way are below. If the session has ended, the read gives neither an error nor a list, so "No variables yet." can show until the sign-in page comes.
- **Point 4:** if the header has an organization selected, and the list holds several, its rows still name the organization under its own heading, as before. Only the case of a single organization was decided.
- **Point 5:** `translationCoverage.test.ts` was not changed. "Info" and "offline" now equal English in German, but the count there is an upper limit: German has 48 such texts, and the limit is 53.
- The handoff branch has two commits, the interim state and this one, each with only `HANDOFF.md`, because one commit would have needed a force push.
- One existing test expected the wrong German text "Auf den Herausgeber angewendet" (a publisher, not an editor); it now expects "Auf den Editor angewendet". One existing test of the group list now expects the single organization's name as heading.

## Texts that were repaired (point 5)

| Language | What |
|---|---|
| all but English | The code editor said "Loading..." in English; it now uses the text that the page already had |
| de | "Auswahl aufheben" instead of a deletion; labels that were orders ("Bestätigen Sie …"); "Ausführungsverlauf" on the button and on the page; "Timeout" in the field and in its errors; "Warnung unterdrücken" in all places; the quoted name of the source; "Editor" instead of "Herausgeber"; "offline", "Info", "Auswahl", "Zahl"; spaces around "oder" |
| fr (both) | "gravité" instead of also "sévérité"; the quoted name of the source; the hint for elevated rights; "Effacer la sélection" |
| es | the field and its errors both say "tiempo de espera"; the hint on availability said "all partners"; "Borrar selección"; "Selección"; labels; spaces around "o" |
| it | "Cancella selezione" |
| tr | one word for an organization and one for the editor; "Seçim", "Sayı"; "bastır"; spaces around "veya" |
| de, fr, es, it, pt, tr | "No {{status}} devices match": the status is now quoted, so that the sentence is correct with each status |
| all | At 360 px the placeholder of the group search was cut off; the count now goes to the next line |

Found and **left**:

- "Maintenance", "Security", "User Management" and so on are stored names of categories, so they stay in English.
- The form says "Current User", the run window says "Logged-in user". The docs describe both, and names were to stay. See the decisions.
- Spanish "Usuario registrado" means a registered user. It also stands in `common.json` and `devices.json`, so changing it only here would make two names. Lines are below.
- Turkish uses "betik" and "komut dosyası" for a script: about 28 and 144 lines of `scripts.json`, and also other files. This is much larger than it reads, so it was left out.
- German "Brotkrümelnavigation" (read out only) is not in `scripts.json`.

## Checks

| Check | Result |
|---|---|
| Web tests: all of `components/scripts`, `src/locales`, `src/lib/i18n`, `lib/scriptExecute`, and every web test that reads the source from disk | 335 of 335 files ran, 333 passed; 7512 tests passed, 2 failed, 1 todo |
| `npx astro check` in `apps/web` | 7291 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | ends with an error: 77 passed, 3 failed |

The files behind the failures are the same as on the base branch. The base branch itself was not run.

- `controls-have-names.test.ts`: two lines of its list name places in configuration policies that were corrected since.
- `humanizedKeyRegression.test.ts`: one old entry for a text of the patches page.
- `pre-pr`, `docs-automation-retirement.test.mjs`: `e2e-nightly.yml` names a key that the test forbids.
- `pre-pr`, `queue-selection.test.mjs`: it expects `document-renderer.spec.ts` to be run by no job.
- `pre-pr`, `golangci-lint`: it needs the header file `pcap.h`, which was missing here. So the Go code was not checked; none of it changed.

No file of the API changed, so no API, contract or integration tests were run.

## Seen red

- **1:** 3 tests. The refusal was missing and the run was sent.
- **3:** 2 tests. The names had no organization.
- **2 and 4 together:** 8 tests. The menu said "No variables yet.", and the headings were missing.
- **5:** 18 of 53 in the new `scriptTexts.test.ts`, each for its wrong text; the editor's `loading` text was missing (1 test).
- **Review:** 7 tests. Old refusal still there, no "Loading…" during a retry, "Borrar"/"Effacer"/"Cancella" (4), two Turkish words.
- The cut-off search field has no test: it was seen and measured only in the browser.

## Measured in a browser

With made-up answers of the API, in Chromium:

- The group list in English and German at 360, 768, 1024 and 1280 px, each with groups of two organizations, with an organization in the header, and with one organization: page and window are over by 0 px everywhere. This was before the search field was changed.
- After that change: all four pages in German and French at 360 px, over by 0 px and no cut-off text, except very long made-up names of organizations and devices, which are shortened.
- Not seen: the real API, the real code editor (its files are not served by the dev server used), and the texts changed after the review.

## To look at in a browser

1. Run window, Device groups. Data: two groups. Tick both, delete one in a second window, switch to Devices and back, press Execute. Expected: a refusal, no question, nothing sent. Press "Clear": the refusal goes.
2. Script editor with a slow connection. Data: a user with the right to read variables, and none stored. Open "Variables" at once. Expected: "Loading…", then "No variables yet."
3. The same with the request for variables blocked. Expected: the reason. Press Retry and open the menu: "Loading…".
4. Run window. Data: two organizations, each with a group "Kiosks", together over 500 devices, and the limit met only at the server. Expected: "Kiosks · organization (n)" for each.
5. Run window. Data: groups of one organization and one group of all organizations. Expected: the organization's name once as a heading, then "All organizations". Repeat with two organizations, and with one selected in the header.
6. Script editor in German with a slow connection. Expected: "Editor wird geladen..." where the code will be.
7. Run window in French at 360 px, Device groups. Expected: "Rechercher des groupes" is complete, the count is below.

## Decisions for the owner

1. **Should the run window read the groups again when the question opens?** Now only the server notices a group that was deleted while the window stayed open. Recommendation: yes, for Execute and Schedule together, as a change of its own.
2. **Should a refused group be taken from the choice?** It has no row any more, so only "Clear" removes it, and that clears all. The text says "Reload the list", but there is no such button. Recommendation: take it out and say so.
3. **"Current User" or "Logged-in user"?** Recommendation: "Logged-in user" in both places, and in the docs.
4. **"All orgs" on rows under the heading "All organizations"?** Recommendation: drop it there and keep it in other lists.
5. **One Turkish word for a script.** Recommendation: "betik", in all files at once.

## Lines for files of others

- `apps/web/src/components/devices/GroupScriptRun.tsx`, in `describe`: give the owners as the fifth argument, so that equal names are told apart there too. `owners` is a `Map` from the id of a group to the name of its organization:
  `const reason = describeScriptExecuteError(err, t, names, fallback, owners);`
- `apps/web/src/lib/tenantVariableTokens.ts`, end of `useTenantVariablesRead`:
  `return { ...(allowed === false ? MAY_NOT_READ : read), loading: allowed !== false && read === NOTHING_READ, retry };`
  and add `loading: boolean` to the type it returns. Then `beforeAnswer` in `ScriptForm.tsx` can go.
- `apps/web/src/locales/es-419/common.json`, `runContext.user`: `"Usuario conectado"`; `runContext.userInSession`: `"Usuario conectado (sesión {{session}})"`; `runContext.sessionForUserScripts`: `"La sesión se aplica a los scripts guardados para ejecutarse como el usuario conectado."` Together with `loggedInUser` (twice) in `devices.json`, and `scriptExecutionModal.runAs.user` and `secretParameters.requiresSystemContext` in `scripts.json`.
- `apps/docs/src/content/docs/features/scripts.mdx`, "Running on device groups", after "… the others follow under **Other organizations**.":
  `Groups of all organizations come last, under **All organizations**. When all other groups belong to one organization, its name stands once above them.`
- `apps/web/src/locales/humanizedKeyBaseline.json`: delete the entry for `patches.updateRingForm.placeholders.noDeadline` (the file and what it names are unchanged here).
- `baselines/controls-have-names.txt`: delete the lines `components/configurationPolicies/featureTabs/SecurityTab.tsx ToggleRow control 1` and `components/configurationPolicies/featureTabs/WarrantyTab.tsx WarrantyTab control 2` (the file and what it names are unchanged here).

## Release note

Running a script on device groups: a group that the list no longer holds is refused before anything is sent, groups with the same name are told apart by their organization when there are too many devices, and groups of all organizations have a heading of their own. The script editor says when its variables are still loading. Many texts of the script pages were corrected in German, French, Spanish, Italian, Portuguese and Turkish.

## Pull request text

fix(web): script run window and editor after the reviews

Refs #14905

- **Run on device groups:** Execute refuses a group that the list no longer holds, with the same check and words as Schedule, before the question and again at the answer. The refusal goes when the choice changes.
- **Too many devices:** groups with equal names are followed by their organization.
- **Group list:** groups of all organizations stand last under "All organizations". The name of a single organization stands once above its groups. On a phone, the search field is no longer cut off.
- **Variables menu:** it says that it loads while the rights or the list are being read, also during a retry, and says why when they could not be read.
- **Texts:** the script pages use one word for one thing in all 8 languages, and the code editor says that it loads in the language of the page. `scriptTexts.test.ts` guards the pairs that had drifted apart.

Only `apps/web` changed: no API change, no migration, no new setting.

**Tests:** 333 of 335 web test files pass; the two others fail on lists that this branch does not touch. `astro check` has no errors.
