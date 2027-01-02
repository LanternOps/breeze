# A failed read is not an empty list, and can be tried again

Branch `fix/a-failed-read-is-no-empty-list`, from `origin/fix/shared-parts-joined-66`. No pull request is open. Web only: no change of the API, no migration.

| Point | Result | Commit |
|---|---|---|
| 1 custom fields | fixed now | `62027a6002` |
| 1 vendor updates of a device | fixed now | `62027a6002`, `1b93682129` |
| 1 TD SYNNEX catalog search, subscription picker, accounting tenant picker, Pax8 tab of an organization, backup profiles, agreement pills of a contract, metrics of a network device | fixed now: each took the answer for "nothing" | `62027a6002` |
| 1 connected apps (two pages), baseline dry run, encryption keys, unassigned devices | was fixed already (the read failed as it should). Only the parser's English text on the screen was replaced, through the helper. At the named lines of unassigned devices only the body of a refusal is read | `62027a6002` |
| 1 `TdSynnexSftpPanel`, `TdSynnexEcExpressPanel`, `DistributorLookup` | was fixed already: each checks for the missing body itself. Unchanged, they stand in the list of the test | – |
| 1 `SendAgreementDialog`, `RecordSignedAgreementDialog`, `ApiKeyList`, `Pax8Integration` | left, as asked: lines below | – |
| 2 hosted agent edition, every page | fixed now | `d3bf11b050` |
| 2 old device record | fixed now | `4baebf0eee` |
| 2 suggested fixes of an alert | fixed now | `99187a1149`, `1b93682129` |
| 2 recommended monitors | fixed now | `55e4fe66f8` |
| 2 assign an unassigned device | fixed now | `e17d5925b7`, `1b93682129` |
| 3 missing apps | fixed now | `8fc6ee4760` |
| 3 trust controls | fixed now | `51ff8e65af` |
| 3 remote tools | fixed now | `4860907612`, `1b93682129`, `3ad70666f2` (test) |
| 3 sign-in options | fixed now | `e8c30133c2`, `1b93682129`, `3ad70666f2` (test) |
| 3 Pushover | fixed now | `c04327c7e2` |

The helper is `apps/web/src/lib/readJsonBody.ts`. The test that lets no new place in is `apps/web/src/lib/__tests__/no-unreadable-answer-as-nothing.test.ts`, with a list that can only shrink.

## Deviations

- The button reads "Retry", the word of the shared parts, not "Try again".
- The list of the test holds 153 files with 228 places. Many are no fault: they check for the missing body themselves, or read the answer to a change. The test cannot tell those apart.
- The test does not see a response that is renamed on its way, nor a body that can be read but holds no list.
- The agreement pills of a contract stay silent when their read fails and keep what they showed. They only decorate; the agreements section on the same page says its own failure.
- The Pax8 tab and the accounting tenant picker keep the retry button they had. It is not inside a `StateRegion`, so the focus is not kept there.
- The TD SYNNEX catalog search has no separate retry: the message says that the answer could not be read, and the search button does it again.
- `RecommendedMonitors` has no retry of its own for the names. The decided sentence is there; the list of organizations belongs to the store.
- Assigning a device: for a refusal (403) of the organization list there is no "Retry", because it cannot help.
- The subscription picker no longer offers "New manual line" while the lines could not be read: the line may be there already. Found in the review.
- The review brought one more commit (`1b93682129`) over several points.

## Checks

