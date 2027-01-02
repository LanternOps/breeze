# The choice of a customer has a search

Branch: `fix/choose-a-customer-with-a-search`, from `origin/fix/shared-parts-joined-65`. No pull request is open.

| Point | State | Where |
|---|---|---|
| 1. The part | fixed now | `W/shared/OrgChoice.tsx` (new), a thin part over `W/billing/shared/OrgCombobox.tsx`, which was extended |
| 2. The 13 places | fixed now | one commit for each folder |
| 3. The 8 places of others | left: the files belong to others | exact lines below |
| 4. The 1,602 sites of `/devices/time` | fixed now | the same part, with the customer as `detail` |

None of the points was fixed already.

## What the part does

- Up to 10 organizations: the browser's own choice. From 11 on: the one with a search.
- The list lies in the top layer of the browser (`popover`). It stays where it is in the page, so the focus trap of a window and a screen reader need no exception. It keeps inside what one sees while the keyboard of a phone is open (`visualViewport`).
- Each typed word may stand in the name or in the detail: "waterworks archive" finds the site Archive of that customer.
- The list opens at the one that is chosen. When none is chosen, Enter twice chooses nobody.

## Measured in the browser, before and after

200 customers, 1,602 sites, "All organizations" in view, English and German. Both languages gave the same result in every row, so they share one. Window heights: 740 px at 360, 800 px at 1280.

| Place | Window | Before: entries in the plain choice | Before: chosen name whole | After: matches for "southern region" | After: chosen name whole | After: list inside the window, on top, no name cut | After: also with 400 px of height (keyboard) | After: Escape closes only the list |
|---|---|---|---|---|---|---|---|---|
| new record (automation) | 360 | 201 | no | 1 | yes | yes | yes | yes |
| new record (automation) | 1280 | 201 | no | 1 | yes | yes | – | yes |
| contract | 360 | 201 | no | 1 | yes | yes | yes | yes |
| contract | 1280 | 201 | yes | 1 | yes | yes | – | yes |
| script form | 360 | 201 | no | 1 | yes | yes | yes | yes |
| script form | 1280 | 201 | yes | 1 | yes | yes | – | yes |
| script library | 360 | 202 | no | 1 | yes | yes | yes | yes |
| script library | 1280 | 202 | yes | 1 | yes | yes | – | yes |
| policies filter | 360 | 201 | no | 1 | no | yes | yes | yes |
| policies filter | 1280 | 201 | no | 1 | no | yes | – | yes |
| deployment | 360 | 201 | no | 1 | yes | yes | yes | yes |
| deployment | 1280 | 201 | no | 1 | yes | yes | – | yes |
| send agreement | 360 | 201 | no | 1 | yes | yes | yes | yes |
| send agreement | 1280 | 201 | no | 1 | yes | yes | – | yes |
| record agreement | 360 | 201 | no | 1 | yes | yes | yes | yes |
| record agreement | 1280 | 201 | no | 1 | yes | yes | – | yes |
| agreement template | 360 | 201 | no | 1 | yes | yes | yes | yes |
| agreement template | 1280 | 201 | no | 1 | yes | yes | – | yes |
| billables export | 360 | 201 | yes | 1 | yes | yes | yes | yes |
| billables export | 1280 | 201 | yes | 1 | yes | yes | – | yes |
| peripheral policy | 360 | 201 | no | 1 | yes | yes | yes | yes |
| peripheral policy | 1280 | 201 | yes | 1 | yes | yes | – | yes |
| quick support | 360 | 201 | no | 1 | yes | yes | yes | yes |
| quick support | 1280 | 201 | no | 1 | yes | yes | – | yes |
| DNS connection | 360 | 201 | no | 1 | yes | yes | yes | yes |
| DNS connection | 1280 | 201 | no | 1 | yes | yes | – | yes |
| devices/time | 360 | 1603 | no | 5 | no | yes | yes | yes |
| devices/time | 1280 | 1603 | no | 5 | no | yes | – | yes |

