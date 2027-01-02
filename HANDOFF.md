# Administration after the walk

Branch `fix/administration-after-the-walk`, from `origin/fix/shared-parts-joined-46`. No pull request opened.

| Point | Result | Where |
|---|---|---|
| WA8 | **Fixed now.** Both codes of an administrator read as words in 8 languages, the same before and after a read. The typed reason is not in the row's answer, see "Typed reason" below. | `serverCodeLabels.ts`, `TrustQueue.tsx` |
| WA18 | **Fixed now** on the trust queue and the sending domains, with the new shared view `W/admin/PlatformAdminOnly.tsx`. The other pages belong to others: lines below. | `TrustQueue.tsx`, `SendingDomainsAdmin.tsx` |
| WA12 | **Fixed now** on both pages. | `ResetPasswordForm.tsx`, `PartnerRegisterForm.tsx` |
| WA15 | **Fixed now** with the decided class. It has a side effect: decision 1. | `SendingDomainsAdmin.tsx` |
| WA14 | **Fixed now.** "Issues" is in view at 1280 and 1024 px in all 8 languages. | `AdminAccountsDrawer.tsx` |
| WA17 | **Fixed now**, all four texts. | `admin.json`, `auth.json` |
| WA19 | **Fixed now.** | `W/admin/system/SystemPage.tsx` |

## Deviations

1. **WA19, file name.** There is no `W/admin/AdminSystemPage.tsx`. The page is `W/admin/system/SystemPage.tsx`; I changed that one. `pages/admin/system.astro` is unchanged and still reads `?tab=`, so the server draws the right tab of an old link.
2. **WA8, directly after Restrict.** Until now the row showed the typed words until the next read and then the code. It now shows the words for the code at once. One old test expected the typed words and was changed.
3. **WA12, a fault of my own, found in the browser and repaired.** With the check on leaving, the message of the reset page moved the "sign in" link down by 24 px while the mouse button was down, and the click was lost. A press on the link now leaves the focus in the field. The sign-up page has had the same fault since before this branch (48 px); it is offered below and not changed.
4. **WA12, read out.** The messages of the reset page have `role="alert"` now, because they appear after the focus has moved on.
5. **WA14, more than the column.** With the organization under the device, "Issues" was still up to 46 px (English) and 156 px (German) outside the panel, because names did not wrap. User, device and organization names wrap now, in columns of at least 8 rem.
6. **WA17, a test of another page.** `TrustActionPage.test.tsx` expected "not recorded"; that page takes the same words, so its one assertion changed. The page itself is unchanged.
7. **WA17, word order.** The source reads "no source recorded", not "source not recorded": the page of the trust link puts "Signup IP classified by" in front of it.
8. **History.** I rewrote this branch several times (my own commits only), so that each point stays one commit.

### Typed reason (WA8)
It is stored only in the audit log: `setTrustState` in `apps/api/src/services/partnerTrust.ts` writes it into the entry's `details.reason`, and a restore writes `details.operatorReason` and the restore reason on the fraud flag. `partners.trust_reason` holds only the code, and `mapTrustQueueRow` gives only that. The smallest change of the answer is one more field, for example `trustReasonText: string | null`, which the queue's route fills from the newest `partner.trust.restricted` entry of the partners on the page. No migration is needed for that.

## Checks

| Check | Result |
|---|---|
| Web tests: the folders `W/admin`, `W/auth`, `W/security`, every test that reads the source from disk, `translationCoverage.test.ts` | 384 of 384 files, 8,400 tests passed, 1 todo; run on the finished branch |
| `npx astro check` | 0 errors, 0 warnings, 532 hints |
| `pnpm pre-pr` | 80 of 81 passed. `golangci-lint` stopped because the C header `pcap.h` was missing on the machine; with `libpcap-dev` installed the same command, run alone, gives 0 issues. The branch changes nothing under `agent/`. |
| Production build | succeeds |

`MFASetupForm.keyboard.test.tsx` ("takes 123456 after 123456 was refused") failed once in a run of the folder and passed in three runs alone and in both full runs. This branch does not touch that form; I take it for a test that depends on time, and did not look for the cause.

Not run: the complete web suite, the end-to-end tests. Node was 22.24.0, the repository pins 22.23.4.

No file under `apps/api` changed, so no API, contract or integration test was due.

### Seen red first
- WA8: the typed words after Restrict, and the old code after Restore (2 tests).
- WA12: no rule after leaving the field; the rule still red although met; "do not match" still there after the first password was corrected; the message after a press on the link; no `role="alert"`.
- WA14: the organization as a column. That "Issues" is inside the panel was measured in a browser only, jsdom has no layout.
- WA15: the classes of the cell only; the layout was measured in a browser.
- WA17: each old text; the German sentence as a whole.
- WA18: 403 told to sign in, no title. 401: the missing `role="alert"` and title.
- WA19: no hash after a change of tab, no rewrite of an old link, and `?tab=deprecations#top` opening Connections.

