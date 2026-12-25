# Hand-off: remote sound, server half

- **PR:** none, as the brief asks. Branch `feature/12350-sound-policy-server` is pushed. The owner opens the PR; the proposed text is below.
- **State:** finished, except that the full API typecheck did not fit in memory here (see "Checks").
- `agent/`, `apps/viewer` and `packages/remote-desktop-ui` are untouched. No migration was needed (JSONB settings, existing `audit_logs`).

## Answers the brief asks for

### Where `clipboardHostToViewer` appears, and what was done
| Place | Done |
|---|---|
| `packages/shared/src/validators/remoteAccessInlineSettings.ts` | field added |
| `packages/shared/src/types/index.ts` (`RemoteAccessPolicy`) | field added |
| `apps/api/src/services/remoteAccessPolicy.ts` | `RemoteAccessSettings`, `DesktopSessionPolicy.audio`, failsafe `false` |
| `apps/api/src/services/remoteAccessRestriction.ts` | most restrictive `false`; stricter-of-two needs both |
| `apps/api/src/services/policyBaselineDefaults.ts` | own line with its own reason |
| `apps/api/src/services/aiToolsConfigPolicy.ts`, `apps/docs/.../ai-tools.mdx` | described as optional, with its default |
| `RemoteAccessTab.tsx`, `EffectiveRestrictionNotice.tsx` | switch; line in the device's effective configuration |
| `policies.json`, `devices.json`, 8 locales | label, help, two notes; notice label |
| API and web tests and fixtures | extended; the sound switch has its own web test file |
| `apps/api/src/data/docsIndex.json` | regenerated with `scripts/build-docs-index.ts` |
| `agent/internal/ipc/message.go` | left alone (other worker) |
| `docs/superpowers/**` (4 old plans and specs) | left alone (history) |

### A stored policy never loses its other settings
A missing field gets the baseline. The settings schema is all-or-nothing, so an unreadable stored value of this one field is read as "not allowed" and the rest is kept, both when a policy is resolved and when a later edit is merged over it. A write with a bad value is still refused.

### Is "hosted" known in the page?
No. The first help sentence is therefore left out. A fixed default in the form would also have been wrong on one of the two kinds of installation, so a policy without the field:
- shows the value from the existing `GET /configuration-policies/baseline`, with the note "Not set in this policy, so the Breeze default applies.";
- says so if that default could not be loaded (the switch then shows off);
- does not save the field until somebody uses the switch.

### The row limit and the last `disabled`
A session gets at most 60 rows. One more is kept free: the first `disabled` after the limit is still written, as the session's last row, with `rowLimitReached: true` in its details. Nothing is written after it. Audit rows cannot be changed later, so this is "the first `disabled` after the limit", not "the latest one".
The same segment and `n` twice gives one row. The check and the insert share one transaction under a lock per session.

### Limits on a report
`segmentId`: 16 to 64 lower-case hex characters, as for the clipboard. `n`: whole number, 1 to 10,000. `enabled`: boolean. No other key. The session id must be a UUID, and the command id must name the same session, segment and `n`. **The agent half must send a hex segment id.**

### Labels
The clipboard summary action has no label in the web app, only a docs paragraph. The neighbouring remote-session actions do have labels (`auditFormat.ts` and `admin.json`), so the two new ones were added there in all 8 locales. No separate filter list exists for these actions.

## Proposed PR text

**Title:** feat(remote): policy switch and audit entries for sound from the device