The two filters in a bar (policies, `/devices/time`) keep one line and cut a long name, as the plain choice did. The whole name is in the tooltip and in the name that a screen reader reads. At `/devices/time` the customer "… Southern Region" has 5 sites, so 5 matches are right.

"Chosen name whole" for the plain choice is computed from the width of its text. "Keyboard" means a window made 400 px high, not a real phone.

## Deviations

1. **The list of `OrgCombobox` changed for its six older users, too** (quote header, quote copy, quote source, user filter of the audit log, Pax8 products, preview features): top layer, wrapped names, Enter on a list just opened keeps the chosen one, no scrolling under the pointer.
2. **Where the plain choice could be taken back to "Select an organization", it still can**: contract, script and template. There it stands first in the list as an entry. In the forms where it was locked it is only the text of the empty field.
3. **On `/devices/time` the site now reads "Main office (Customer)"** in the closed field, where it read "Main office · Customer". This is how `OrgCombobox` writes a detail. One test expects the new form.
4. **Two customers of the same name** are told apart only where the place gives a `detail`. The organizations as these forms read them carry nothing to use for it, and the API was not to change. Sites do have it.
5. An organization in the address of the policies filter that the list does not hold shows its id, where the plain choice showed "All organizations" although the filter was on.
6. `OrgChoice.places.test.ts` lists the 14 files and fails when one goes back to `<option>`. The settings pages can add themselves to it.

## Checks

Each ran on the last commit unless it says otherwise. Nothing else ran at the same time.

| Check | Result |
|---|---|
| Web tests: every file of each changed folder, the folders that use the part through `NewRecordOrgField`, Pax8, and every test that reads source from disk (256 in all, 229 outside those folders) | 1,221 files on the commit before the last: 1,220 green, 1 red (`ScriptEditPage.owner.test.tsx`, 5 tests, a fault of this branch, repaired in the last commit) |
| After that repair: all of `scripts`, `contracts`, `agreements`, and `OrgChoice` | 146 of 146 files, 2,577 tests green |
| After that repair: the 229 source-reading files again, with `OrgChoice` and the new script test | 232 of 232 files, 5,482 tests green |
| `npx astro check` in `apps/web` | 7,396 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 80 of 81 green. `golangci-lint` could not compile without the header of `libpcap`; with the header installed it was run alone: 0 issues |
| Narrow-window guard on the final build | English 146 of 146; German 141 green, 5 skipped by the test itself |
| Measurement of the 14 places on the final build | 56 of 56 as in the table |

API tests were not run: no route changed. The 1,221 files were not run a second time as one run; the folders that the last commit changed and all source-reading tests were.

`RemoteToolsPage.questions.test.tsx` ("on the search when the process is gone") went over its 5 seconds once in an earlier run under load. It was green alone, on the base, and in the full run. This branch does not touch it.

## Seen red

- `OrgChoice.places.test.ts`: 14 of 14 red on the state before, one for each place.
- 13 parts of the repair were taken out one at a time, and each time a test went red: Enter twice, scrolling under the pointer, double click, Enter in a form without a match, top layer, place above the keyboard, Escape in a window and in a drawer, search in the detail, focus after a press on the note, press on the label, focus when the list arrives late, the chosen one that is gone, the limit of 10.
- The five tests of `ScriptEditPage.owner.test.tsx` were red while "Select an organization" could not be chosen again, and are green with it.

## Review

One reviewer read the finished difference and reported 9 points. Fixed: the list scrolled under the pointer; the field of the billables export lost its row; Enter twice chose the first customer; the second press of a double click went through; a press on the label opened the list; an unknown site showed its id; the tests for these. It also saw that "Select an organization" could not be chosen again. I first left that; five tests of the script page then proved it is needed, and it is back. Recorded above: deviation 5. Not changed: `aria-busy` is missing on the field with a search, because a list that is still empty is always the short form.

## To look at in a browser

Data: 200 organizations, two of them "Association of Independent Municipal Waterworks, Northern Region" and "… Southern Region"; "All organizations" in the header.

