| Point | Result | Where |
|---|---|---|
| **N14, name** | **fixed now** | `W/setup/OrganizationSetupStep.tsx`, `auth.json` |
| **N14, currency** | **fixed now** | `W/setup/RegionalSetupStep.tsx`, `SetupWizard.tsx`, `auth.json` |
| **N19** | **fixed now** | `W/setup/EnrollDeviceStep.tsx`, `auth.json` |
| **N4, server half** | **fixed now; completed in Round 2 (at the end)**. It has an effect once the web page sends the zone | `A/routes/auth/schemas.ts`, `register.ts`, `A/services/partnerCreate.ts` |
| N4, comment about the monitors | **fixed now** | `A/services/partnerCreate.ts` |
| N4, the rest | **left**, as the brief says (what the UTC of a site means is an open decision) | |

Branch: `fix/setup-wizard-first-weeks`, from `origin/fix/shared-parts-joined-23`. No migration, no pull request opened.

## What a person sees now

- **Step 2** has a first field "Your company". It offers the stored name, but never "Default Partner": then the field is empty, and Save asks for a name, with the focus in the field. The hint of the organization says what an internal team enters. The organization field no longer falls back to "Default Partner" either.
- **Step 3** sets the currency of the company and then, in a request of its own, of the organization from step 2. It reads that organization's currency right before, because the change must name the one it replaces. If only this last part fails, the message gives the reason, says that the rest is saved, and Save tries again. Skip stays possible.
- **Step 4** names no general lifetime any more. A token and a link each show "Works until …", from the answer of the server.

## Deviations and defaults taken

1. **N4 does not work on its own.** A registration is stored first (`A/services/pendingRegistration.ts`) and the account is created later by the click in the mail (`A/routes/auth/verifyEmail.ts`). Neither file was mine. `register.ts` already puts the time zone into the stored record.
2. **N19, the function of the dialog.** `formatTokenExpiry` in `AddDeviceModal.tsx` is not exported, and part of it is fixed English ("on …"). I used `formatDateTime`, which it and the dialog's own link text call.
3. **N19, downloaded installers.** Their answer is a file and has no date, so the step says only that installers stop working after a while.
4. **"UTC" from a browser is ignored**, like an unknown zone. It is what `browserTimezone()` says when it knows nothing, and the result is the same as today. Offsets such as `+05:30` are ignored too: `Intl` accepts them, but they are not zones. Names that browsers report but `Intl.supportedValuesOf` does not list (`Asia/Kolkata`) are accepted.
5. **A 403 on the company's name does not trap anybody in step 2**, which has no Skip: the reason is shown, and the next Save goes on without the name.
6. **When step 3 could not read the company**, the "USD" on the screen is a guess. The organization's currency is then changed only if the person chose one. The company's own currency is still written in that case, as before.
7. Step 3: a second press of Save no longer saves twice, and Save and Skip are off during the short "saved" message. Errors in steps 2 and 3 are announced to screen readers.
8. The text key `setup.organization.yourMsp` had no use left and is removed in all languages.

## Checks

All on the final state of the branch, nothing failed.

| Check | Ran |
|---|---|
| Web: `src/components/setup/` and `src/lib/i18n/` | 30 of 30 files, 482 tests passed |
| Web: every test that reads the source from disk | 213 of 213 files (of 3,526 web test files), 4,891 tests passed, 1 todo |
| `npx astro check` in `apps/web` | 6,988 files, 0 errors, 0 warnings, 513 hints |
| API: tests of the changed routes and service and of the code that uses them | 51 of 51 files, 3,189 tests passed |
| API: contract tests | 266 of 266 files, 8,995 tests passed |
| API: integration tests with real Postgres and Redis (`registerPartnerMfaPolicy`, `pendingRegistrationSupersede`, `emailRecoveryRegistration`, `builtInMonitors`) | 4 of 4 files, 41 tests passed |
| `pnpm pre-pr` | 69 passed, 0 failed, 0 skipped |

Not run: the full web and API suites, the other integration tests, and the browser (E2E) tests.

### Seen red before the fix