> ## Summary
> - New setting **Sound from the device to the technician** (`audioHostToViewer`) on the Remote Access feature of a configuration policy. Allowed by default on self-hosted, off on hosted.
> - Both desktop offer handlers send the agent `audio: { hostToViewer }` beside `clipboard`. If the policy cannot be resolved, sound is not allowed.
> - The agent's sound reports become `session_audio_enabled` and `session_audio_disabled` audit entries on the remote session.
>
> **Release note:** A Remote Access policy now decides whether technicians may listen to a Windows device during a remote desktop session, and the audit log shows each time sound is switched on or off.
>
> ## Linked Issues
> Refs #12350
>
> ## Merge Danger
> **Door:** two-way (revert the PR; the setting is an optional JSONB key).
> **Blast radius:** remote desktop session start and the Remote Access policy tab.
>
> ## Type of Change
> - [x] New feature
>
> ## Settings (rule 9)
> - **Home:** Configuration policies, Remote Access tab, beside the clipboard switches.
> - **Level:** configuration policy (partner-wide or organization, assigned as usual).
> - **Resolver:** `resolveRemoteAccessForDevice` / `resolveDesktopSessionPolicy`.
> - **Places configured:** 0 before, 1 after.
>
> ## UI coherence
> Existing policy editor tab, existing `ToggleRow`. No new table, overlay, tab strip, search box or formatter. The switches of this tab now have accessible names. The Breeze Defaults card shows 7 lines instead of 6, so the new line does not push the network proxy out.
>
> ## Testing
> - [x] Added new tests
> - API: all contract tests and the remote access, policy, offer, agent WebSocket and audit suites: 374 files, 11,731 passed, 3 skipped
> - Audit rows on a real database under row security: 5 passed; RLS coverage contract: 117 passed
> - Web: policy editor, device, audit and locale suites: 154 files, 2,939 passed; `astro check`: 0 errors
> - 27 one-line breaks of the new code, each caught by a test
>
> ## Not verified
> - The full API test typecheck did not run locally; CI runs it.
> - The whole API and web unit suites are left to CI.
> - Not tried with a real agent or in a browser.
>
> 🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Review summary
Review run: in-session reviewer subagent. No blocking finding.

| Finding | Result |
|---|---|
| A default that could not be loaded looked like a plain "off" | Fixed: the note says so |
| The "malformed default" web test could pass too early | Fixed: it waits for the note |
| Two reports that arrive together can be written in either order | Comment and docs name `n` as the order; behaviour unchanged |
| After the row limit, later switches leave no entry | As specified and documented; decision 2 |
| Order in which the two halves are released | Decision 1 |

## Checks
| Check | Result |
|---|---|
| Final tree before the last docs-only merge: contracts, agentWs, desktopWs, routes/remote, remoteAccess, baseline, configurationPolicy, both audit services | 374 files, 11,731 passed, 3 skipped |
| All API contract tests alone, earlier | 287 files, 9,511 passed, 3 skipped |
| Wider API set (also tunnels, AI tools, revocation lease, user end) | 145 files, 3,764 passed |
| Web: `configurationPolicies` and `devices` tests that mention remote access, audit, i18n, locales, `lib/__tests__` | 154 files, 2,939 passed, 1 todo |
| Integration, `desktopAudioAudit` | 5 passed |
| Integration, together with user end, policy copy and start fence | 39 passed (before the fifth sound test was added) |
| `test:rls-coverage` config | 117 passed |
| `pnpm pre-pr` | 59 passed, 2 failed (next two rows) |
| ... typecheck `@breeze/web` | found a fixture without the new field; fixed; re-run alone: 0 errors |
| ... typecheck `@breeze/api` | **killed for lack of memory, not passed** |
| API typecheck in parts | runtime half (`tsconfig.src.json`) clean; the 115 test files that are changed or use the remote access types clean |
| After the last merge from `main` (docs only) | docs index regenerated without a difference; `aiToolsDocs` tests pass |

`pre-pr` was not run a second time as a whole; only the failed web typecheck was repeated. The clipboard audit has no integration test; the user-end audit has one, and the sound test follows it.