- Web tests: 1713 of the 3877 test files of `apps/web`, all green (31 876 tests passed, 4 skipped, 1 todo). These are all tests of the 12 changed component folders, all of `src/lib` and `src/locales`, and the 253 test files that read files from disk. Two tests were added after this run; their two files ran again: 29 of 29 green.
- `npx astro check` in `apps/web`, on the final code: 0 errors, 0 warnings in 7448 files. eslint over the changed files: nothing.
- `pnpm pre-pr`: 79 of 80 steps passed in the first run. `golangci-lint` failed there because the machine had no `pcap.h`; with the header installed the same lint ran alone and found 0 issues. The branch changes nothing under `agent/`; the step runs because of the base branch. The run was started as `python3 scripts/dev/pre-pr.py`, the script behind `pnpm pre-pr`, with its default of 4 jobs instead of 2. It began before the review commit: the later code went through eslint, `astro check` and the tests again, not through a second `pre-pr`.
- API tests: none run, because nothing of the API changed.
- Browser: the built web app with the stage of `e2e-tests/narrow-windows`, English, at 360 and 1280 px, one answer replaced, Retry pressed with the keyboard and the answer then good. The script was temporary and is not in the branch. After Retry there was one new read, the failure was gone, the focus was in the part, and no page was wider than the window:
  - custom fields (500, and HTML with 200); old device record (500); suggested fixes (500); assign an unassigned device (organizations 500); missing apps (500); trust controls (500); remote tools (HTML with 200); sign-in options (500); Pushover (500).
  - Recommended monitors (organizations 500): "Not attached for 2 organizations; their names could not be loaded."
  - Hosted agents: no notice when `/config` answers 500, with 3 such devices. With a good answer of a self-hosted server the notice is there.
- The old code was not opened in the browser again; "before" is shown by the red tests.
- Node on the machine was 22.24.0, the repository names 22.23.4.

## Seen red

- Point 1: old sources under the new tests, 10 files: 14 tests red, 183 green.
- Points 2 and 3: old sources under the new tests, 10 files: 21 tests red, 162 green. Every one of the ten points has at least one red test.
- Review: the sources before the review commit, 5 files: 5 tests red, 144 green. Two more tests (an answer without a list of tools, or of sign-in options, is a failure) were red on the same old sources (2 red, 27 green).

## To look at in a browser

Not seen in a browser so far:

1. Vendor updates of a device (`/devices/<id>#patches`): a device with a vendor lane and the vendor updates switched on; the status read answers HTML with 200. Expect an error with "Retry". Then the same with a device that no lane fits: after "Retry" the section goes and the focus stays in its place.
2. Integrations, Pax8, link a subscription: a contract whose lines answer 500. Expect the sentence with "Retry", the chosen contract stays, and "New manual line" is missing until the lines are there.
3. Integrations, accounting, choice of the tenant: the list answers HTML with 200. Expect an error and not "no tenants".
4. An organization's Pax8 tab, the backup profiles, the encryption keys, connected apps, and the metrics of a network device: the list answers HTML with 200. Expect an error, never "none yet".
5. Settings, TD SYNNEX catalog search: the search answers HTML with 200. Expect a message and not "no results".
6. Any of the above with a screen reader: the failure is read out once, and after "Retry" the name of the part.
7. Any of the above in German, at 360 px: the longer sentences. Only English was opened.

## Decisions for the owner

1. **A refusal (403) gets a "Retry" that cannot help.** This concerns the old device record (a person limited to other sites) and the remote tools. The brief says "only for 404; else one line with Try again", so it is built that way. Recommendation: for 403 show the sentence without the button, as in the dialog that assigns a device.
2. **The many entries in the list of the test.** Recommendation: take the ones that load a page in small steps when a file is touched anyway; no large sweep.

## Lines for files of others

**`components/agreements/SendAgreementDialog.tsx` 187 and `components/agreements/RecordSignedAgreementDialog.tsx` 151** (the same lines). Both treat the missing body as a failure already, so this only removes the entry from the list:

```ts
import { readJsonBody } from '../../lib/readJsonBody';
// in the effect that reads the templates
if (!res.ok) { if (!cancelled) setTemplatesFailed(true); return; }
const body = await readJsonBody<{ data?: ContractTemplateWithLatest[] }>(res);
if (cancelled) return;
setTemplatesFailed(false);
setTemplates(body.data ?? []);
```

In `baselines/no-unreadable-answer-as-nothing.txt`: `SendAgreementDialog.tsx 4` becomes `3`, `RecordSignedAgreementDialog.tsx 2` becomes `1`.

**`components/settings/ApiKeyList.tsx` 174**, also a failure already:

```ts
import { readJsonBody } from '@/lib/readJsonBody';
if (!response.ok) {
  const refusal = await response.json().catch(() => null);
  throw loadErrorFromStatus(response.status, refusal ?? { error: t('apiKeysPage.failedToFetchAPIKeys') });
}
const body = await readJsonBody<any>(response);
```

