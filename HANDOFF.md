# Handoff: page review, Billing, marks from code (#14918)

- PR: #14979, https://github.com/LanternOps/breeze/pull/14979
- Branch: `feature/14905-ui-coherence-page-review/wave-14918`, head `b039177e76`
- State: open, not merged; issue not closed; nothing filed.
- Result: 10 page files and the area README. 88 findings (33 of cost A: 20 A/S, 13 A/M) and 9 shared faults.
- By "Belongs to": this area 65, S1 15, F4 8. Shared faults: this area 5, S1 2, F4 2.

## The five findings that matter most

1. `/billing/invoices` F1: the filter "Issued from / Issued to" does nothing. The page sends the dates, the API accepts them, the read ignores them.
2. `/billing/invoices` F2 and F3, `/billing/quotes` F1 and F2, `/contracts` F1 and F2: the lists stop at the newest 50 without saying so, a search for an older record says there is no match, and the money totals ("Outstanding", "Out for signature", "Est. monthly recurring") count only those rows.
3. `/contracts` F3: when the currency report cannot be read, it shows the error and also "No currency mismatches. Every contract is stamped in its organization's billing currency."
4. `/billing/invoices/[id]` F1 and F2: after a payment or a void, a failed re-read keeps the old balance without a word; the payments card says "No payments recorded." while it reads or when the request fails on the way.
5. `/billing/quotes/[id]` F1 and F2: a failed read of the agreement templates says "No agreement templates yet"; the catalog note says "search to find the rest", but the search covers only the first 200 items (contracts and invoices have the same limit, without the note).

## Findings I was unsure about

- `/billing/invoices/[id]` F3 (device appendix box): needs a failed read of the partner default together with a default that is on. True in code, rare in use.
- `/agreements/templates/[id]` F2 (example values in the preview): cost B. The names are clear placeholders; the amounts are less so.
- `/billing/autopay` F2 ("Send now" without asking): cost B, since the customers are in the table on the same page. It could be A, because mail cannot be taken back.
- `/billing/invoices` F5, `/billing/invoices/[id]` F10, `/contracts/[id]` "Generate invoice now", and Publish on a template: they ask nothing first. In the code of the invoice action this is a choice; the owner may want to keep it.
- `/contracts/[id]`, currency dialog (rule 8): it may be separate on purpose, because it also lists what blocks the change.

## Review

Review run: in-session reviewer subagent. It compared 90 findings with the code: 69 held as written, 18 needed new wording or another cost, 3 did not hold and were removed. One was added. The summary is a comment on the PR.

## Checks

| Check | Result |
|---|---|
| `pnpm pre-pr` (once) | 55 passed, 0 failed, 0 skipped. Run on the first version merged with main; after it only these documents were corrected and main was merged once more |
| Citations opened again | 285, none missing or out of range |
| Cited code files changed on main since the marked commit | none |
| "No page is missing" command of the index | prints nothing |
| Own script: 15 marks per page, a finding or shared fault for every Partial and Fail, counts, links | passes |

Seen red: nothing in `pre-pr`. The own script first reported five Partial marks without evidence; they were corrected.

Refused calls: none.

## Not verified

- Nothing was seen in a running app.
- CI on the PR was not awaited. The web, API and agent suites and the typechecks were left to CI.
- `ContractEditor` and `QuoteEditor` were read by searching, not from top to bottom. Each page file lists what was skipped under "Not looked at".

## Decisions for the owner

- The totals of the three lists are marked "this area" and the lists themselves F4. If F4 brings server totals, move them there.
- The catalog search (first 200 items) is one shared picker behind three findings: `/billing/invoices/[id]` F4, `/billing/quotes/[id]` F2, `/contracts/[id]`. One fix can close all three.
- No finding was marked "needs a spec". The totals and the history of template versions are the closest to it.
- Private notes for the orchestrator: none.
