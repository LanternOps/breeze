# Next release — draft notes

Running scratch list for the next tag. **`/release` Step 1 reads this file** and
folds each entry into the GitHub Release body (mostly Self-Hosting / Upgrade
Notes), then clears it in the same PR that publishes the release.

Add an entry the moment you introduce something an operator or self-hoster would
notice — a new env var, a new log line, a new metric, a changed default, a
behaviour change. A commit subject weeks later will not carry it.

Last release: **v0.134.0** (tagged on `74630a2882`). Next: the release after v0.134.0; the range is `v0.134.0..main`.

Every entry that was in this file at `74630a2882`, the commit v0.134.0 is tagged on, was removed on 2026-12-27. They are in that release's body and in this file's git history. No entry had been added after that commit, although pull requests were merged: sweep `v0.134.0..main` before you write the next release's notes. "Release to-do" was left as it is.

Numbers in brackets are pull requests. A pull request adds its own line under its area.

---

## Release to-do (pre-cut gates — see `/release` Step 0.2)

Lab checks owed before the next tag:

<!-- The v0.130.0 cut's unrun lab checks (macOS double-click, Assist localisation, sign-in screen capture, H.264 fallback, Windows self-uninstall, viewer clipboard, YARA cache, macOS Local Network prompt) were published as Known gaps in the v0.130.0 release body; re-add any that should gate v0.131.0. -->

