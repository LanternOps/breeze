# Handoff: signing in to the customer portal leads back to where the person was going

Branch: `fix/portal-sign-in-keeps-the-place`, from `origin/main` at `e9c57f19c6`. No pull request is open.

| Point | Result |
|---|---|
| P3. Signing in on the way loses the place | Fixed now. One part needs a file of others (see "Lines for files of others", 1) |
| P10. An invite that was already used reads as expired | Fixed now |
| P23. Errors in the sign-in forms are not read aloud | Fixed now, in all five forms. The focus on the first wrong field already worked; tests now hold it |

## What changed

- **P3.** `safeNextPath` takes its list from `PORTAL_PROTECTED_PREFIXES`. What stands after `#` on the sign-in page is checked on its own and appended after the checked path. The place goes along in the links between sign in, "Forgot your password?" and "Request access".
- **P3, email links.** When a reset link or an access request was sent, the place is also kept in `sessionStorage` (`portal-sign-in-place`). The reset page and the invite page use it if they open in the same browser tab. It is checked again when read, and deleted after use.
- **P10.** Heading "This invite link doesn't work", then "This link has expired or was already used. If you still need an account, ask your IT team for a new invite.", then "Already set up? Sign in".
- **P23.** `aria-invalid`, `aria-describedby` and `role="alert"` as in `NewTicketForm.tsx`.

## Deviations

1. `/account-disabled` is in `PORTAL_PROTECTED_PREFIXES`, but is still refused as a place to return to, as before. It would tell a person who just signed in that their access is off.
2. "The same browser window" means the same **tab**. Most mail programs open a link in a new tab, and then the place is not known there.
3. Also fixed, because it is the same loss in the same file: after a refused Microsoft or Google sign-in, the sign-in page had lost the place. It now puts it back into its address. The place also takes one decoding less on that way, so Microsoft, Google and password end on the same page.
4. Also fixed for P10: an invite that was used in a second tab while the form was open. After a 400 the form asks the API whether the invite still works, and shows the new page if not. This is one more request, only after a 400, and it counts towards the same limit (10 in 15 minutes). When that limit is reached, the form shows the API's text as before.
5. If what stands after `#` holds a space, a control character, a backslash or broken encoding, only that part is dropped. The page is kept.

## Checks

| Check | Result |
|---|---|
| All tests of `apps/portal` | 162 of 162 files, 1906 of 1906 tests passed |
| `npx astro check` | 361 files, 0 errors, 0 warnings, 32 hints |
| `npx astro build` | passed |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped |
| API tests, integration tests | not run: nothing under `apps/api` changed |
| Browser (Chromium, built portal, made-up API answers, 360 and 1280 px) | 46 of 46 checks passed, no console errors other than the expected 400 and 401 answers |
| Review | one reviewer subagent, one round. Two findings fixed (deviation 3), two are lines for files of others (1 and 2), one is a decision (1) |

The review read the first commit. The second commit, which fixes its findings, had no second review.

The browser checks: sign-in from `/agreements`, `/approvals#req-1`, `/payment-methods`, `/service`, `/documents` and `/network` back to the same address; the named request opens; another site is refused; forgot, back, request access and reset keep the place; focus on the first wrong field; used invite; an invite used up meanwhile; refused Microsoft sign-in followed by the password; no sideways scroll. `/service`, `/documents` and `/network` were answered with an error, so only their address was checked. The screenshots I opened: used invite (both widths), sign-in errors and request errors (360), reset errors (1280).

## What was seen red

- First round, before any change to the code: 59 of 162 tests in the 10 files failed.
  - The five missing pages were refused, and sign-in from `/agreements`, `/payment-methods` and `/approvals#req-1` went elsewhere.
  - The links had no `next`.
  - The used invite had the old text and no link.
  - The field errors had no `role="alert"`.
  - In `nextPath.test.ts`, the tests of the new functions were red only because the functions did not exist yet. This includes those with addresses of other sites.
- Second round: 4 of 17 tests in `LoginForm.test.tsx` failed (three places that ended elsewhere with Microsoft than with a password, and the refused sign-in).
- Never seen red on their own: the focus on the first field (it stood behind the missing `role="alert"`), and "a refused sign-in never brings back an address of another site" (it guards the new code).

## To look at in a browser

1. Real Microsoft and Google sign-in from `/login?next=%2Fapprovals#<id>`, accepted and refused. Needs: an organization with that sign-in set up, one person who is allowed and one who is not, one approval request.
2. The reset email opened in the **same** tab. Needs: a portal user with a password and working email. Start at `/approvals#<id>` signed out, take "Forgot your password?", open the link from the email in that tab, set the password, sign in. Expected: the request is open.
3. "Request access" with instant access, email opened in the same tab. Needs: a verified portal domain with self-registration on. Expected: after the password is set, the page from the start opens.
4. The five forms with a real screen reader: send each one empty. Expected: the error is read, and the field is announced as invalid together with its error.
5. An invite email that was used a week ago, with a real account. Expected: the new text and the sign-in link.
6. `/service`, `/documents` and `/network` after the sign-in with real data.
7. Firefox and Safari: sign in from `/approvals#<id>`. Only Chromium was used here.

## Decisions for the owner

