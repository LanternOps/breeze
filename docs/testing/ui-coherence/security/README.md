# Security

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/dns-security`<br>`pages/dns-security.astro` | `DnsSecurityPage` | Overview | todo | not run | – |
| `/incidents/[id]`<br>`pages/incidents/[id].astro` | `IncidentDetailPage` | Record | todo | not run | – |
| `/incidents`<br>`pages/incidents/index.astro` | `IncidentsPage` | List | todo | not run | – |
| `/pam`<br>`pages/pam.astro` | `PamPage` | Overview | todo | not run | – |
| `/peripherals`<br>`pages/peripherals/index.astro` | `PeripheralPage` | List | todo | not run | – |
| `/security/admin-audit`<br>`pages/security/admin-audit.astro` | `AdminAuditPage` | List | todo | not run | – |
| `/security/antivirus`<br>`pages/security/antivirus.astro` | `AntivirusPage` | List | todo | not run | – |
| `/security/detection-rules`<br>`pages/security/detection-rules.astro` | `DetectionRulesPage` | List | todo | not run | – |
| `/security/edr`<br>`pages/security/edr.astro` | `EdrPage` | List | todo | not run | – |
| `/security/encryption`<br>`pages/security/encryption.astro` | `EncryptionPage` | List | todo | not run | – |
| `/security/firewall`<br>`pages/security/firewall.astro` | `FirewallPage` | List | todo | not run | – |
| `/security`<br>`pages/security/index.astro` | `SecurityDashboard` | Overview | todo | not run | – |
| `/security/password-policy`<br>`pages/security/password-policy.astro` | `PasswordPolicyPage` | List | todo | not run | – |
| `/security/recommendations`<br>`pages/security/recommendations.astro` | `RecommendationsPage` | List | todo | not run | – |
| `/security/scans`<br>`pages/security/scans.astro` | `SecurityScansPage` | List | todo | not run | – |
| `/security/score`<br>`pages/security/score.astro` | `ScoreDetailPage` | Overview | todo | not run | – |
| `/security/trends`<br>`pages/security/trends.astro` | `TrendsPage` | Overview | todo | not run | – |
| `/security/user-risk`<br>`pages/security/user-risk.astro` | `UserRiskPage` | List | todo | not run | – |
| `/security/vulnerabilities`<br>`pages/security/vulnerabilities.astro` | `VulnerabilitiesPage` | List | todo | not run | – |
| `/sensitive-data`<br>`pages/sensitive-data/index.astro` | `SensitiveDataPage` | Overview | todo | not run | – |
| `/vulnerabilities`<br>`pages/vulnerabilities.astro` | `VulnerabilityLandingPage` | List | todo | not run | – |

## Notes for the reviewer

- Three components show threats: the Threats page, the Threats tab of IOC Scans and the EDR list. Judge them under rules 7 and 11.
- An in-app notice links to `/security/incidents` (`apps/api/src/jobs/callerVerificationPublisher.ts:126, 176`). Check under rule 11 where that link lands.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/dns-security`: Overview, not List. Reason: opens on its overview tab; the other tabs are lists.
- `/pam`: Overview, not List. Reason: opens on its overview tab; the other tabs are lists.
- `/sensitive-data`: Overview, not List. Reason: opens on its dashboard tab; the other tabs are lists.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S11, set up DNS security for some organizations and see on its page which organizations and sites it covers: todo