1. On a real iPhone and a real Android phone: Agreements, "Record signed agreement", press Organization. The keyboard opens; the list stays above it and can be scrolled. This was checked only with a low window.
2. With a screen reader (VoiceOver, NVDA): New contract, go to Organization. It says "Organization" and the chosen name. Open it, type "south": it says the entry that Enter would choose.
3. In Firefox and Safari: Peripherals, "Create policy", "This organization only", open the list near the lower edge. It lies over the drawer and its buttons.
4. With 10 organizations or fewer: the same forms show the browser's own choice.
5. In the dark theme: the open list over a window.

## Decisions for the owner

1. **Should a customer get a detail, so that two of the same name can be told apart?** The city of the billing address is the best candidate. Recommendation: yes, together with the settings pages, and only for names that occur twice.
2. **Is 50 the right number of entries before typing?** Recommendation: keep it; the list says that it stops, and the search reads all of them.

## Lines for files of others

In each: `import { OrgChoice } from '../shared/OrgChoice';` (`'../../shared/OrgChoice'` in `quotes/` and `page/`). Where "Select an organization" can be chosen again today it is given as `first` with the id '', so that it stays an entry; `unchosen` is for a locked one. The part draws its own label, so the old `<label>` goes away; where the label was wrapped around the field, it becomes a `<div>`.

`W/tickets/CreateTicketPage.tsx` (the `<label htmlFor="ct-org">` and the `<select id="ct-org">`). The `<select>` is `required`; the field with a search is a button and the browser does not check it. So `submit` must stop on `!orgId` itself (and set `invalid`, `describedBy` and the focus through `fieldRef`):

```tsx
<OrgChoice
  id="ct-org"
  testId="create-ticket-org-input"
  label={t('common:labels.organization')}
  labelClassName="text-sm font-medium"
  options={orgs}
  value={orgId}
  onChange={(id) => (clearedByOrgChange().length > 0 ? setAskedOrg(id) : changeOrg(id))}
  first={{ id: '', name: t('createTicketPage.selectOrganization') }}
  className={TICKET_FIELD_CLASS}
/>
```

`W/billing/InvoicesPage.tsx` (the `<label>` around `invoices-assemble-org`):

```tsx
<div className="flex flex-col gap-1">
  <OrgChoice
    id="invoices-assemble-org"
    label={t('common:labels.organization')}
    labelClassName="text-sm"
    options={orgs}
    value={assembleOrgId}
    onChange={(id) => { setAssembleOrgId(id); void loadAssembleSites(id); }}
    first={{ id: '', name: t('invoicesPage.dialog.selectOrganization') }}
    disabled={!!lockedOrgId}
  />
</div>
```

`W/billing/quotes/QuotesPage.tsx` (the `<label>` around `quotes-create-org`):

```tsx
<div className="flex flex-col gap-1">
  <OrgChoice
    id="quotes-create-org"
    label={t('common:labels.organization')}
    labelClassName="text-sm"
    options={orgs}
    value={newOrgId}
    onChange={(id) => { setNewOrgId(id); void loadNewSites(id); }}
    first={{ id: '', name: t('quotes.page.create.selectOrganization') }}
    disabled={!!lockedOrgId}
  />
</div>
```

`W/configurationPolicies/page/CopyPolicyDialog.tsx` (the label above and the `<select id="config-policy-copy-owner">`; keep the text and the classes of that label in `label` and `labelClassName`):

```tsx
<OrgChoice
  id="config-policy-copy-owner"
  label={/* the text of the label that is there */}
  options={organizations}
  first={offersMspOwner(creator) ? { id: MSP_VALUE, name: i18n.t('policies:configurationPolicies.policyCreate.managedByMspOption') } : { id: '', name: i18n.t('policies:configurationPolicies.policyCreate.chooseOrganizationOption') }}
  value={ownerKey}
  onChange={changeOwner}
/>
```

`W/flows/FlowRunDialog.tsx` (the `<label htmlFor="flow-run-org">` and the `<select>`; give the error line `id="flow-run-org-error"`):

