# Handoff: portal dashboard, frame and trust pages

Branch: `fix/portal-dashboard-and-trust`, from `origin/main` at `264f33fea7`. No pull request was opened. Round 2 is described at the end; the table, the lines, the release note and the pull request text are up to date with it.

| Point | Result | In short |
|---|---|---|
| P17 dashboard numbers | Fixed now | Endpoint protection, security score, last backup, service and support open their page when it is switched on. "Action items" is deliberately not a link, see decision 1. |
| P18 switched-off page | Fixed now | One line on arrival: "That page isn't switched on for your company. Ask your IT team." Gone after a reload, not in a bookmark, and only on the page where the redirect ends. |
| P24 phone menu | Fixed now | Escape and a tap outside close it, focus returns to the button, a choice closes it. |
| P15 Portuguese in Spanish | Fixed now | Three sentences rewritten; the test compares every pair of languages. |
| P20 trust page editor | Fixed now | The customer's changes stay, the provider's are marked, the same field is a choice. |
| P21 not found, document links | Fixed now | 404 with a friendly sentence in the visitor's language; the document links say what to do next, and no longer call a working link expired. |

None of the points was fixed already.

## Deviations

1. **P17, "Action items" is not a link.** The brief says both that it "belongs to security" and that a row is a link only when its page holds what the number counts. The number is open fleet findings plus suggested remediations (`apps/api/src/services/portal/actionItemsReadModel.ts`); the Security page shows neither, and no other portal page does. "Patches applied this month" has no page that lists it either. The stricter rule was followed.
2. **P17, rows without a figure** ("Not set up", "Not yet available") are not links.
3. **P21, language match.** A visitor with `es-MX` or `de` used to get English on the document link pages, because only exact tags matched. The new 404 page needed a match by language, so both use the same function now (`visitorTrustLocale` in `components/trust/trustCopy.ts`). One existing test (`de` gives English) was changed for it.
4. **P20, more than the 409.** The same loss happened with text typed while a save was running and when the page was withdrawn; both keep the text now. When the newer version cannot be loaded, the message no longer says "Reload this page", which was what lost the text.
5. **P20, no conflict on switches.** Two people who both change a checkbox from the same position end at the same value, so only email and website can conflict. Hidden controls are merged one by one.
6. New files, all inside or beside the owned ones: `trustDraftMerge.ts`, `TrustPageUnavailable.tsx` and its test, `layouts/PortalLayout.script.test.ts`.
7. One commit in the middle of the branch ("dashboard figures open the page that holds them") was pushed with one red test (`basePathCoverage`: two addresses without `withBase`). The next commit fixes it; the tip is green.

## Checks (round 1; the last run is under Round 2)

| Check | Result |
|---|---|
| All tests of `apps/portal` | 162 of 162 files, 1883 of 1883 tests passed |
| `npx astro check` in `apps/portal` | 363 files, 0 errors |
| `npx astro build` in `apps/portal` | built |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped |
| API tests and integration tests | not run: nothing under `apps/api` changed |
| Review | one reviewer, one round: 7 findings. 5 fixed, 2 are decisions 2 and 3 below |

**Seen red first, for the right reason**
- P15: the three Portuguese sentences were listed as equal in pt-BR and es-419.
- P21: no next step in both document views; no language match; the not-found component did not exist yet (import error), so its source checks were not seen red one by one.
- P18: no mark on the redirect, mark not removed from the address, line not rendered.
- P24: menu still open after Escape, after a tap outside and after a choice.
- P17: no link in any of the five rows.
- P20: 10 tests, among them "my text was replaced", false conflict after a lost answer, late answer over typed text.
- Review round: 4 tests. The test that a save result gets the focus was too weak at first; it was made strict and seen red with the focus code switched off.

**Looked at in Chromium**, production build, made-up API answers, 360 and 1280 px, browser language es-MX: dashboard, notice and reload, phone menu (Escape, outside tap, second tap on the button, same-page choice, after a client-side page change), editor with a conflict, both not-found addresses (404, `no-store`, `lang="es-419"`), document link without a token. No sideways scrolling. The dashboard with all five links was looked at with the lines below applied for the test only; they are not on the branch.

## To look at in a browser

