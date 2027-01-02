# Ring texts, bright places in the dark theme and small leftovers

Branch `fix/ring-texts-and-bright-places`, from `origin/fix/shared-parts-joined-49`. No pull request is open.

| Point | Result |
|---|---|
| 1. Help of an update ring | Fixed now, in 8 languages and in `update-rings.mdx` |
| 2. "Reboot grace" in a policy | Fixed now; its two keys (`rebootGrace`, `h`) are gone from `policies.json` |
| 3. Bright places: accounting settings, tenant picker | Fixed now; both files are in `integrationColours.test.ts` |
| 3. Bright places: `LlmProviderCatalog.tsx`, `AiKillSwitch.tsx` | Left: taken out of the brief while the work ran (another package changes them). Never touched here |
| 3. `Pax8OrderBuilder.tsx`, white letters | Left: the finding does not hold, see "Deviations" |
| 4. Pale words of a domain being removed | Fixed now: no opacity, a neutral badge says "Removing…" |
| 5. Long model names | Fixed now, and the heading with the name of a connection |
| 5. Foot of the script import window | Fixed now |
| 6. Priorities of ticket categories | Fixed now |
| 7. Sentences on schedules | Fixed now, four values in 8 languages |

## Deviations

- **Pax8 (point 3).** The only `text-white` in the file (line 525) stands on `bg-amber-800`, not on the main colour. White reads well there in both themes (the slightly darker amber-50 already measures 6.9:1). `text-primary-foreground` would be 2.7:1 in the dark theme, so the change would make it unreadable.
- **Point 1.** The list of sources is "for example Linux, winget, Homebrew": a macOS update can come without a release date too. French, Spanish and Turkish name the fields by their labels now as well.
- **Point 2.** `policies.json` is not in the list "Yours"; the brief allows the key to go. `h` was used only by the same span.
- **Point 6.** The ticket pages show the partner's own name of a priority when there is one. So the page reads `/ticket-config` through the shared, cached `fetchTicketConfig`. Without an answer, or without the permission, the translated words are shown.
- **Point 5.** At 360 px and with the long names used here, the page was 367 px too wide. This file no longer adds to it. 110 px remain and come from the head of the partner settings (see "Lines for files of others").

## Checks

- Web tests: 859 of 3729 files ran, 17372 tests passed, 1 todo: the folders `configurationPolicies`, `integrations`, `scripts`, `settings`, `patches`, `locales`, `lib/i18n`, and all 233 test files that read the source from disk. After the last change of the texts: 68 files, 1586 tests passed.
- `npx astro check`: 0 errors, 0 warnings.
- `pnpm pre-pr`: 80 passed, 1 failed. The failure is `golangci-lint`: the machine has no `pcap.h`. No Go file changed.
- API, contract and integration tests: not run, no route or service changed.
- Review: one subagent, one round. It found that "After that" in the help of the deadline pointed to the wrong sentence; corrected in all languages. It also named macOS as missing from the list; answered with "for example".
- Browser: the changed pages with made-up API answers at 360 and 1280 px, light and dark, English and German, before and after.

## Seen red

36 tests before the changes, each for its reason: the help without the names of the fields (16), the reboot value in the policy (1), bright boxes and amber words at 3.56:1 in the accounting files (4), the opacity of the domain (1), the missing classes of the model names and of the import foot (2), English priorities in German and the missing own name (2), sweep words (10). The check on the order of the sentences in the deadline help was added with its correction and was not seen red.

jsdom has no layout, so the tests of point 5 check classes only. The layout itself was measured in the browser.

## To look at in a browser

1. Patches, Update Rings, New Ring: read both help texts in your language. No data needed. The deadline text is about two lines longer than before.
2. A configuration policy whose Patches tab names a ring: under the ring stand "Hold" and "Deadline" only.
3. Integrations, Accounting, dark theme, a connected Xero demo company without defaults: the notice and the "demo" badge are dark amber.
4. The same with a Xero login that covers two companies: the time limit is readable. For the expired state, wait until the limit has passed (not looked at here).
5. Partner settings, Sender Addresses, a domain just removed: all words are readable, the badge says "Removing…".
6. Partner settings, AI providers, a model with a name of 60 letters or more, at 360 px: the name breaks inside the card.
7. Scripts, Import bundle, 25 or more scripts, German or French, 360 px: the two buttons stand below each other.
8. Ticketing settings, Categories, German, a category with a default priority: "Hoch" in the row and in the list. Then rename a priority and look again.
9. An AI agent of the kind "patch", the section Schedules without a schedule: "No schedules yet."

## Decisions for the owner

1. Pax8 "Reconcile" button: keep the dark amber, or make it a normal main button (`bg-primary text-primary-foreground`)? Recommendation: keep it, it is readable.
2. The placeholder of the deadline field still says "No deadline", while an empty field means "overdue when the hold ends". Recommendation: change it to "0" or "When the hold ends" in a later step (`updateRingForm.placeholders.noDeadline`).
3. "Choose files" and "Choose folder" in the import window wrap to two tight lines at 360 px. The brief named only the foot. Recommendation: `min-h-10` and `flex-wrap` there too.

## Lines for files of others

- `apps/web/src/components/shared/PageHeader.tsx:57`: `max-w-prose text-muted-foreground` becomes `max-w-prose break-words text-muted-foreground`. A long partner name makes the partner settings 110 px too wide at 360. Then take its line out of `e2e-tests/narrow-windows/knownTooWide.ts`.
- `apps/web/src/components/settings/aiAgents/agentFields.tsx:214`: the label `flex items-center gap-1 text-sm` needs `min-w-0`, and the role name a `<span className="min-w-0 break-words">`. The drawer of an agent is 100 px too wide at 360 with long role names.
- `apps/web/src/components/settings/TicketPrioritiesTab.tsx:174, 204, 211`: `priorityConfig[p].label` is English in every language; use `translatedPriorityLabel(null, p, t)` from `tickets/ticketWorkbenchTypes`.
- `apps/web/src/locales/*/settings.json`, `aiAgentsPage.schedules`: `lastRun`, `tightenOnly` and `errors.agentNotPartnerWide` still speak of sweeps for every kind of agent.

## Release note

- The help of an update ring says from when the days count for patches without a release date, and that the hold needs Auto-approve.
- A configuration policy no longer shows a reboot grace that is not used.
- The accounting settings are readable in the dark theme, and so is a sending domain that is being removed.
- Long AI model names and the buttons of the script import fit on a phone.
- Ticket categories show priorities in your language, or with your own names.

## Pull request text

**fix(web): ring texts, bright places in the dark theme and small leftovers**

Refs #14905

- Update rings: the help of "Rollout order" and "Deadline" names the fields by their labels, says that the hold needs Auto-approve, and says from when the days count without a release date. The documentation no longer says that an empty deadline means none.
- Configuration policies: the Patches tab no longer shows the reboot grace of the ring, which nothing uses.
- Accounting settings and tenant picker: theme colours instead of fixed amber; both files are guarded by the colour test.
- Sending domains: a domain that is being removed keeps readable words and has a neutral badge.
- AI models: long names break. Script import: the buttons at the foot wrap.
- Ticket categories: the default priority has the words of the ticket pages, with the partner's own names.
- AI agents: the sentences on schedules fit every kind of agent.

Nothing changes about when a patch is installed, what an agent may do or what is stored.

Tests: web tests of the changed folders and all tests that read the source, `astro check`. Each correction has a test that failed before.

es-419, fr-FR, fr-CA, de-DE, and it-IT strings are machine-drafted pending native review
pt-BR strings are machine-drafted pending native review

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbus4tdWSV4M4T8nbfVa
