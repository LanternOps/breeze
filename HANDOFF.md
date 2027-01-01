# Handoff: docs for the device questions on the Devices list (wave D1)

- Branch: `docs/device-facts-on-the-devices-list`, from `feature/15690-device-questions-on-devices-list/wave-15710` at `f867759871`. `main` is not merged in again.
- Head: `3a596a0e0a`.
- Pull request: none, as asked. The text is below. Nothing merged, no issue closed, no comment posted.

## Read first

**The server half is not on this branch or on `main`.** `services/deviceFacts/ready/security.ts` and `ready/onedrive.ts` are both `false` there; they are `true` on `wave-15702` and `wave-15704`. Until those two are merged, no server names a family: the Devices list shows none of the new columns, and no page shows "Open in Devices". The docs say what a person sees then, but describe the state with both merged. **Merge this after them.**

## What was asked for, and where it stands

| Asked | State |
|---|---|
| `devices.mdx`: where the columns are, what each group answers, the three answers, filter and sort, one example | done: "Security and OneDrive columns" |
| `security.mdx`, `onedrive-helper.mdx`: same list, "Open in Devices", what stays behind | done: a section "Open in Devices" on each |
| A server that does not name a family, in one sentence, and when it changes | done, in "Security and OneDrive columns"; the two pages say the same for their link |
| `ui-coherence.md` section 7, row of rule 7 | done. The table had no such row, so it is new |
| Docs index rebuilt | done, see deviation 1 |
| Not `device-groups.mdx`, not the release note draft, no code | kept |

## Deviations

1. **The index changes more pages than this wave.** The committed `docsIndex.json` was behind the docs for 53 other pages. The script rebuilds all of it, so they are in the diff. If it conflicts, run the script again.
2. **The plan and the code differ on five security fields**; the docs follow the code. Encryption, Encryption method, Password policy, Local accounts and Admin accounts are offered as filters only while the list shows a security column or uses a security filter. So the example shows the Encryption column before it filters. Local accounts and Admin accounts have no "is unknown".
3. **There is no "laptop" filter.** The example filters Device Role is Workstation and tells the reader to use the Power column for the laptops.
4. "Recovery key" can show "No" where it is not known whether a key is expected (no report, or encryption unknown). The docs say so.
5. The Admin Account Audit page has the same list and link, so it is named too.
6. No version number is given for these features, because the release is not known.

## Older sentences corrected

| File | Was | Now |
|---|---|---|
| `devices.mdx`, Saving a filter as a group | search text and device class are not part of a group | a search, or the class Network or Manual, turns saving off; a page's own filter is part of the rule |
| `devices.mdx`, Filters | "is unknown" named for the security facts only | the OneDrive facts too |
| `devices.mdx`, Other pages that use the device list | Admin Account Audit missing | added |
| `security.mdx`, Encryption overview | the CSV export uses the same words | it tells them apart too (it writes `unknown` in lower case) |
| `security.mdx`, Encryption overview | nothing about tiles | tiles list the devices they count, and which are not links |
| `onedrive-helper.mdx`, Check status across devices | the column is called Known Folder Move | Folder backup; the tile and one-click filters keep the old name, and the page links the two |

## Checks, on the final head

| Check | Result |
|---|---|
| `pnpm --filter @breeze/docs check` | 0 errors, 0 warnings, 0 hints |
| `pnpm --filter @breeze/docs build` | 220 pages built |
| Anchors of the three pages, looked up in the built pages | none broken |
| `pnpm test:docs-automation` | 6 passed, 0 failed |
| `scripts/build-docs-index.ts` | 204 of 218 pages indexed; a second look at the tree showed no open change |
| API tests that read the index (`aiToolsDocs`, `mcpGuidancePromptTools`, `partnerPreviewableKeys`) | 3 files, 63 passed |
| `pnpm pre-pr` | 64 passed, 0 failed, 0 skipped |

Seen red: nothing; the change has no code and no new test. Left to CI: the API, web and integration suites.

## Review

Review run: in-session reviewer subagent, on the diff against the code. 13 findings, all fixed. The two serious ones: the meaning of "No" under Recovery key, and an example step that would have dropped "Unencrypted" when "Partial" was added. The fixes were not reviewed a second time.