1. iPhone Safari: open the menu, tap the page beside it. It closes and nothing under the finger opens. Data: any signed-in customer.
2. Screen reader (VoiceOver or NVDA): open `/portal/reports` with Reports off. The line should be read once. The text is put in again 100 ms after loading for this; only tested in jsdom.
3. Screen reader: the editor after a conflict. The marked fields should read "Changed by your provider", the conflict its two buttons. Data: save as the company and then as the customer, both with a new security contact email.
4. Real save collision against the real API, also with the network cut during the save. Only made-up answers were used here.
5. Dark mode of the dashboard links, the notice and the conflict box. Not looked at.
6. The menu with a partner logo and with custom CSS on `.portal-header`. A `transform` or `filter` there would shrink the area that takes the outside tap to the header.
7. iPhone Safari: on the trust page editor, put the cursor in the email field, change it and tap Save while the keyboard is open. The result at the top must be in view. Data: a signed-in admin contact of a company with trust page editing on. Look closely: the result takes the focus only when no text field has it (`TrustPageEditor.tsx`, the effect below `messageRef`), and if the iPhone leaves the cursor in the field on that tap, the result stays out of view. The fix would be to take the focus out of the field when Save is pressed.

## Decisions for the owner

1. **"Action items": where should it lead?** Recommendation: show the items on the Security page first (an API read and a section), then link. To link it to Security anyway, add `href={securityPage}` to the `portal-dashboard-tile-action-items` row in `DashboardTiles.tsx`.
2. **Decided in round 2; one line in a file of others is still needed (below).** A colleague who may not edit the trust page and opens its address reads "isn't switched on for your company", although it may be on for an admin contact. The sentence was fixed by the brief ("never why"). Recommendation: a second sentence for `PORTAL_TRUST_EDITOR_REQUIRED`: "Only your company's admin contacts can open that page."
3. **Done in round 2.** Confirm link opened a second time: the API answers the same for a used and an unknown link, so a person who already confirmed is now told to ask again. Recommendation: add "If you already confirmed, you don't need to do anything." to the confirm page in all languages.
4. **Native check of the new sentences** in pt-BR, es-419, fr, de, it and tr. They follow the wording around them, but no native speaker read them.

## Lines for files of others

### `apps/portal/src/pages/security/trust-page.astro` (needed for round 2, point 3)

Replace

```ts
  return redirectToPortalHomeAfterDisabled(Astro);
```

with

```ts
  return redirectToPortalHomeAfterDisabled(Astro, response.code);
```

and add a test beside it, `trust-page.test.ts`, which is red without the line:

```ts
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const pageSource = readFileSync(new URL('./trust-page.astro', import.meta.url), 'utf8');

it('hands over the code of the refusal, so a colleague without the role is not told that the page is off', () => {
  expect(pageSource).toContain('redirectToPortalHomeAfterDisabled(Astro, response.code)');
});
```

### `apps/docs/src/content/docs/features/portal.mdx`

- In the note "Turned off means genuinely off", after "is taken back to their proposals": `, with one line that says the page isn't switched on for their company,`
- In "## Dashboard", after the first paragraph: `Endpoint protection, security score, last backup, service and support open the page behind the figure when that page is switched on for the customer.`

### `apps/docs/src/content/docs/security/trust-center-portal-editing.mdx`

In the note under "What stays with you", replace "A customer whose save collides with yours sees the same kind of message and reloads." with:

`A customer whose save collides with yours keeps their changes: the page marks what you changed, and where you both changed the same field the customer chooses which version to keep before saving again.`

### Seen, not changed

`TrustPageEditor.tsx` writes the publish date in the server's language first and in the browser's language after that. With a browser that is not English, React reports a text mismatch (error 418) and draws the editor again. It was like this before.

## Release note

Customer portal: five rows of the dashboard open the page behind them when that page is switched on: Endpoint protection, Security score, Last backup verified, Service delivered (90 days) and Support. A page that is not switched on now says so instead of silently showing Proposals. The phone menu closes with Escape or a tap beside it. The trust page editor keeps the customer's changes when the provider has saved in the meantime. A document link from an email that still works is no longer called expired after a reload; the page asks to open the link in the email again. Trust pages that do not exist, and old document links, explain what to do next in the visitor's language, and three Portuguese sentences are gone from the Spanish document pages.

## Pull request text