```tsx
<OrgChoice
  id="flow-run-org"
  label={t('run.org')}
  labelClassName="text-sm font-medium"
  options={orgOptions}
  value={orgId}
  onChange={setOrgId}
  first={{ id: '', name: t('run.selectOrg') }}
  invalid={Boolean(errors.org)}
  describedBy={errors.org ? 'flow-run-org-error' : undefined}
  className="w-full rounded border bg-background p-2 text-sm"
/>
```

`W/tickets/InboundReviewQueue.tsx` (the `<select data-testid="inbound-convert-org-…">`, which has no label today):

```tsx
<div className="w-40 sm:w-56">
  <OrgChoice
    id={`inbound-convert-org-${r.id}`}
    label={t('common:labels.organization')}
    labelClassName="sr-only"
    options={orgs}
    value={convertOrgId}
    onChange={setConvertOrgId}
    first={{ id: '', name: t('inboundReviewQueue.selectOrganization') }}
    className="w-full rounded-md border bg-background px-2 py-1 text-sm"
  />
</div>
```

`W/devices/DeviceGroupFormDialog.tsx` (the label, which is joined to nothing today, and the `<select data-testid="group-form-owner-org">`):

```tsx
<OrgChoice
  id={`${titleId}-org`}
  testId="group-form-owner-org"
  label={t("common:labels.organization")}
  labelClassName="text-sm font-medium"
  options={fleet.organizations}
  value={fleet.orgId}
  onChange={(id) => {
    fleet.setOrgId(id);
    // The ticked devices belong to the organization that was chosen before.
    setForm((prev) => ({ ...prev, deviceIds: [] }));
  }}
  unchosen={t("common:layout.org.noSelection")}
  className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
/>
```

`W/devices/ManualAssetModal.tsx` (the `<select id={`${formId}-organization`}>`; the label above it stays only for the locked field, in the other branch):

```tsx
<OrgChoice
  id={`${formId}-organization`}
  testId="manual-asset-org"
  label={/* the text of the label that is there */}
  labelClassName="mb-1 block text-sm font-medium"
  options={orgs}
  value={form.orgId}
  onChange={(orgId) => setForm((f) => ({ ...f, orgId, siteId: '' }))}
  first={{ id: '', name: t('manualAssetModal.fields.selectOrganization') }}
  className="w-full rounded-md border bg-background px-3 py-2 text-sm"
/>
```

Documentation: nothing has to change. `D/features/time-sync.mdx` names the site filter without saying how it looks.

## Release note

Choosing an organization is faster for companies with many customers. Contracts, scripts, agreements, automations, flows, policies, software deployments, quick support and more now let you type a part of the name instead of scrolling through the whole list. On the time synchronization page, sites can be found by their name or by their organization.

## Pull request text

fix(web): choose an organization by typing its name

Forms and filters put every organization into a plain choice without a search. With 200 customers a person scrolled through 200 names, and two long names with the same beginning looked the same once chosen. The time synchronization page did the same with 1,602 sites.

`OrgChoice` now stands in these places. Up to ten organizations it is the browser's own choice, as before. From the eleventh on it opens a list with a search, shows long names in full, lies above windows and drawers, and stays above the keyboard of a phone. It carries a visible label, says what is wrong, and takes the focus when a form cannot be saved.

It is used in new records (automations, flows, SNMP templates, audit baselines, sensitive data policies), contracts, scripts, configuration policies, software deployments, agreements and their templates, the billables export, peripheral policies, quick support, DNS connections, and for sites on the time synchronization page.

Which organizations each place offers is unchanged, and so is the API.

The existing organization picker of quotes, the audit log filter, Pax8 products and preview features shares the same list and gets the same improvements.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Round 2

The branch stands at `2fdb008725`. Where this section and the text above differ, this section is right (deviation 5 and the count of the checks are the two places).