## Not verified

- Nothing was seen in a browser. The steps come from the components and their English texts.
- The docs were compared with `wave-15702` and `wave-15704` one at a time, not merged together.

Refused calls: none.

## To look at in a browser

On a server with `wave-15702` and `wave-15704`:

1. Follow "Example: which Windows laptops are not encrypted?" word by word on `/devices`.
2. In step 5, choose "is any of" and tick Unencrypted and Partial. Both must stay ticked.
3. Hide every security column, with no security filter on. Encryption must be gone from Add filter.
4. On `/security/firewall`, select the tile Off, then "Open in Devices". The number must stay the same, and four security columns must be added. Reload `/devices` without the address: your own columns must be back.
5. On `/onedrive`, select "Open in Devices". The filter "OneDrive report is Yes" must be there.
6. On a server without the two branches: no Security or OneDrive heading under Columns, and no "Open in Devices" on those pages.

Screenshots that would help: the Columns chooser with the Security and OneDrive headings; the list at the end of the example; a list with a value, Unknown and Not reported side by side; "Open in Devices" above the Firewall list.

## What the next waves must know

- **The wave that opens groups (A6)** must also change `devices.mdx`: "A filter on these facts can't be saved as a device group", the last point under "Saving a filter as a group", and "Facts can be sorted while the list shows the Agent class". Encryption, Encryption method, Password policy and the account counts stay out of groups after that too.
- It must change the last cell of the rule 7 row in `ui-coherence.md`.
- If "is unknown" comes to the account counts, one line under "Yes, no and not known" goes.

## Decisions for the owner

1. Merge this only after `wave-15702` and `wave-15704`. Recommended.
2. Keep the 53 other pages in the rebuilt index, or rebuild it in a pull request of its own first. Kept.
3. The OneDrive page uses "Folder backup", "Known Folder Move: protected" and "All folders protected" for one fact. The docs explain it; one name in the page would be better.

## Release note

This wave: "The docs explain the security and OneDrive columns on the device lists, and what Unknown and Not reported mean in a filter."

For the waves before it:

- W2: "When you save a list as a device group, the page's own filter is saved with it, and saving is off while a search or a device class outside agents narrows the list."
- W4: "Every device list can show antivirus, firewall, encryption and password policy columns, and each Firewall tile opens the devices it counts."
- W5: "The Encryption and Password Policy pages tell Unknown and Not reported apart, and open in the Devices list with your filters."
- W6: "Every device list can show and filter by OneDrive sign-in, folder backup and library facts."

Upgrade: "Facts in device groups open in the next release."

## Pull request text

docs: security and OneDrive facts on the device lists

```markdown
## Summary

- The Devices page explains the security and OneDrive columns: where they are, what each one answers, what "Unknown" and "Not reported" mean in a filter, and how to sort. One example goes from a question to the list.
- The Security and OneDrive pages explain "Open in Devices": what it takes along and what stays behind.
- Older sentences about saving a filter as a group, the OneDrive column names and the CSV export are corrected.
- The docs index is rebuilt. It was behind for other pages too, so they are in its diff.

Docs only; the one generated file is `apps/api/src/data/docsIndex.json`. This describes servers that offer both groups of facts, so it should merge after the security and OneDrive parts of #15690.

## Linked Issues

Closes #15712
Refs #15690

## Merge Danger

**Door:** two-way

**Blast radius:** three docs pages and the docs search index

## Type of Change

- [x] Documentation

## Testing

- `pnpm --filter @breeze/docs check`: 0 errors, 0 warnings
- `pnpm --filter @breeze/docs build`: 220 pages
- `pnpm test:docs-automation`: 6 passed
- API tests that read the index: 3 files, 63 passed
- `pnpm pre-pr`: 64 passed, 0 failed, 0 skipped

Review run: in-session reviewer subagent. 13 findings, all fixed.

### Not verified

- Nothing was seen in a browser; the steps come from the components and their English texts.
- The API, web and integration suites were left to CI.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXGTm56FuCopaV3Leju
```