In the list: delete the line `components/settings/ApiKeyList.tsx 1`.

**`components/integrations/Pax8Integration.tsx` 196**, also a failure already:

```ts
import { readJsonBody } from "../../lib/readJsonBody";
if (res.ok) {
  const body = await readJsonBody<{ data?: Pax8Company[]; summary?: Pax8MappingSummary }>(res);
  loaded = body.data ?? [];
  loadedSummary = body.summary ?? null;
} else {
  error = loadErrorFromStatus(res.status, await res.json().catch(() => null));
}
```

In the list: `components/integrations/Pax8Integration.tsx 3` becomes `2`.

**`lib/api/brokenInstalls.ts` 32-33**: an answer that can be read but holds no list still means "no missing apps":

```ts
const body = await readJsonBody<{ data?: BrokenInstall[] }>(res);
if (!Array.isArray(body.data)) throw new Error('broken installs: no list');
return body.data;
```

**`stores/orgStore.ts`, `fetchOrganizations`, `if (organizations === null)`**: a bare `null` with status 200 leaves the list neither read nor failed, so the dialog that assigns a device says "Loading" without end:

```ts
set({ isLoading: false, organizationsFailure: 'failed' });
```

Every refusal throws before that branch, so only a `null` body gets there.

**Documentation**: nothing to change was found. No page quotes one of the changed sentences.

## Release note

When a part of a page cannot be loaded, Breeze now says so and offers **Retry**, instead of showing an empty list or a sentence that is not true. This concerns custom fields, vendor updates, suggested fixes, missing apps, trust controls, remote tools, sign-in options, Pushover, distributor links, backup profiles and the organizations for an unassigned device. The notice about hosted agents no longer appears when the server's configuration could not be read.

## Pull request text

fix(web): a failed read is not an empty list, and can be tried again