| Point | State | Commit |
|---|---|---|
| 1. The same organization chosen again counts as a change | fixed now | `48310544d0` |
| 2. Escape closes the window around | fixed now, on the whole open list | `08eaf1cd9f` |
| 3. The raw id of an organization that the list does not hold | fixed now: "Unknown organization" (`common:layout.org.unknown`, 8 languages), also when the place hands over the id as the name; the contract form shows none chosen, as its hint below Save says | `a27de74444` |
| 4. Two sentences | fixed now: 14 files in `ui-coherence.md`; the two texts are below | `56bd79cf2b` |
| 5. The search box jumps while one types | fixed now | `b35dad713c` |
| 6. A letter typed on the closed field | fixed now, and ArrowUp | `b35dad713c`, `2fdb008725` |
| 7. Safari, a press on the open field | the repair is in, **not tried in Safari**: only Chromium was at hand | `b35dad713c` |
| 8. The chosen one past the first 50 | fixed now: first in the list while nothing is searched, once | `b35dad713c` |

### Notes

- **Point 5, one exception to "only on resize and scroll":** the list also gets a new place when it becomes longer than the one that got the place. The lists that a server searches open with one entry, and the answer comes later; near the lower edge it would be cut off otherwise. Typing and deleting again moves nothing.
- **Point 6:** the browser showed what the tests could not: who typed on at once lost the first letter ("southern" arrived as "outhern"), and the list opened for a moment with the text of the last search. `2fdb008725` repairs both.
- **Point 7:** the focus also goes back to the field when a press closes the list; the press itself no longer brings it there.
- **Point 8:** the mark is the bold name that the chosen one has everywhere in this list. It stands above "All organizations", too.
- These points reach the six older users of `OrgCombobox` as well, except 1 and 3, which are in `OrgChoice`.
- The eight files of others are untouched. Their lines above stay right.

### Checks

| Check | Result |
|---|---|
| Web tests on `2fdb008725`: every folder that uses the part or the list, all of `src/lib` and `src/locales`, every test that reads source from disk | 1,494 of 1,494 files green, 26,252 tests green (1 skipped, 1 todo, both from before) |
| `npx astro check` | 7,396 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 81 of 81 green |
| Narrow-window guard on the final build | English 146 of 146; German 141 green, 5 skipped by the test itself |
| The 14 places measured again on the final build (360 and 1280 px, English and German) | 56 of 56 as in the table above |
| New contract with 200 organizations, in Chromium, at 360 and 1280 px, three times | "southern" typed at once on the closed field arrives whole; the search box keeps one place through 8 letters and 8 deletions, with the list above and below the field; a press on the open field closes the list; Tab goes to the next field |

API tests were not run: no route changed.

### Seen red

Each repair was taken out alone, and the tests of the part, of the contract page and of "Record signed agreement" ran:

| Taken out | Red tests |
|---|---|
| 1. the comparison with the chosen one | 3, one of them "keeps the template when the same organization is chosen again, among many" |
| 2. Escape on the popup / `tabIndex={-1}` | 3 / 2 |
| 3. the text for an unknown one / the value in the contract form | 4 / 2 |
| 5. the place that stays / the new place for a longer list | 1 / 1 |
| 6. the letter / the check for Ctrl, Alt and Cmd / ArrowUp | 1 / 1 / 1 |
| 7. the press / the focus back to the field | 1 / 1 |
| 8. the first place / the cursor on it | 2 / 1 |

The lost first letter was seen in the browser only; no test can see it.

### To look at in a browser

6. In Safari: Agreements, "Record signed agreement", open the list of organizations, press the field again. The list closes and stays closed.
7. In Firefox: the same list, Tab from the search box. The focus goes to the next field, not to the list.

### Corrected sentences

In the pull request text, in place of the paragraph "It is used in new records …":

> It is used in new records (automations, flows, SNMP templates, audit baselines, sensitive data policies), contracts, scripts, the filter of the configuration policies list, software deployments, agreements and their templates, the billables export, peripheral policies, quick support, DNS connections, and for sites on the time synchronization page.

In the pull request text, after the paragraph "`OrgChoice` now stands in these places …":

> As with the plain choice, the same organization chosen again changes nothing, and a letter typed on the closed field goes to the names. An organization that the list does not hold is called "Unknown organization".

The release note:

> Choosing an organization is faster for companies with many customers. Contracts, scripts, agreements, automations, flows, software deployments, quick support, the filter of the configuration policies list and more now let you type a part of the name instead of scrolling through the whole list. On the time synchronization page, sites can be found by their name or by their organization.
