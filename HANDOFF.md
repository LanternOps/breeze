# Handoff: device questions, wave A3 (security fields for every list)

## Read this first: the measurement said no for five fields

`encryptionStatus`, `encryptionMethod`, `passwordPolicyCompliant`, `localAccounts` and `adminAccounts` were over the limit.
As the plan says, they left the shared definition: they are no facts and stay filter fields of the `securityStatus`
projection, for a request that includes it. The family is ready with the other seven: `reported`, `provider`,
`antivirusStatus`, `realTimeProtection`, `firewallEnabled`, `threatsDetected`, `recoveryKeyEscrowed`.

## State

- Branch `feature/15690-device-questions-on-devices-list/wave-15702`, with `main` and wave A1 (`wave-15698`) merged in. No pull request, as asked.
- Done: the move, the family is ready, the comparison with today's answers, the measurement, the new tests. Running: the integration suites and the review.