1. **Places with a space in them.** The check refuses an address whose search part holds an encoded space (`/tickets?q=a%20b`), as before. The review found no page in the portal today that reads such an address. **Recommend** leaving it until one does.
2. **The place in the reset email itself.** A new tab or another device loses it. Carrying it needs the API. **Recommend** not doing it now: the original email still has the link.

One private note for the orchestrator: `apps/portal/src/lib/nextPath.ts`

## Lines for files of others

**1. `apps/portal/src/components/portal/VerifyAccessRequest.tsx`** (the page behind the "Request access" email). Its four links drop the place.

- Replace `import { withBase } from '@/lib/basePath';` with `import { useSignInLink } from '@/lib/nextPath';`
- Directly **after** the `useEffect` that removes the token from the address, and not before it:
  ```ts
  // After the effect above: the token must be gone before the address is read.
  const signInLink = useSignInLink({ remembered: true });
  ```
- `withBase('/request-access')` becomes `signInLink('/request-access')`, both `withBase('/login')` become `signInLink('/login')`, and `withBase('/forgot-password')` becomes `signInLink('/forgot-password')`.
- Test: with `sessionStorage['portal-sign-in-place'] = JSON.stringify({ place: '/approvals#req-1', at: Date.now() })` and the answer `existing_account`, the links end in `/login?next=%2Fapprovals#req-1` and `/forgot-password?next=%2Fapprovals#req-1`.

**2. `apps/portal/src/lib/session.ts`**, `redirectToLoginAfter401`. With an expired session, `/quotes` is sent to the sign-in page without a place. With the dashboard switched on, the person then lands there instead.

- `const home = pathname === '/' || pathname === DEFAULT_LANDING;` becomes `const home = pathname === '/';`
- Remove the constant `DEFAULT_LANDING`, which is then unused.
- `apps/portal/src/lib/sessionClearCoverage.test.ts:77` expects the plain sign-in page for `/quotes` today. Change that expectation to `/login?next=%2Fquotes`, or keep today's behaviour if it was meant.

**3. `apps/docs/src/content/docs/features/portal.mdx`**

- Under "Email notice for a public reply", replace "`next` is limited to known portal paths, so it cannot send someone off-site." with: "`next` is limited to the portal's signed-in pages, so it cannot send someone off-site. The place also survives **Forgot your password?** and **Request access** as long as the person stays in the same browser tab."
- Under "Portal invite email", after "The invite expires in 7 days.", add: "An invite works once. Opening it again later shows that the link has expired or was already used, with a link to sign in."

## Release note

**Customer portal: signing in leads back to where you were going.** Links to agreements, payment methods, service, documents and the network page now open that page after sign-in, and the link in an approval email opens the request it names. This also works after "Forgot your password?", "Request access" or a refused Microsoft or Google sign-in, as long as the person stays in the same browser tab. An invite that no longer works now says that it has expired or was already used, and offers the sign-in. Screen readers announce errors in the sign-in forms.

## Pull request text

fix(portal): signing in leads back to where the person was going

```markdown
## Summary

- After signing in, the customer lands on the page they opened. The allowed pages now come from `PORTAL_PROTECTED_PREFIXES`, so agreements, payment methods, service, documents and network are included, and the part after `#` is kept (`/approvals#<id>` opens that request).
- The place goes along through "Forgot your password?" and "Request access" in the same browser tab, and survives a refused Microsoft or Google sign-in.
- An invite that no longer works says "expired or was already used" and offers "Already set up? Sign in". It does not say which of the two it is.
- Errors under the fields of the five sign-in forms are announced and tied to their field.

A return address cannot lead to another site. The part after `#` is checked separately, only ever appended behind a checked path, and checked again when it comes from `sessionStorage`, where a place is kept for at most one hour. `/account-disabled` stays refused as a destination.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** customer portal sign-in pages

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: all of `apps/portal`, 162 files, 1916 tests; `astro check` without errors
- [x] Added new tests: addresses of other sites, `//`, backslash, encoded and control characters, also after `#`; every form for the place and for screen readers
- [x] Manual testing: built portal in Chromium at 360 and 1280 px with made-up API answers

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] Tried in Chromium
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Round 2

**The kept place now ends after one hour.** `apps/portal/src/lib/nextPath.ts` stores the place together with its time. A place older than one hour is ignored and removed, and so is a stored value without a time, with a time in the future, or one that cannot be read. A new reset or access request starts a new hour. The one hour is counted when the page reads the place, not while the page stays open.

**Seen red first:** 9 of 88 tests in `nextPath.test.ts`, against the code of round 1. The place was still served after the hour, and the unreadable values stayed in the storage. The tests "up to the hour" and "a new request starts a new hour" passed before as well; they hold the limit from the other side.

**Checks after the change**

| Check | Result |
|---|---|
| All tests of `apps/portal` | 162 of 162 files, 1916 of 1916 tests passed |
| `npx astro check` | 361 files, 0 errors, 0 warnings, 32 hints |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped |

The browser walk was not repeated in this round, and no second reviewer read the change.

**In this file**

- Pull request text: the two sentences are changed as asked and the link to the session is out. It also names the one hour and the new number of tests.
- "Lines for files of others", 1: the test for `VerifyAccessRequest.tsx` now uses the new stored form, with a time. The lines for the component itself are unchanged.
- "Lines for files of others", 2 (`lib/session.ts`) is not taken, as decided.
- The table "Checks" further up shows the state of round 1.
