| Point | Result |
|---|---|
| N22, a billing colleague lands on an empty page | fixed now |
| N9, "Add Device" on the dashboard does nothing without the permission | fixed now (the dashboard only, as decided) |
| N15, the way to the phone app on Trusted devices | fixed now (the phone page only, as decided) |

Branch: `fix/dashboard-first-weeks`, from `origin/fix/shared-parts-joined-23`. Two commits.

## What changed

- **N22** (`DashboardPage.tsx`): a person without `devices:read`, `alerts:read` and `audit:read` gets one `EmptyState` with the pages of the left menu that they can open. The list and the checks are the menu's own (`topLevelNav`, `navSections`, `footerNav`, `isNavEntryVisible`), and the pages of extensions are in it too. Partner Billing sees Action approvals, Quotes, Contracts, Agreements, Invoices, Product Catalog and Settings.
- **N9** (`KpiStrip.tsx`): the button and its description need `organizations:write`, the permission that the dialog asks for. Without it: "No devices that you can see yet. Ask an administrator to add one." While the permissions are not known, only "No devices enrolled yet" shows.
- **N15** (`MobileDevicesPage.tsx`): with no phone listed, a button to the App Store, "Android: not published to Google Play yet.", and for a server of one's own the address to enter (`resolveApiOrigin()` in `stores/auth.ts`).

## Deviations

1. **The role decides in N22, not the refused reads.** The first version waited for a 403 from every card. The reviewer showed that a refusal can have another cause (an address that is not allowed) and that one failed refresh took the links away. Now the page needs: permissions known, none of the three above, the first answers in, and no card with data.
2. **Hosted or own server** is read from `features.billing` of `/config`, as `BuyCreditsLink` does; there is no other signal in the web app. If that read fails, the address shows, because its sentence begins "If Breeze runs on your own server".
3. **"Custom server" stays English in all languages**, because the phone app has that label in English only.
4. **Of the Android text only the fact is used**, not the build instructions.
5. **Six existing dashboard tests have a changed mock of the auth store**: it now honours selectors and has `getState` and `subscribe`, which the menu's modules read when they load. Their assertions are unchanged.
6. Wisp is left out of the links when the server has it off; the menu shows it there with a lock.

## Checks

All on the final commit:

| Check | Result |
|---|---|
| Web tests: all of `components/dashboard`, `components/account`, `src/locales`, `src/lib/i18n`, and the 213 test files that read the source from disk | 258 of 258 files passed, 5,560 tests, 1 todo |
| `npx astro check` in `apps/web` | 6,989 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 70 passed, 0 failed, 0 skipped |

No new word is equal to English, so no count in `translationCoverage.test.ts` changed.

API tests, contract tests and integration tests were not run: nothing under `apps/api` changed.

**Seen red first**
- 9 of the new tests before any code: the links (2), the waiting for answers and for permissions (2), the two texts of the device strip (2), the App Store link and the address (3).
- 6 more after the review, before its fixes: a failed refresh took the links away (1), everything refused to a person who has a card permission (4), Breeze AI for Office and extension pages missing (1).
- `no-bare-hash-anchor.test.ts` failed on the new links; they now use `claimSamePageHashClick`.

**Review:** one reviewer, one round, four findings. Three are fixed (1 above, failed refresh, missing menu entries). The fourth is decision 1 below.

## To look at in a browser

Nothing was looked at in a browser.

1. `/` as Partner Billing. Data: a user with that role who has opened no record yet. The links stand under the greeting, each opens its page, and no skeleton or second state flashes after them.
2. The same page at 375 px wide, in German, and in dark mode. The links wrap and nothing scrolls sideways.
3. The same page with the keyboard: Tab goes through the links in order with a visible focus ring.
4. `/` as Partner Technician in a partner without devices: the sentence, no button. The same as Partner Admin: the button opens the Add device dialog.
5. `/account/devices` on a self-hosted server, user without a paired phone: App Store button, Android sentence, the server's address. Enter that address in the iPhone app under "Custom server" and sign in.
6. `/account/devices` on the hosted service, user without a paired phone: no address.

## Decisions for the owner

1. **Should the page links stay once "Recently viewed" has an entry?** As decided, they show only when no card can be drawn. After a billing colleague opens one quote, "Recently viewed" is a card, and the links are gone. *Recommendation: keep the links and draw "Recently viewed" under them.* It is a small change in `DashboardPage.tsx`.
2. **Org Admin reads "Ask an administrator to add one"**, because the role has no `organizations:write`. *Recommendation: settle it with D5, whether more roles may add devices.*
3. **A person who has a card permission but is refused everywhere still sees a blank page**, as before. *Recommendation: an own point, with the shared `AccessDenied`.*

## Lines for files of others

- `apps/docs/src/content/docs/features/mobile.mdx`, "Trusted Devices", after "where a device can be revoked.":
  `With no phone paired, the page links the App Store and, on a self-hosted server, shows the address to enter in the app.`
- `W/alerts/AlertsPage.tsx:977-985` still has the link without a check on this branch. `W/organizations/record/OrgDevicesTab.tsx` has the check already.

## Release note

- The dashboard no longer looks empty for roles without access to devices, alerts and the audit log, such as Partner Billing. It lists the pages they can open.
- Without permission to add devices, the dashboard says to ask an administrator and no longer shows an Add Device button that did nothing.
- Account → Trusted devices now links the iPhone app, says that Android is not on Google Play yet, and shows the server address to enter on a self-hosted install.

## Pull request text

**Title:** fix(web): the dashboard without devices or permissions, and the way to the phone app

**Body:**

Three first-week dead ends in the web app:

- **Dashboard for roles without any card** (such as Partner Billing): it was a greeting and nothing else. It now lists the pages of the left menu that the person can open, with the menu's own checks. It appears only when the permissions are known, hold none of `devices:read`, `alerts:read` and `audit:read`, and the first answers are in. A failed refresh does not take it away.
- **Add Device on the dashboard**: it showed for everybody, but the dialog opens only with `organizations:write`. Without that permission the strip now says "No devices that you can see yet. Ask an administrator to add one."
- **Trusted devices without a phone**: it said "Install the Breeze mobile app" with no link. It now links the App Store, says that Android is not published yet, and on a self-hosted server gives the address to enter in the app.

All new texts are in the 8 languages. No API change, no migration, no new setting.

**Tests:** new `DashboardPage.noCards.test.tsx`, and new cases in `KpiStrip.test.tsx` and `MobileDevicesPage.test.tsx`. Six dashboard tests have a fuller mock of the auth store with unchanged assertions.

Refs #14905