An answer that could not be read (a proxy's HTML page, a cut-off body) was taken for "nothing there" in several places, some failures were explained with a sentence that was not true, and some gave no way to try again.

- `readJsonBody` reads the body of a good answer and throws when it cannot. A test that reads the source, with a list that can only shrink, lets no new `.json().catch(() => null)` in for a good answer.
- Hosted agents: the notice needs a configuration that was really read.
- Old device record: "no longer available" only after a 404.
- Suggested fixes: no "No suggested fixes yet" under a failure; a late answer does not replace a newer one.
- Recommended monitors: a number instead of "Unknown organization" when the names could not be read.
- Assigning an unassigned device: says that the organizations could not be loaded.
- Missing apps, trust controls, remote tools, sign-in options and Pushover have "Retry", and the focus stays at the part.
- New texts in all 8 languages. No change of the API, no migration, no new setting.

Tests: each point has a test that was red on the old code.

Refs #14905

## Round 2

On the same branch, from `3ad70666f2` to `c31601593a`. No pull request is open and no branch was merged.

| Point | State | Commit |
|---|---|---|
| 1 the guard counts bodies of refusals | fixed. It knows the `else` of `if (res.ok)` and what follows an `if (res.ok)` that always leaves. The message says how the body of a refusal is read. Exactly the three named entries went down: `QuickSupportPage` 2 to 1, `ContractEditor` 6 to 5, `ConnectDesktopButton` 1 to none. The list now holds 152 files and 225 places | `87c76bcd77` |
| 2 the guard and other branches | fixed. Fewer places than listed pass, with a line that says what to write. Red stay: more than allowed, a file that is gone, a file without a place that is still listed | `87c76bcd77` |
| 3 suggested fixes of another source | fixed with a `key` by type and id of the source | `110491fd6d` |
| 4 subscription picker, answer without `data` | fixed in `W/integrations/LinkSubscriptionPicker.tsx`; an answer with `data` but without `lines` is a failure too | `1bb3b2aaea` |
| 5 a 403 without Retry | fixed for the old device record and the remote tools | `c297ef4810` |
| 6 a session that ended | fixed: nothing is said for a 401 in the old device record, missing apps, remote tools, sign-in options, Pushover, trust controls, subscription picker and vendor updates | `c297ef4810`, `1bb3b2aaea`, `33b865b36e` |
| 7 Retry of the trust controls | fixed: it reads only the controls. A late answer for another organization does not land | `33b865b36e` |
| 8 documentation | the guard stands in `docs/agents/ui-coherence.md`, section 7 | `c31601593a` |
| 9 "a late answer does not replace a newer one" | made true: the groups "proven" and "similar" have a number of their read as well | `110491fd6d` |

### Notes

- **Which five places (6):** the review did not name them, so every part that this branch gave a failure is covered, with one exception. The suggested fixes still show a 401 as a failure, because the lines of that read were not to be changed. Where the error itself is kept in the joined state, one condition at the place where it is drawn is enough: `error && !isSessionEnded(error)`, with `isSessionEnded` from `@/lib/httpError`. "No suggested fixes yet" has to stay away then as well.
- **Remote tools (5):** the sentence stands alone, without "You don't have permission to view this." The route also refuses a session without a second factor, and the card is not shown at all to a person without the permission. The old device record has both sentences, as the assign dialog does.
- **Files outside the first list**, each needed by a point: `L/lib/httpError.ts` (`isSessionEnded`, new), `L/lib/api/brokenInstalls.ts` (a refused read keeps its status) and `W/trustCenter/TrustCenterTab.tsx` (the read of the controls alone). The proposal above for `brokenInstalls.ts` still stands for the answer without a list; only its first line is different now.
- **Not changed:** the list of contracts in the subscription picker still takes an answer without `data` for "no contracts". The point named only the lines. The same check fits there: `if (!Array.isArray(body.data)) throw new Error("no list of contracts");`
- **No new words** were needed: both sentences are there in all 8 languages.
- Decision 1 above is settled by point 5.

### Seen red

- The old sources under the new tests, 10 files: 17 tests red, 234 green. Each of the points 3, 4, 5, 6, 7 and 9 has at least one.
- The read function of the missing apps: 1 of 3 tests red on the old one (the 401).
- The guard: with the old list it was red for `ConnectDesktopButton` and named the two others. The rules of points 1 and 2 have tests of their own in its file; those were not run against the old guard.

### Checks

- Web tests on the final code: 1420 of the 3878 test files of `apps/web`, all green (25 902 tests passed, 4 skipped, 1 todo). These are all tests of `components/devices`, `integrations`, `remediation`, `settings` and `trustCenter`, all of `src/lib` and `src/locales`, and every web test that reads files from disk.
- `npx astro check`: 0 errors, 0 warnings in 7449 files. eslint over the changed files: nothing.
- `scripts/agents/build-agents-md.test.mjs`, because a file under `docs/agents` changed: 7 of 7 green.
- `pnpm pre-pr` was not run again: this round did not ask for it.

### To look at in a browser

Nothing of this round was opened in a browser.

1. Old device record: a device with a possible earlier record whose read answers 403. Expect one line without "Retry".
2. Remote tools on the profile page: `/remote/providers` answers 403. Expect the same.
3. Trust Center of an organization: the controls answer 500. Press "Retry" with the whole page answering 500 too: one message only.
4. An anomaly card whose main anomaly changes while it is open: the fixes of the one before are gone at once.

### Corrected sentences for the pull request text

Replace the lines on these points:

- `readJsonBody` reads the body of a good answer and throws when it cannot. A test that reads the source lets no new `.json().catch(() => null)` in for a good answer. The body of a refusal is not counted, and a lower count than the list allows passes.
- Old device record: "no longer available" only after a 404. A refusal is said without "Retry".
- Suggested fixes: no "No suggested fixes yet" under a failure; a late answer replaces neither the list nor the groups of a newer read; the fixes of one source never stand under another.
- Missing apps, trust controls, remote tools, sign-in options and Pushover have "Retry", and the focus stays at the part. The trust controls read only themselves again, and the remote tools have no "Retry" after a refusal.

Add:

- A session that ended is not shown as a failure in these parts, except for the suggested fixes.

### Corrected release note

When a part of a page cannot be loaded, Breeze now says so and offers **Retry** where trying again can help, instead of showing an empty list or a sentence that is not true. This concerns custom fields, vendor updates, suggested fixes, missing apps, trust controls, remote tools, sign-in options, Pushover, distributor links, backup profiles and the organizations for an unassigned device. The notice about hosted agents no longer appears when the server's configuration could not be read.