### Measured in a browser
Two production builds (before and after) with made-up answers, at 360, 768, 1024 and 1280 px, English and German, light and dark: 9 pages and states, 144 views on each side. After the repairs the changed pages were measured again.

| Page | Before | After |
|---|---|---|
| Trust queue, reason | the bare codes `admin:restrict` and `admin:fraud_flag_restore`, in both languages | "Restricted by a platform administrator", "Restored by a platform administrator after a billing fraud flag" |
| Trust queue, sending domains without the right | one line "Sign in as a platform admin", no title | title, "Access denied", the sentence |
| Sending domains, `mail005.example.com` | 3 lines at 768, 2 to 3 at 1024, 1 at 1280 | 1 line at each width |
| Sending domains, part of the table outside its frame | 0 px | see decision 1 |
| Accounts drawer, end of "Issues" past the panel, 1024 and 1280 | 292 px (en), 401 px (de) | 0 px in all 8 languages, also with long names without a hyphen |
| The same at 768 | 420 px (en), 529 px (de) | 0 px (en), 70 px (de) |
| The same at 360 | 828 px (en), 937 px (de) | 368 px (en), 478 px (de): the table scrolls sideways |
| Reset page, field left with `password` in it | nothing | the rule, in red |
| Sign-up page, `A1` added to it in the field | still red | not red |
| System page, `?tab=health`, then another tab, then Back | left the page | returns to Health; the address is `/admin/system#health` from the start |

No changed page is wider than the window, except the Health tab at 360 px: 9 px (en) and 21 px (de) too wide. That comes from the tab's own content, which I did not change.

### Review
One reviewer read the difference: 9 findings, none that blocks. Taken: names without a break point in the drawer, `role="alert"` on the reset page, a foreign hash beside `?tab=`, two untrue descriptions. The rest is offered below.

## To look at in a browser

1. `/admin/trust-queue` as a platform administrator, with one partner restricted and one restored by an administrator: the words in "Reason". Restrict another one: the words stand there at once and stay after a reload.
2. The same page and `/admin/sending-domains` as a signed-in person who is no platform administrator: title and "Only platform administrators can open this page."
3. `/admin/sending-domains` at 1024 px with one long domain without a hyphen: decision 1.
4. `/security/admin-audit#accounts=all` with all organizations selected and an account with two issues, at 1024 px.
5. `/reset-password?token=…`: type `password`, press Tab: the rule. Go back and add `A1`: it goes. Then press "sign in" with the focus in a field: the page changes at the first press.
6. `/register-partner` with registration open: the same with the password.
7. `/admin/system?tab=health`: opens Health, the address becomes `#health`. Change the tab, press Back.
8. `/reset-password` in German: "Zurück zur Anmeldung".

## Decisions for the owner

1. **Sending domains: how far may a long domain widen its column?** With the decided `break-words` a part without a hyphen stays whole and widens the column for all rows. Outside the frame at 1024 px (to be scrolled to): 54 px with an ordinary name with hyphens, 169 px with `mail.northwindharbourlogistics.example.com`, 317 px with a part of 50 letters; "Status" and the numbers then lie under the buttons. With `[overflow-wrap:anywhere]` in place of `break-words` it is 45 px in each case, and `mail005.example.com` still stands on one line. **Recommendation: change it**, one word in `SendingDomainsAdmin.tsx` and in its test.
2. **Typed reason in the trust queue.** **Recommendation: add the field described above** in a package for the API. The audit log has it until then.
3. **The way back on the reset page in four more languages.** The same fault as in German: fr-FR "Retour à Connexion", fr-CA "Retour à ouvrir une session", it-IT "Torna a accedi", tr-TR "Geri dön oturum aç". Only German was named in the brief, so I left them. **Recommendation: take the lines below**, after a look by someone who speaks them.

## Lines for files of others

**WA18, the same view on the other pages.** `import { PlatformAdminOnly } from './PlatformAdminOnly';` and, in place of the block that is returned today:

| File | Line |
|---|---|
| `W/admin/LlmProviderCatalog.tsx:517` | `return <PlatformAdminOnly icon={<Cpu className="h-5 w-5" />} title={t('admin.llmProviderCatalog.title')} testId="llm-catalog-requires-platform-admin" />;` |
| `W/admin/AiModels.tsx:301` (no title today) | `return <PlatformAdminOnly title={…the title of the page…} testId="ai-models-requires-platform-admin" />;` |
| `W/admin/AiKillSwitch.tsx:128` | `return <PlatformAdminOnly icon={<Power className="h-5 w-5" />} title={t('admin.aiKillSwitch.title')} testId="ai-kill-switch-requires-platform-admin" />;` |
| `W/admin/ThirdPartyCatalog.tsx:371` | `return <PlatformAdminOnly icon={pageIcon} title={t('admin.thirdPartyCatalog.title')} testId="catalog-requires-platform-admin" />;` |
| `W/admin/WispAdminPage.tsx:347` | `return <PlatformAdminOnly {...heading} testId="wisp-admin-locked" />;` |
| `W/admin/PatchAdvisoriesAdmin.tsx:250` (no title today) | `return <PlatformAdminOnly title={t('patchAdvisories.title')} testId="patch-advisories-unauthorized" />;` |