## Seen red
Before the implementation: 28 API tests in 12 files (the new service's file could not load at all), 14 web tests in 4 files, then 3 web tests for the "could not be loaded" note. Not red at that point: the test that an update adds no sound flag by itself, and the schema test for the block's limits; the latter went red under break 18. The integration tests were first run after the implementation; breaks 20 and 21 turned two of them red.

One-line breaks, each reverted:

| # | Break | Failing test (file: name) |
|---|---|---|
| 1 | schema field removed | `remote.test.ts`: takes the sound flag as a boolean only (+3) |
| 2 | unreadable stored flag not repaired | `remoteAccessPolicy.test.ts`: reads a stored "yes" as not allowed (+3) |
| 3 | same, in the update path | `configurationPolicy.test.ts`: an unreadable stored sound flag becomes "off" |
| 4 | baseline ignores hosted | `policyBaselineDefaults.test.ts`: IS_HOSTED=true is false |
| 5 | stricter-of-two with "or" | `remoteAccessRestriction.test.ts`: allows sound only when both sides allow it (+2) |
| 6 | most restrictive allows sound | same test |
| 7 | failsafe allows sound | both `*.audioPolicy.test.ts`: sends not allowed when the policy cannot be resolved (+1) |
| 8 | clipboard value used for sound | `desktopWs.audioPolicy.test.ts`: sends hostToViewer=... (+2) |
| 9 | signed-in offer without `audio` | `sessions.audioPolicy.test.ts`: all 3 |
| 10 | viewer-token offer without `audio` | `desktopWs.audioPolicy.test.ts`: all 3 |
| 11 | event not declared | `agentWs.sessionAudioSchema.test.ts`: accepts the shape the agent sends |
| 12 | result status not checked | `agentWs.test.ts`: hands a failed desk-audio report ... 0 time(s) |
| 13 | `n` ignored for duplicates | `desktopAudioAudit.test.ts`: writes a report once per segment and n (+1) |
| 14 | no closing row | same file: stops at the row limit, except for one switched-off report |
| 15 | closing row open to `enabled` | same test |
| 16 | actions swapped | same file: writes ... as one ... row (2) |
| 17 | command id not compared | same file: ignores a report with another session / another n |
| 18 | extra keys accepted | same file: refuses an extra key; schema test: applies the block's own limits |
| 19 | failed write not reported | same file: reports a failed write to error tracking |
| 20 | device not in the session lookup | integration: refuses a session of another device |
| 21 | no lock per session | integration: waits for the write in progress. **Survived at first**; this test was added for it |
| 22 | page saves an unset value | `RemoteAccessTab.sound.test.tsx`: shows the baseline ... and does not save it (+3) |
| 23 | page ignores the default | same file: shows the baseline true ... (+1) |
| 24 | page keeps the old value under a parent | same file: goes back to the default ... (+1) |
| 25 | unreadable default not said | same file: says the default could not be loaded ... malformed |
| 26 | line missing in the device notice | `DeviceEffectiveConfigTab.restriction.test.tsx`: lists every setting |
| 27 | audit label missing | `auditFormat.test.ts`: labels sound switched on and off (+1) |

## Refused calls
None. No GitHub write other than the two branch pushes was attempted.

## Not verified
- The whole API test typecheck, and the whole API and web unit suites (CI).
- Nothing ran against a real agent, viewer or browser. The two halves have not been run together.
- That a VNC tunnel does not get the setting is by reading (`routes/tunnels.ts` is unchanged and takes only the clipboard part) and by its existing tests, not by a new one.
- The translations were written and reviewed here, not by native speakers.
- The docs say that the person at the device sees a notice when sound is switched on. That is the agent half's behaviour, taken from the brief; check the sentence against that half.

## Decisions for the owner
1. **Release order.** Taken: nothing assumed. Suggested: release both halves together and add the first agent version that has the setting to the "Sound Policy" docs.
2. **After 60 entries.** Taken: one closing `disabled`, then no more entries, documented. Alternative: a higher limit, or an own action for "limit reached".
3. **Upper bound of `n`.** The contract names none. Taken: 10,000, so a last `disabled` with a high `n` is still accepted.
4. **Default shown in the form.** Taken: read from the API and not saved until used, unlike the clipboard switches, which save the form's own defaults.

One private note for the orchestrator: `agent/internal/remote/desktop/session_control.go`.

## Files of the diff
- `apps/api/src/__tests__/integration/desktopAudioAudit.integration.test.ts`
- `apps/api/src/data/docsIndex.json`
- `apps/api/src/routes/agentWs.sessionAudioSchema.test.ts`
- `apps/api/src/routes/agentWs.test.ts`
- `apps/api/src/routes/agentWs.ts`
- `apps/api/src/routes/configurationPolicies/featureLinks.remoteAccess.test.ts`
- `apps/api/src/routes/desktopWs.audioPolicy.test.ts`
- `apps/api/src/routes/desktopWs.ts`
- `apps/api/src/routes/remote.test.ts`
- `apps/api/src/routes/remote/sessions.audioPolicy.test.ts`
- `apps/api/src/routes/remote/sessions.ts`
- `apps/api/src/services/aiToolsConfigPolicy.ts`
- `apps/api/src/services/configurationPolicy.remoteAccess.test.ts`
- `apps/api/src/services/configurationPolicy.test.ts`
- `apps/api/src/services/configurationPolicy.ts`
- `apps/api/src/services/desktopAudioAudit.test.ts`
- `apps/api/src/services/desktopAudioAudit.ts`
- `apps/api/src/services/policyBaselineDefaults.test.ts`
- `apps/api/src/services/policyBaselineDefaults.ts`
- `apps/api/src/services/remoteAccessPolicy.test.ts`
- `apps/api/src/services/remoteAccessPolicy.ts`
- `apps/api/src/services/remoteAccessRestriction.test.ts`
- `apps/api/src/services/remoteAccessRestriction.ts`
- `apps/docs/src/content/docs/features/ai-tools.mdx`
- `apps/docs/src/content/docs/features/remote-access.mdx`
- `apps/web/src/components/configurationPolicies/BreezeDefaultsPage.test.tsx`
- `apps/web/src/components/configurationPolicies/BreezeDefaultsPage.tsx`
- `apps/web/src/components/configurationPolicies/featureTabs/RemoteAccessTab.sound.test.tsx`
- `apps/web/src/components/configurationPolicies/featureTabs/RemoteAccessTab.tsx`
- `apps/web/src/components/devices/DeviceActions.test.tsx`
- `apps/web/src/components/devices/DeviceEffectiveConfigTab.restriction.test.tsx`
- `apps/web/src/components/devices/EffectiveRestrictionNotice.tsx`
- `apps/web/src/lib/auditFormat.test.ts`
- `apps/web/src/lib/auditFormat.ts`
- `apps/web/src/locales/de-DE/admin.json`
- `apps/web/src/locales/de-DE/devices.json`
- `apps/web/src/locales/de-DE/policies.json`
- `apps/web/src/locales/en/admin.json`
- `apps/web/src/locales/en/devices.json`
- `apps/web/src/locales/en/policies.json`
- `apps/web/src/locales/es-419/admin.json`
- `apps/web/src/locales/es-419/devices.json`
- `apps/web/src/locales/es-419/policies.json`
- `apps/web/src/locales/fr-CA/admin.json`
- `apps/web/src/locales/fr-CA/devices.json`
- `apps/web/src/locales/fr-CA/policies.json`
- `apps/web/src/locales/fr-FR/admin.json`
- `apps/web/src/locales/fr-FR/devices.json`
- `apps/web/src/locales/fr-FR/policies.json`
- `apps/web/src/locales/it-IT/admin.json`
- `apps/web/src/locales/it-IT/devices.json`
- `apps/web/src/locales/it-IT/policies.json`
- `apps/web/src/locales/pt-BR/admin.json`
- `apps/web/src/locales/pt-BR/devices.json`
- `apps/web/src/locales/pt-BR/policies.json`
- `apps/web/src/locales/tr-TR/admin.json`
- `apps/web/src/locales/tr-TR/devices.json`
- `apps/web/src/locales/tr-TR/policies.json`
- `packages/shared/src/types/index.ts`
- `packages/shared/src/validators/remoteAccessInlineSettings.ts`