- N4: 6 tests (the time zone is kept, stored, and written to company and site). The "ignored" cases were green before, too; they are guards.
- N19: 3 tests (the "24 hours" text, the date of the token, the date of the link).
- N14, currency: 7 tests. N14, name: 11 tests.
- After the review: 3 tests (the company's message on an unrelated error, another name after a 403, the guessed currency).

### Review

One reviewer read the finished difference: 6 findings. Five are fixed: the company's message on unrelated errors, no way to try another name after a 403, the guessed currency, "you just created" for an organization that the server had created, and two Turkish words for one thing. The sixth, that nothing sends the time zone yet, is line 1 below.

## To look at in a browser

Nothing was looked at in a browser. Needed: a fresh self-hosted stack whose first administrator has not finished the setup.

1. `/setup`, step 2, fresh data: "Your company" is empty, and "Default Partner" is nowhere. Save without a name: message below the field, focus in the field.
2. Enter "Example MSP" and an organization, save, press Back: both names are there.
3. Step 3: choose EUR, save. Then create an invoice for that organization: it is in EUR, and the seller is "Example MSP".
4. Step 3 with the request `PATCH /orgs/<id>/billing-settings` blocked in the developer tools: the message says what is saved. Unblock it and save again: the wizard goes on.
5. Step 4, tab "CLI Commands": "Works until …" is about 30 days from now, with the default settings. Tab "Download Installer", "Generate Shareable Link": the date below the link.
6. Steps 2 to 4 at 375 px width and in German (the longest texts), light and dark.
7. After the lines of others are in, on a stack with open registration (hosted mode): register with the browser in the zone America/Denver, confirm by mail. The company and the site "Main Office" have America/Denver.

## Decisions for the owner

1. **The first organization and site keep the names "Default Organization" and "Default Site" if nobody changes them in step 2.** They are offered like any stored name, and the organization's name is printed on invoices as the customer. Recommendation: treat them like "Default Partner" and ask. It was not in the brief, so nothing is changed.
2. **Open from the brief:** whether the UTC of a site means "not set". New registrations no longer depend on it once the lines below are in; sites that exist do.

## Lines for files of others

All three code changes below were applied here for a moment, tested, and taken out again. With 2 and 3, a registration over HTTP against a real database wrote America/Denver to company and site, and an unknown or missing zone gave the result of today (3 of 3). With 1, `auth.test.ts` and `PartnerRegisterPage.test.tsx` passed (183 of 183).

**1. `apps/web/src/stores/auth.ts`** (the sender), and its test

```ts
// with the other imports of '@/lib/…'
import { browserTimezone } from '@/lib/defaultTimezone';

// in apiRegisterPartner, the body
body: JSON.stringify({ companyName, email, password, name, acceptTerms: true, timezone: browserTimezone(), ...(signupIntent ? { signupIntent } : {}) })
```

`defaultTimezone.ts` imports `stores/auth`, so this is an import cycle. It is harmless, because both sides use the other only inside functions.

`apps/web/src/stores/auth.test.ts`, in `describe('apiRegisterPartner recovery action')`. The existing `toEqual` on the whole body needs `timezone: expect.any(String)`. New test:

```ts
it('sends the time zone of the browser with a registration', async () => {
  const doFetch = vi.fn().mockResolvedValue(makeResponse({ success: true, message: 'ok' }));
  vi.stubGlobal('fetch', doFetch);
  const zone = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
    .mockReturnValue({ timeZone: 'America/Denver' } as Intl.ResolvedDateTimeFormatOptions);
  await apiRegisterPartner('Acme', 'jane@example.com', 'pw', 'Jane');
  zone.mockRestore();
  expect(JSON.parse(doFetch.mock.calls[0]![1].body)).toMatchObject({ timezone: 'America/Denver' });
});
```

**2. `apps/api/src/services/pendingRegistration.ts`**, in `interface PendingRegistration`, after `signupUserAgent`

```ts
  /** IANA zone of the browser at sign-up, already checked. Goes to the company and its first site. */
  timezone?: string;
```

**3. `apps/api/src/routes/auth/verifyEmail.ts`**, in the call of `createPartner`, after `purchaseSelection,`

```ts
    timezone: rec.timezone,
```

**4. `apps/docs/src/content/docs/features/setup-wizard.mdx`**, steps 2 to 4

```md
2. **Organization** -- Enter the name of your company, your first organization and its first site. Your company's name is printed on quotes and invoices and named in invitations. The organization is usually your first client. An internal IT team enters its own company in both fields.

3. **Regional** -- Set the default language, time zone, and currency for your company and your own user preferences. The time zone is also applied to the site, and the currency to the organization, from the step before. This step can be skipped.

4. **Install Agent** -- Install the Breeze agent on your first endpoint. Download an installer, create a link to share, or copy a command with an installation token. A link and a token show the date until which they work.
```

**5. `apps/docs/src/content/docs/reference/regional-settings.mdx:35`**: replace "(the setup wizard also asks for it during the Regional step)" with

```md
(the setup wizard also asks for it during the Regional step, and applies it to the first organization, too)
```

**6. `apps/docs/src/content/docs/reference/partner-management.mdx`**, below the request body of `POST /auth/register-partner`, only together with 1 to 3

```md
`timezone` is optional: the IANA time zone of the browser, such as `America/Denver`. It is written to the company and to the first site. An unknown value is ignored and never refuses the registration. Without it, the site is on UTC.
```

## Release note

**Setup wizard.** The wizard asks for the name of your company. Completing step 2 replaces "Default Partner" on quotes, invoices and invitations. The currency you choose also applies to the first organization, so its first invoice is in that currency. The last step shows until when an installation token or a link works, instead of "24 hours". Servers that are already set up do not change: check the company name under **Settings → Partner** and the currency in the billing settings of each organization.

(Only once the web page sends the time zone, see Round 2: **Registration.** A new company and its first site start in the time zone of the browser, instead of UTC.)

## Pull request text

fix: the setup wizard asks for the company, sets one currency, and shows real expiry dates

```md
## Summary

- Step 2 of the setup wizard asks for "Your company" and saves it. Completing step 2 replaces "Default Partner" on quotes, invoices and invitations.
- Step 3 also sets the currency of the first organization, because an invoice takes the currency of its organization. If only that part fails, the step says what is saved and can be tried again.
- Step 4 shows the real end of a token and of a link, instead of "24 hours".
- The server takes the time zone of the browser with a registration (`timezone`, optional, in `POST /auth/register-partner`) and writes it to the company and its first site. The web page sends it with a later change; until then a new company starts as before. Only names of the form `Area/Place` are taken, anything else is ignored and never refuses the registration.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the first-run setup wizard; partner registration

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests
- [x] Existing tests of the changed folders, routes and services pass
```

## Round 2

Same branch, `fix/setup-wizard-first-weeks`, one new commit. Where this section and the text above differ, this section counts. The pull request text and the release note above are already corrected.

| Point | Result | Where |
|---|---|---|
| 1. The stored zone reaches the account | **fixed now** | `A/services/pendingRegistration.ts`, `A/routes/auth/verifyEmail.ts` |
| 2. The comment "What is kept" names the time zone | **fixed now** | `A/services/pendingRegistration.ts` |
| 3. Only zones with a `/`, without `Etc/` and `SystemV/` | **fixed now, but the rule is not enough for PostgreSQL** (see below) | `A/routes/auth/schemas.ts` |
| 4. OpenAPI and the reference name `timezone` | **fixed now** | `A/openapi.ts`, `D/reference/partner-management.mdx` |
| 5. The sender in `stores/auth.ts` | **left**, as the brief says | |
| Corrections of the pull request text and the release note | **done above** | |

Lines 2, 3 and 6 of "Lines for files of others" are in now. Lines 1, 4 and 5 are still for others.

### Before the sender goes in: PostgreSQL does not know some names that browsers send

The rule of point 3 is built exactly as asked. I compared it with the database: of the names with a `/` that Node's `Intl` lists, 18 are refused by `pgvector/pgvector:pg16`, the default image in `.env.example`. For example, `now() AT TIME ZONE 'Asia/Calcutta'` gives `time zone "Asia/Calcutta" not recognized`. `US/Pacific` is refused, too.

- **Who is affected:** `Asia/Calcutta` is the name that Node's `Intl` lists for India; `Asia/Kolkata` is not in its list. Browsers with the same data can be expected to report it, which was not checked in a browser.
- **What would break:** the customer portal gives the zone to SQL (`A/services/portal/patchReadModel.ts:16-20`, `serviceReadModel.ts:550-551`). Read in the code, not run.
- **Today:** registration writes no zone, because nothing sends one. Step 3 of the wizard can already store such a name, because it offers the zone of the browser.

**Decision for the owner.** Recommendation: before the sender is added, translate the old names to the current ones in `canonicalizeTimezone` (`packages/shared/src/utils/timezone.ts`), which this check and the browser's side both use. Registration, wizard and settings are then right together. The file is not mine, so nothing is changed there. The 18 names:

```ts
const CURRENT_ZONE_NAMES: Record<string, string> = {
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
};
```

Checked with the same image: it knows all 18 new names and none of the 18 old ones. With this change, the test "keeps Asia/Calcutta" in `schemas.test.ts` has to expect `Asia/Kolkata`. A list of zones to choose from that still offers an old name must show the stored new one as selected; check that in the same change.

### Smaller notes

- `Etc/` and `SystemV/` are recognized in any letter case, because `Intl` accepts `etc/gmt+5` as well.
- A new small test file, `A/openapi.registerPartner.test.ts`, checks the documented body.

### Seen red before the fix

10 tests: 8 zones that are ignored now (`PST`, `GMT`, `ECT`, `PST8PDT`, `SystemV/…` and `Etc/…`, each also in small letters), the stored zone that reaches `createPartner`, and the documented body. Two tests were green at once and are guards: a record without a zone, and the zone that stays in the stored record.

### Checks

| Check | Ran |
|---|---|
| API: tests of the changed routes and services and of the code that uses them, and all contract tests, in one run | 321 of 321 files, 11,674 tests passed |
| API: the integration tests of round 1, with real Postgres and Redis | 4 of 4 files, 41 tests passed |
| `pnpm pre-pr` | 69 passed, 0 failed, 0 skipped |

Not run: the web tests and `astro check` of `apps/web` on their own, because no web file changed; the full API suite; anything in a browser. No second reviewer read this round.
