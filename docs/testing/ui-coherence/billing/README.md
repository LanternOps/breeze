# Billing

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/agreements/signed`<br>`pages/agreements/signed/index.astro` | `SignedAgreementsPage` | List | todo | not run | – |
| `/agreements/templates/[id]`<br>`pages/agreements/templates/[id].astro` | `TemplatesPage`, `AgreementTemplateEditor` | Editor | todo | not run | – |
| `/agreements/templates`<br>`pages/agreements/templates/index.astro` | `TemplatesPage` | List | todo | not run | – |
| `/billing/autopay`<br>`pages/billing/autopay.astro` | `AutopayListPage` | List | todo | not run | – |
| `/billing/invoices`<br>`pages/billing/invoices.astro` | `InvoicesPage` | List | todo | not run | – |
| `/billing/invoices/[id]`<br>`pages/billing/invoices/[id].astro` | `InvoiceWorkspace` | Record | todo | not run | – |
| `/billing/quotes`<br>`pages/billing/quotes.astro` | `QuotesPage` | List | todo | not run | – |
| `/billing/quotes/[id]`<br>`pages/billing/quotes/[id].astro` | `QuoteWorkspace` | Record | todo | not run | – |
| `/contracts/[id]`<br>`pages/contracts/[id].astro` | `ContractWorkspace` | Record | todo | not run | – |
| `/contracts`<br>`pages/contracts/index.astro` | `ContractsTabs` | List | todo | not run | – |

## Notes for the reviewer

- `/agreements/templates/[id]` opens the editor. With the literal id `new` it shows the templates list with its create dialog open: mark that dialog on `/agreements/templates`.
- `/contracts/[id]` with the literal id `new` is the create form. Mark it in the record's file.

## Types

Read from each component at `345ef930c0`. They match the types the plan inferred.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

No scenario of `docs/agents/ui-coherence.md` §4 touches this area.