**Title:** fix(portal): dashboard figures open their page, and trust pages explain themselves

**Body:**

Refs #14905

Customers could see numbers, notices and links in the portal that gave them no next step, and the trust page editor could throw their text away.

- **Dashboard:** the rows Endpoint protection, Security score, Last backup verified, Service delivered and Support are links. A row opens its page when the page is switched on for the company and holds what the figure counts. The whole line takes the tap; the label is the link.
- **Switched-off pages:** the redirect to Proposals leaves a mark, the layout shows one line, and the script takes the mark off the address, so a reload or bookmark stays quiet. The line shows only on Proposals, where the redirect ends. The redirect helper also takes the code of the refusal and has its own sentence for people who are not admin contacts.
- **Phone menu:** closes on Escape, on a tap outside and after a choice. Focus returns to the button.
- **Trust page editor:** a three-way merge keeps the customer's changes on top of the provider's newer version and marks what the provider changed. If both changed the email or the website, the customer chooses before anything is sent. A save whose answer is lost is not mistaken for a change by the provider, and text typed during a save stays.
- **Trust page not found:** still a 404, now with a sentence in the visitor's language, the same for an unknown address and a page that is not public.
- **Document links:** a link that the API refused says to ask for the documents again on the trust page. An address without the token (a reload, a tab the phone loaded again) says to open the link in the email again, because that link may still work; opened in the same tab it is read without a reload. The confirm page adds that somebody who already confirmed has nothing to do. Three Portuguese sentences in the Spanish copy are corrected, and a test compares every pair of languages.

**Tests:** all of `apps/portal` (162 files, 1890 tests), `astro check` without errors, `pnpm pre-pr` green. Looked at in Chromium at 360 and 1280 px with made-up API answers.

No API change, no migration, no new setting.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Round 2

| Point | Result | In short |
|---|---|---|
| 1 working link called expired | Fixed now | Without a token both pages say "Open the link in your email again."; "ask again" only for a link that the API refused. The confirm page adds "If you already confirmed, you don't need to do anything." in both cases. All 8 languages. |
| 2 line on every page | Fixed now | `arrivalNotice` in `lib/visibilityGate.ts` gives a line only on `/quotes`; any other page ignores the mark. |
| 3 colleague who is no admin contact | **One line in a file of others is needed** | Sentence, mark and layout are on the branch. `pages/security/trust-page.astro` must pass the code; it is not on the list of my files, so the line and its test are under "Lines for files of others". Until then the colleague reads the old sentence. |
| 4 dashboard page | Done | The lines are in, with the test. All five rows are links. |
| Texts | Done | Link to the session out of the pull request text, five rows named in the release note, iPhone step 7 in the browser list. |

**Deviations**
1. "Open the link again" has to work in the tab that is already open. There the browser changes only the part after `#` and does not load the page again, so the token was never read. Both pages now read it, and each opened link starts a fresh view.
2. **The sentence for admin contacts can be wrong in one case:** the API uses the same code when the page is the provider's own (`PARTNER_HOME_REFUSED` in `routes/portal/trustPage.ts`). An admin contact there would read "Only your company's admin contacts can open that page." Recommendation: a code of its own in the API; until one exists they read the sentence above.

**Checks on the last commit**

| Check | Result |
|---|---|
| All tests of `apps/portal` | 162 of 162 files, 1890 of 1890 tests passed |
| `npx astro check` | 363 files, 0 errors |
| `npx astro build` | built |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped |
| API tests | not run: nothing under `apps/api` changed |
| Review | one reviewer, one round: 4 findings. 3 fixed (things left over from the link before in the same tab), 1 is deviation 2 |

**Seen red first:** 12 tests for the four points (no "open again" in both views, no second sentence, a link opened in the same tab not read, the line on `/invoices` and others, no sentence for the role, dashboard page without `branding`), then 2 for the review. Those for the notice were red because the new function did not exist yet, not because of the old behaviour itself.

**Looked at in Chromium**, production build, made-up API answers, 360 and 1280 px, browser language es-MX: five links on the dashboard, the line on Proposals and none on Invoices with the same mark, both document pages without a token, with a refused one, after a reload and with the link opened again in the same tab. No sideways scrolling. The sentence for admin contacts was looked at with the line for `trust-page.astro` applied for the test only.