- [ ] **Portal Sign in with Google** (#11384: W07a API and W07b web, portal and docs both ship dark; W07b's browser check stubbed Google up to the authorize redirect). Needs a real Google OAuth web client and real Workspace / Gmail accounts; gate before `PORTAL_GOOGLE_CLIENT_ID` is set in any region. Rows: (1) a Workspace token carries `hd` equal to the user's domain and `email_verified: true`, and a personal Gmail token (no `hd`) is refused; (2) record whether `hd` is the Workspace primary domain or the address's domain for a secondary-domain and an alias-domain user; (3) a consumer Google account on a company address has no `hd` and is refused; (4) a Cloud Identity Free user signs in like a Workspace user; (5) `hd=*` narrows the account chooser and is never echoed into a trusted claim; (6) the token endpoint accepts PKCE S256 with the client secret, and real tokens carry `azp` equal to the client id; (7) the binding cookie survives Google's redirect on the shared host (and fails closed on a custom portal domain); (8) the consent screen in production status with `openid email profile` shows no "unverified app" interstitial (record what brand verification was needed); (9) Workspace App access control steps allow and block sign-in as documented; (10) approval mode: request appears with its domain → approve → sign-in works, and instant mode creates the account; (11) a Google session dies after a 1 h cap and on removing the domain's verification, and the user re-authenticates through Google; (12) an existing password user at the same address gets `account_exists`, links Google from the profile, then signs in with Google.

- [ ] **Patch list timing on a large catalog.** On a copy with production-size `patches` and `device_patches`, time `GET /patches?limit=200` and its count for a partner user with all organizations and for an organization user; both add a correlated `EXISTS` and per-device identity subqueries per catalog row. Record the timings before the cut.
- [ ] **Count role rows that name both a partner and an organization, on each region, before deploy.** This release reads a role row that names an organization only with access to that organization; a partner-level caller without it no longer resolves permissions from that row. The application has only ever needed one owner per role, but the table has no constraint that enforces it. Run, and record only the number:
  ```sql
  BEGIN;
  SELECT set_config('breeze.scope', 'system', true);
  SELECT count(*) FROM roles WHERE partner_id IS NOT NULL AND org_id IS NOT NULL;
  COMMIT;
  ```
  `0`: nothing to do. Not `0`: hold the deploy for that region and have the owner decide, row by row, which owner each role keeps (a `partner`-scope role keeps `partner_id`, an `organization`-scope role keeps `org_id`); clear the other column in a system-scope transaction, then count again. A `system`-scope role carries neither column when the application writes it: do not change such a row; give the owner its id, and the region's deploy waits for the owner's decision on it.

- [ ] **Count active API keys with `source = 'mcp_provisioning'`, on each region, before deploy.** Run, and record only the number:
  ```sql
  BEGIN;
  SELECT set_config('breeze.scope', 'system', true);
  SELECT count(*) FROM api_keys WHERE source = 'mcp_provisioning' AND status = 'active';
  COMMIT;
  ```
  `0`: nothing to do. Not `0`: the deploy is not blocked; give the owner the count, and the owner decides whether to revoke those keys.

- [ ] **Assist IPC connection stays up on Windows** (#12808). A Windows device with Assist and the agent from this release: no `session recv loop ended ... role=assist` line and no Assist `helper_log` loss warning over 30 minutes of normal use with prompt kinds enabled; three remote-support consents in a row are each shown on Assist and answered (none denied as `no_user`); a postponed restart prompt does not come back as a native dialog; restarting the agent service while Assist runs leaves no Assist loss warning. (The same-process reconnect restore is covered by host tests; with the drop gone it is hard to provoke on a device.)

- [x] **Services tool on macOS and Linux** (#13356, #13357). Remote Tools → Services is now offered on macOS and Linux devices and sends Start, Stop and Restart from the UI. On one macOS (launchd) and one Linux (systemd) device with the agent from this release, from Remote Tools → Services: the list loads; Start, Stop and Restart each change a test service's state and the list shows the new state; a service whose startup type is Disabled can still be started; Stop is not offered for the agent's own service (`com.breeze.agent` on macOS, `breeze-agent` on Linux).
  Done: verified on one macOS 15 (Intel) device and one Ubuntu 24.04 device with an agent built from the fix in #13391; every row passed (on macOS, a daemon disabled in launchd is now refused Start by design; see the #13391 entry under Features / API).

- [x] **Release-day edits for the feature maturity and deprecation entries** (#13345, #13335). (1) `apps/api/src/upgrade/breaking-changes.json`: the seven entries added for this release carry `deprecatedIn` `0.132.0`, and `sso-provider-saml-type` also `removedIn` `0.132.0`; if the tag is not v0.132.0, change them. The `sso-provider-saml-type` entry's `earliestRemovalDate` is a placeholder, `2026-12-05`, that must not postdate the tag: set it to the release date. The six endpoint entries carry `deprecatedOn` `2026-12-05` (sent as the `Deprecation` header) and `earliestRemovalDate` `2026-12-22` (sent as `Sunset`): confirm both; if `earliestRemovalDate` moves, change "22 December 2026" in `features/integrations.mdx`, `features/monitoring-integrations.mdx`, `features/plugins.mdx`, `features/browser-security.mdx` and `features/patch-management.mdx` with it. Released entries can no longer be deleted. (2) `apps/docs/src/content/docs/reference/sso.mdx` says providers created as `saml` "before v0.132.0": change the version if the tag differs. (3) Regenerate the in-app docs search index `apps/api/src/data/docsIndex.json` with `npx tsx scripts/build-docs-index.ts` from the repository root and commit it. It was last regenerated in #13350, so it still returns the old SSO page (SAML presets), the old "AI Risk" names and the docs for features that are now hidden.
  Done: for tag v0.132.0 the seven entries already carried `deprecatedIn` `0.132.0` (and `sso-provider-saml-type` `removedIn` `0.132.0`), `sso-provider-saml-type` `earliestRemovalDate` is now the release date `2026-12-10`, the six endpoint entries keep `deprecatedOn` `2026-12-05` and `earliestRemovalDate` `2026-12-22`, `reference/sso.mdx` already said "before v0.132.0", and `docsIndex.json` regenerated byte-identical to the copy refreshed in #13735.

- [ ] **Carry `BREEZE_PREVIEW_FEATURES` into the hosted compose files by hand before deploy** (#13350, #13402). `deploy/docker-compose.prod.yml` gained `BREEZE_PREVIEW_FEATURES: ${BREEZE_PREVIEW_FEATURES:-}` in the `x-api-env` anchor (api and worker services) and, from #13402, in the `web` service's `environment`. See the bullet in `.claude/skills/release/SKILL.md` under "New env vars since the previous release".

- [ ] **MCP OAuth host check on EU and US before the deploy of this tag** (`/release` Step 6, "MCP OAuth host check"). This release is the first where a consent request is refused when its requests do not reach the `OAUTH_ISSUER` host, so a FAIL line blocks that region's deploy. After each region's deploy, approve one MCP connection in a browser there. Also decide before the cut whether "one connection request per browser" (see the upgrade note) ships as is.
- [x] **Breeze Assist: set the minimum Assist build for per-person sign-in in this release's agent** (#13240). In a source commit before the rc tag, set the constant `minPrincipalCapableAssistVersion` in `agent/internal/heartbeat/principal_tokens.go` to this release's Breeze version without any `-rc` suffix (for example `"0.132.0"`). It is a `const`, so set it in source; build flags cannot set it. The release workflow stamps Assist with the same suffix-free version, so rc and final Assist builds both qualify. The value must be higher than every Assist version already shipped: the API stamps a device on its first capable check-in and keeps that stamp. This release's Assist must carry #13414. With the constant set, `ASSIST_IDENTITY_ROLLOUT` takes effect on devices that update.
  Done: `minPrincipalCapableAssistVersion` is now `"0.132.0"` (was `""`; the highest Assist shipped before it is 0.131.0, which lacks #13414), and `TestCapabilities_ClaimsAssistPrincipalOnlyWithACapableAssistBuild` pins it.

- [ ] **Breeze Assist lab pass** (#13240 W09). Run the legs in `docs/superpowers/plans/helper/2026-12-07-breeze-assist-lab-pass.md`, Windows first, then macOS, then Linux. Must pass before any partner is moved to `canary`: the Assist window opens from a release build on each OS, and the two-accounts leg. The rollout switches stay `off` on our own servers until then.
  Partly done 2026-12-16 on `v0.133.0-rc.2` (recorded in PR #14319): Windows passes. Linux requests do not work (#13233, #14330). macOS shows no reply notification (#14345), and the menu bar icon is missing on macOS 27 (#14346). Do not move a partner with Linux or macOS computers to `canary` yet.

- [ ] **Clock-skew check for remote desktop** (#11840). The fix shipped in v0.130.0 (#12075, #12086) but the real-machine check is still owed: on a lab Windows VM set the clock 3 minutes fast, then 3 minutes slow, and confirm a session outlives the lease window; on a Mac, sleep it for more than 3 minutes and confirm the same. Close #11840 when it passes.

- [ ] **After deploy: set the reply-to address for platform email** (#3363, #13536). Set `EMAIL_REPLY_TO` (and `EMAIL_SUPPORT_ADDRESS`) on every hosted region and on the billing service, then reply to one real transactional email and confirm it reaches the support inbox. Close #3363 when it does.

- [ ] **After deploy: serve TURN over TLS on port 443 on the hosted relays** (#11838, #13281), then test a remote desktop session from a network that blocks outbound UDP.

- [x] **Check the agent version for chat retirement** (#13963). Verify that `ENDPOINT_CHAT_RETIRED_AGENT_VERSION` in `packages/shared/src/validators/endpointChat.ts` matches the tag being cut (currently `0.133.0`). If it differs, change the constant in a source commit before tagging the release candidate.
  Done: the constant is `0.133.0`, the version being cut.
- [ ] **Check the phone build before store upload** (#13963). Verify that `REQUESTER_REPLY_PUSH_MIN_APP_VERSION` in `packages/shared/src/utils/mobilePushReasons.ts` is not above the store version in `apps/mobile/app.json`. It is `1.0.8`, the first build with these notifications; the store version is `1.0.9`. Run the checklist in PR #13994 on a device.
- [x] **Record the Breeze Assist and agent lab results** (#13963, W09). Include Windows 11, macOS, Linux desktop and the upgrade-in-place checks in the release sweep document. The lab server for these checks must be reachable over HTTPS with a certificate the test machine trusts: Breeze Assist gets its per-person sign-in only over HTTPS, so a plain-HTTP worktree stack cannot run them (the 2026-12-14 macOS attempt stopped there). The test machine's console must be unlocked, and someone must be able to click the notification.
  Done: recorded in `docs/testing/release-sweeps/` in PR #14319, run on `v0.133.0-rc.2`.
- [ ] **Ship all three chat changes together** (#13963). Any release that includes the server refusal of new ticket-less chats (#13995), the console's **Start chat** action (#14000) or the Breeze Assist and agent changes (#13990) must include all three.
- [ ] **Later releases only** (#13963). One release after this one, remove the presence path for tabs left open across the deploy (requests without `client` or a claim). Once the 13-month record retention period has emptied the chat tables, delete the chat routes, tables, validators and the API's chat command lists.

## Self-Hosting / Upgrade Notes (fold into the release body)

- **Recurring jobs come back by themselves when Redis loses them** (#15422). If Redis loses its data while Breeze runs, or restarts empty, a restart of Breeze is no longer needed: the jobs are back within about 40 seconds after Redis answers, and the log names them in a line with `[jobSchedulerLoss]`. A run that was due meanwhile is skipped. If a job cannot come back, `/ready` answers 503 and that line starts with `[CRITICAL]`; a separate `worker` container may then stop itself, at most three times a day, so that Docker starts it again. To stop a recurring job, use its setting: one that is deleted in Redis comes back. Before you go back to an older version, stop the `worker` container.
- **Three new metrics and an alert rule** (#15422): `breeze_job_schedules_registered`, `breeze_job_schedules_missing`, `breeze_job_schedules_restored_total` and `BreezeRecurringJobsMissing`. Take the new `monitoring/rules/breeze-rules.yml`.
- **Redis may use less memory** (#15422). Five internal queues that nothing read are emptied after the first start.
- **The browser security API is removed** (#13524, #15096). Every `/api/v1/browser-security/*` request answers 404, as announced in v0.132.0, and the AI and MCP tools `get_browser_security` and `manage_browser_policy` are gone. There is no direct replacement; software inventory and software policies still cover browser applications. **Check your flows before the upgrade:** remove every step that calls one of the two tools, and take `get_browser_security` out of the tool list of every `ai` step. Such a step does not only fail: it pauses the whole flow, so its other steps stop running too, until you remove the step or the tool and enable the flow again. A name left in an AI agent's tool list has no effect. If the custom tool list of an AI model names one of them, the next change to that list is refused until you delete the name; the message says which one. The tables stay, with their data. The queue `browser-policy-evaluation` is emptied after the first start.
- **The first Microsoft vulnerability sync after the upgrade reads every month again, once** (#2291). It stores which Windows builds fix each CVE, as the base for vulnerability findings about Windows itself. The findings come with the next item. If it is interrupted, the next daily sync goes on where it stopped.
- **Windows devices get findings about Windows itself** (#2291), in one row per update ("Windows update KB…"). **Expect a jump in the number of open findings:** a device that is one month behind can get several hundred at once, and one update clears them. This also raises the numbers in the vulnerability reports and in the customer portal. `vulnerability.critical_detected` and `vulnerability.remediated` go out for Windows findings with a CVSS score of 9 or more only, and not for what a device already had at its first check.

### AI assistant and MCP permissions

- **Some AI and MCP actions now need the same permission as the page or API that does the same thing** (#15523). People whose role lacks the permission can no longer do these through the AI assistant or MCP. With the built-in roles:
  - DNS policy changes need `organizations:write`: Org Admin and Org Technician lose them.
  - Report data needs `reports:export`: the technician and viewer roles lose it.
  - Disk cleanup previews, IOC sweep previews and log correlation detection need `devices:execute`: the viewer and security approver roles lose them.
  - Invoice pay links need `invoices:send`: no built-in role loses them. Check your custom roles.
- **Check flows that use one of these actions** (#15523). If the person who enabled the flow lacks the permission, its next run fails and the flow pauses. Have someone who has the permission enable it again.

## Known issues (fold into the release body)

## Features / API

## Migrations
