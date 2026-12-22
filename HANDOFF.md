# Handoff, round 2: wave S1, shared state parts (#14885)

**PR:** #14939, https://github.com/LanternOps/breeze/pull/14939
**Branch:** `feature/14884-shared-ui-parts/wave-14885`, head `079eea26d2`, with `main` merged in (merge commits). Not merged, issue not closed.

## The nine points

All nine held when checked against the code. Point 9 is applied with three exceptions, listed under it.

1. **Thrown errors.** Fixed. `loadErrorFromThrown` returns a load error (or the null of one) unchanged, reads any error with a `status` of 400 or more like that response, and gives null for an ended session and an abort. A status below 400 is not a failed response (`ActionError` uses 0 for "no answer"), so it stays retryable. A message comes only from the error's `body`: `HttpError`'s own text is "403 Forbidden".
2. **Lists.** Fixed by accepting the shared load error in `useListData.ts`, for a server source and for a static source's `error`. That was smaller than a converter that each page must call. An unmapped `HttpError` from a source gets the right state too.
3. **Timeout.** Fixed. `DB_STATEMENT_TIMEOUT` and `LIST_QUERY_TIMEOUT` are both timeouts; any other 503 is an error with Retry.
4. **Name.** Mine is now `LoadFailureKind`. Not merged: the values of `LoadErrorKind` in `lib/httpError.ts` include `none` and are used on about a dozen security pages.
5. **Guard.** It now also matches what a constant or a small component holds. The baseline grew from 13 to 19 files; the 6 new ones are older code and are named in the PR. Not covered, as the file says: an inline `?? '—'`, and a dash in one branch of a larger component.
6. **`NoMatchState`.** Takes `size` and `variant`.
7. **Retry.** New part `StateRegion`, mounted around a read's states and its content. After Retry the loading state is drawn at once. Focus goes to a Retry that is drawn again, else the region's first heading, else the region itself, and it is not taken from a user who has moved on. `ErrorState` has `busy` for a page that keeps the error on screen while it retries.
8. **Locale keys.** The seven are gone from all 8 locales, and one from `humanizedKeyBaseline.json`.
9. **Device cells.** Agent row: "Not reported". Network or manual row: "Not applicable". The exceptions, where that sentence would be untrue and the glossary has another word:
   - No tags (any row), an agent with no VPN, and an agent with no reboot pending are known values: **"None"**. This is a visible word where there was a dash.
   - An agent that reports it has no battery: "Not applicable".
   - Asset type, asset tag, location and source on an agent row: "Not applicable". Agent rows do not have them.

## For the next waves

- Put `<StateRegion label={…}>` around the states **and** the content, and keep it mounted. Without it, Retry still works, but focus is lost and the skeleton waits 300 ms.
- In a loader: `throw loadErrorFromStatus(res.status, body)`, and `loadErrorFromThrown(err)` in the one catch. Null means draw nothing.
- A page that passes its own error node to a list (`states.error`) draws its own button, so the focus handling does not cover it.

## Tests whose expected words changed

- `deviceColumns.test.tsx`: "links the site, or shows the placeholder when the row has none"; "an online device with no sample shows a dash, not 0%, and an empty CSV cell (#14306)"; "shows a dash instead of a bar for an offline device and the placeholder for a network row"; "formats total RAM in GB and total disk, placeholder when unknown"; "formats the OS version and shows build / architecture / headless"; "shows the pending-reboot pill only when set"; "shows a battery percent, and the placeholder for no battery"; "shows cpu model, desktop access mode and tags with the +N overflow"; "formats last seen relative within a week and as a date beyond it"; "shows uptime only while online"; "shows Not reported for an agent row with no watchdog or Assist version reported, placeholder for network rows" (was "shows N/A for …"); "shows the control-plane host with the full URL on hover"; "shows both addresses, a placeholder when unknown, and no WAN address for a network row"; "shows the score, with the placeholder when none is computed"; "shows the hardware health pill, placeholder when missing"; "tells no VPN from none reported and from a row that cannot have one" (was "renders the placeholder for no VPN at all"); "shows the placeholder when the warranty fields are absent"; "shows the placeholder when disks are absent or the row is not an agent"; "renders text, boolean and array values, the dropdown choice label, else the placeholder"; "renders the placeholder for non-agent rows and when no lookup is supplied"
- `DeviceListView.ported.test.tsx`: the watchdog and the Assist version cases ("N/A" to "Not reported")

## Checks

| Check | Result |
|---|---|
| Guards, locales, i18n, `components/shared`, `lib/deviceList` | 162 files, 2607 passed, 1 todo |
| Folders of every page with an `ObjectList` | 9670 passed, 1 failed (below) |
| After the fix: every test file that names the shared list, the state parts or the device list, and the tests of every page that mounts a list | 165 files, 3631 passed |
| `eslint src`, `astro check` | clean, 0 errors |
| `pnpm pre-pr`, final code | 57 passed, 0 failed, 0 skipped |

The failure: `software/titles/StatusFilter.test.tsx` found two groups, because `StateRegion` was always a named group. It is now one only while it holds focus. The test is unchanged. The whole folders were not run again after that fix; the 165 files were.

**Seen red:** points 1, 2, 3, 5, 6, 7 and 9 (81 failed tests before the change; the `StateRegion` file failed because the module did not exist).

## Refused calls

None.

## Not verified

- Nothing was checked in a browser or with a screen reader. The focus handling of point 7 is tested in jsdom only.
- The whole web suite and the API unit suite are left to CI, which had not reported when this was written.

## Decisions for the owner

1. **"None" in the device list.** The Tags, VPN and Pending reboot columns now show the word for most rows. If that is too loud, `MissingValue` could draw a dash for `none` and keep the word for screen readers: one line, but it changes the part for every page. Kept as the glossary says.
2. **`devices:deviceList.nA`** has no user after point 9. It was not in the ruling's seven, so it is still in all 8 locales. Recommended: remove it in the next wave that edits that block.

## Follow-ups

- `MonitorsListPage` and `FlowsPage` still report every failure as a network error, so a 400 offers Retry there. They can now throw the shared load error.
- `lib/deviceList/deviceListClient.ts` treats every 503 as a timeout; the shared mapper does so only for the two codes. Not changed, to keep the lists' behaviour.