Their own keys for it (`…platformAdmin.*`, `…requiresPlatformAdmin`, `patchAdvisories.unauthorized`) then go from the 8 language files, and their tests change with them.

- `W/admin/TrustActionPage.tsx:123` still tells a signed-in person (403) to sign in. Split it: `if (response.status === 401) { setState({ kind: 'unauthorized' }); return; }` and `if (response.status === 403) { setState({ kind: 'forbidden' }); return; }`, and at line 205 `if (state.kind === 'forbidden') return <PlatformAdminOnly title={…} testId="trust-action-forbidden" />;`.
- Right already, with title and sentence: `PreviewFeaturesAdmin.tsx`, `MonitorConversionAdmin.tsx`, and the three tabs of the system page. `QuarantinedDevices`, the connected apps, the user's devices and the deletion requests ask for other rights than platform administration and were left alone.

**WA19, links that still say `?tab=`** (they work, through the rewrite):
- `L/lib/palettePages.ts:154-155`: `/admin/system#deprecations` and `/admin/system#health`; then `L/lib/paletteEntries.test.ts:72` loses `'/admin/system': '?tab='`.
- `L/pages/settings/system/deprecations.astro`: `return Astro.redirect('/admin/system#deprecations', 301);`; then `L/lib/__tests__/systemPageRoutes.test.ts:14` changes with it.
- Documentation, `docs/operations/MONITORING.md:31`: `/admin/system#health`.

**WA12:**
- `W/auth/PasswordInput.tsx:23`, on the eye button: `onMouseDown={(event) => event.preventDefault()}`. A press on it counts as leaving the field today, so the rule appears while the person still types.
- `W/auth/PartnerRegisterForm.tsx:334`, on the "Sign in" link, the same attribute: the first press is lost there when a field with a fault has the focus (measured, before and after this branch).

**WA14:** `W/security/adminAccounts.tsx`: nothing sets `AccountRow.organization` any more. To delete: the field, `severalInView`, `showOrganization`, the heading and the cell of that column, and the import of `RowOrganization`.

**WA17:**
- `W/admin/TrustQueueList.tsx:205`: without a number the line reads "ASN Not available". `{row.signupIpAsn != null && <div className="text-xs text-muted-foreground">ASN {row.signupIpAsn}</div>}` leaves it out.
- `auth.json`, `resetPassword.form.backTo` and `common.signInLower`: fr-FR and fr-CA "Retour à la" + "page de connexion"; it-IT "Torna alla" + "pagina di accesso"; tr-TR "Geri dön:" + "oturum açma sayfası".
- `es-419/admin.json:86`: "Estáis todos atrapados." means "You are all trapped". Better: "Todo está al día."

## Release note

- The partner trust queue says in words when a platform administrator restricted or restored a partner.
- The trust queue and the sending domains tell a signed-in person without the right that the page is for platform administrators, instead of asking them to sign in.
- The reset and sign-up pages show the password rule when you leave the field, and remove it as soon as it is met.
- Sending domains are no longer broken in the middle of a word when there is room.
- The issues of an administrator account stay in view when all organizations are selected.
- The tabs of the system page work with Back, reload and copied links.

## Pull request text

**fix(web): repair administration and password pages after the walk**

Refs #14905

- **Trust queue:** what an administrator did reads as words in all languages, directly after the action and after a reload. An address without a source says "no source recorded".
- **No right:** the trust queue and the sending domains show one shared view, `PlatformAdminOnly`: the title of the page and the sentence that it is for platform administrators. A person who is signed out still goes to the sign-in page. Nothing changes about who may do what.
- **Passwords:** the reset page and the sign-up page check a field when it is left, and remove the message as soon as the rule is met. The German way back reads as one sentence.
- **Sending domains:** a domain is no longer broken at any letter.
- **Administrator accounts:** the organization stands under the device, and long names wrap, so the issues stay inside the panel.
- **System page:** the tab is in the hash. An old link with `?tab=` opens its tab and is rewritten in place.

**Tests:** one per point, seen failing first. Each changed page was compared before and after in a browser at 360, 768, 1024 and 1280 px, in English and German, light and dark.

No setting, migration or API change.
