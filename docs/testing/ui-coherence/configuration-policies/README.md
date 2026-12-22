# Configuration policies

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/audit-baselines/[id]`<br>`pages/audit-baselines/[id].astro` | `BaselineDetailPage` | Record | todo | not run | – |
| `/audit-baselines`<br>`pages/audit-baselines/index.astro` | `AuditBaselinesPage` | Overview | todo | not run | – |
| `/cis-hardening`<br>`pages/cis-hardening/index.astro` | `CisHardeningPage` | List | todo | not run | – |
| `/configuration-policies/[id]`<br>`pages/configuration-policies/[id].astro` | `ConfigPolicyDetailPage` | Record | todo | not run | – |
| `/configuration-policies/defaults`<br>`pages/configuration-policies/defaults.astro` | `BreezeDefaultsPage` | List | todo | not run | – |
| `/configuration-policies`<br>`pages/configuration-policies/index.astro` | `ConfigurationPoliciesPage` | List | todo | not run | – |
| `/configuration-policies/new`<br>`pages/configuration-policies/new.astro` | `ConfigPolicyDetailPage` | Editor | same as `configuration-policies-id.md` | not run | – |

## Notes for the reviewer

- `/configuration-policies/new` is the create form of the record's component. Mark both states in the one file.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/audit-baselines`: Overview, not List. Reason: opens on its dashboard tab: tiles, then results by baseline.
- `/configuration-policies/defaults`: List, not Editor. Reason: one read-only card per feature; nothing is edited here.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S5, apply a configuration policy to that group, then edit the rule and have the policy follow: todo
- S13, define a group once for every customer and run a script or a deployment against it: todo
