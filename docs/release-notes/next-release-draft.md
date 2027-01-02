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

**Do this before the upgrade**

- **Let the backup finish before you start the new version,** and end reports, dumps, exports and open database sessions first. The upgrade waits for a table that another session holds, and other writes to that table wait with it. If the API stops with `canceling statement due to lock timeout`, end that session and start the API again: the upgrade goes on where it stopped.
- **Plan time for one index.** The API starts only after an index on `device_event_logs` is built, which reads the whole table twice. Estimate for a server with an SSD: 5 to 10 minutes for 100 million events, under a second for one million. Your number: `SELECT reltuples::bigint FROM pg_class WHERE relname = 'device_event_logs';` With several API instances, start one and wait until it is healthy, then start the others: an instance waits 5 minutes at most for the upgrade of another (`MIGRATION_LOCK_TIMEOUT_MS`).
- **Do not upgrade while a recovery run is active.** Let disaster recovery runs finish, or abort them, first. A run that is interrupted sends nothing twice, but a group that could not start in time ends the run, and it must be started again.
- **Stop every old API and worker instance first, then start the new version:** `docker compose stop api worker` (without `worker` if you do not run one). Breeze is away for that time. The old and the new version must not run side by side.
- **Upgrade outside your patch hours.** A patch run that is interrupted for longer than 30 minutes starts no more installs.
- **`LOG_FORWARDING_MAX_PENDING_PER_ORG` and `LOG_FORWARDING_MAX_WAITING_GLOBAL` have no function any more.** The server starts normally if they are still in your `.env`; delete them when it suits you.

**Work that was stuck, right after the upgrade.** Breeze now finds work whose queue job was lost. What is still current goes on; what is too old is closed with a reason and never carried out late.

- **Confirm an open organization erasure again after the upgrade.** An erasure that a platform administrator confirmed before the upgrade and that has not begun is closed, not carried out: the old version did not record whether it was accepted. You get an audit entry `tenant.erasure.lapsed` and an error report. From this version on, a confirmed erasure whose job was lost before it began starts by itself. One that was interrupted after it began, for example by a restart of the API, is closed and reported after 30 minutes and must be confirmed again to finish it.
- **Compliance policies whose last check had failed are checked again.** If such a policy enforces a remediation, it can run on devices that do not comply now. Switch such a policy off, or to "monitor", before the upgrade if you do not want that.
- **The end of an elevation is followed up after the upgrade,** up to 200 a minute, until the device confirms it. Devices that are away show "Not confirmed by the device yet."
- **An approved CIS change that was never sent is sent now,** within an hour, when it was approved less than 7 days ago. An older one goes back for a new approval. Check before the upgrade: `SELECT id, device_id, check_id, approved_at FROM cis_remediation_actions WHERE status = 'queued'`, as the database owner, in system scope. The console cannot withdraw an approved change; to stop one, set its `status` to `cancelled` there.
- **CIS changes left "in progress" are closed** when their command has ended, and say why. Nothing is sent again.
- **Unfinished automation runs are closed.** Those that never started say that nothing was sent.
- **Patch runs that are open go on when they are less than 6 hours old and were at work in the last 30 minutes.** Others start no more installs, and the devices they did not reach are recorded as not sent.
- **Dynamic device groups are checked completely about once an hour.** A device can change its groups after the upgrade, and the policies and patches assigned to them follow.
- **Network baseline scans run again** when their schedule had stopped.
- **DNS policies that never reached the provider** are sent when they are less than a day old, and show an error otherwise.
- **A restore that waited more than 15 minutes for its device is not sent any more,** also one that an earlier version wrote. It ends as cancelled with the reason. To see what waits before the upgrade: `SELECT id, device_id, type, created_at FROM device_commands WHERE status = 'pending' AND (payload ? 'drExecutionId' OR type = 'bare_metal_rebuild')`, as the database owner, in system scope.
- **Recovery runs keep time limits.** The first group starts within 10 minutes of the start of a run, each later group within 30 minutes of the end of the one before it, and a restore waits at most 15 minutes for its device. A run that is still open after 14 days is ended. Old runs that were stuck end with a reason soon after the upgrade.
- **Links that people already have in their mail keep working:** password resets, sign-ups, invitations.
- **People may have to sign in once more** when their browser had lost the answer to its last token refresh.

**Permissions and policies to check**

- **The role and operating system filters of a configuration policy assignment apply to every feature,** including Privileged Access, OneDrive, Breeze Assist and Warranty. A device that received one of these only through an assignment whose filters do not match it loses it at the upgrade; remove or widen the filters on that assignment to keep it. An OneDrive library that is already mounted stays mounted on such a device.
- **Linking or assigning a software policy that installs by itself needs `devices:execute`,** as for one that uninstalls by itself. No built-in role loses it; check your custom roles.
- **Parameters, output and error text of scripts need `scripts:read`** in the command history of a device and in remediation runs. Without it these fields are empty; the command, its status and its exit code stay.
- **Automatic payments are for partner users.** The routes refuse a token of an organization.
- **Members of an organization get an in-app alert notification only when they can open that alert:** their role must grant `alerts:read` and their site limit must include the alert's site.
- **Users limited to certain sites see only the AI tasks for devices in those sites.** Tasks without a device are shown to users without a site limit.
- **PSA connections:** `settings.status` in a create or update request is ignored; use the status route. A base URL consists of scheme, host and an optional path.

**What changes in running it**

- **Recurring jobs come back by themselves when Redis loses them** (#15422). If Redis loses its data while Breeze runs, or restarts empty, a restart of Breeze is no longer needed: the jobs are back within about 40 seconds after Redis answers, and the log names them in a line with `[jobSchedulerLoss]`. A run that was due meanwhile is skipped. If a job cannot come back, `/ready` answers 503 and that line starts with `[CRITICAL]`; a separate `worker` container may then stop itself, at most three times a day, so that Docker starts it again. To stop a recurring job, use its setting: one that is deleted in Redis comes back. Before you go back to an older version, stop the `worker` container.
- **To go back to v0.134.0, restore the backup** that you made just before the upgrade, and start v0.134.0 on it. Starting only the old version on the upgraded database is not supported: it refuses organization exports, does not know links sent by v0.135.0, and does not go on with stored recovery runs and backup results.
- **Three new metrics and an alert rule** (#15422): `breeze_job_schedules_registered`, `breeze_job_schedules_missing`, `breeze_job_schedules_restored_total` and `BreezeRecurringJobsMissing`. Take the new `monitoring/rules/breeze-rules.yml`.
- **Redis may use less memory** (#15422). Five internal queues that nothing read are emptied after the first start.
- **The browser security API is removed** (#13524, #15096). Every `/api/v1/browser-security/*` request answers 404, as announced in v0.132.0, and the AI and MCP tools `get_browser_security` and `manage_browser_policy` are gone. There is no direct replacement; software inventory and software policies still cover browser applications. **Check your flows before the upgrade:** remove every step that calls one of the two tools, and take `get_browser_security` out of the tool list of every `ai` step. Such a step does not only fail: it pauses the whole flow, so its other steps stop running too, until you remove the step or the tool and enable the flow again. A name left in an AI agent's tool list has no effect. If the custom tool list of an AI model names one of them, the next change to that list is refused until you delete the name; the message says which one. The tables stay, with their data. The queue `browser-policy-evaluation` is emptied after the first start.
- **The first Microsoft vulnerability sync after the upgrade reads every month again, once** (#2291). It stores which Windows builds fix each CVE, as the base for vulnerability findings about Windows itself. The findings come with the next item. If it is interrupted, the next daily sync goes on where it stopped.
- **Windows devices get findings about Windows itself** (#2291), in one row per update ("Windows update KB…"). **Expect a jump in the number of open findings:** a device that is one month behind can get several hundred at once, and one update clears them. This also raises the numbers in the vulnerability reports and in the customer portal. `vulnerability.critical_detected` and `vulnerability.remediated` go out for Windows findings with a CVSS score of 9 or more only, and not for what a device already had at its first check.

- **The person who requested an audit baseline apply or a CIS fix can now approve it** (#15922). Until now a different user had to. The permission (`devices:write` for audit baselines, `devices:execute` for CIS fixes) is still needed, and so is MFA when your MFA policy requires it. The audit log marks an approval of an own request. If your process needs two people for these changes, that is now a rule for your team: Breeze no longer enforces it.

### AI assistant and MCP permissions

- **Some AI and MCP actions now need the same permission as the page or API that does the same thing** (#15523). People whose role lacks the permission can no longer do these through the AI assistant or MCP. With the built-in roles:
  - DNS policy changes need `organizations:write`: Org Admin and Org Technician lose them.
  - Report data needs `reports:export`: the technician and viewer roles lose it.
  - Disk cleanup previews, IOC sweep previews and log correlation detection need `devices:execute`: the viewer and security approver roles lose them.
  - Invoice pay links need `invoices:send`: no built-in role loses them. Check your custom roles.
- **Check flows that use one of these actions** (#15523). If the person who enabled the flow lacks the permission, its next run fails and the flow pauses. Have someone who has the permission enable it again.

## Known issues (fold into the release body)

- An organization merge does not carry a command that waits for an offline device. It is cancelled when the device asks for work, as in earlier versions, and an approved CIS change it belonged to ends as cancelled.

## Features / API

### While Redis is away or a process restarts

- **Events are kept.** An event that cannot be published is stored in the database and goes out when Redis is back, up to a day later, in order and with its original time. An event handler that fails runs again, up to five times within an hour. Automations, flows, DNS alerts and the AI agents for tickets and anomalies leave out events older than an hour. New metric: `breeze_event_delivery_retry_total`.
- **Webhooks:** an event that is sent again keeps its id. The summary of a closed ticket migration window (`migration.window_closed`) is sent now.
- **Open remote sessions** are checked against the database and stay open for up to five minutes while it gives no answer. New sessions are refused in that time.

### Mail with links

- **Password reset, sign-up, invitation and portal access links survive a Redis that is emptied or replaced,** and a mail whose server or process failed is sent again within the lifetime of its link, for at most one day and at most twice. When the mail of a staff invitation fails, staff get the link to hand over, as before.
- **The user lists, the portal user lists and the contacts card show "Email not sent" or "Sending email".**
- When a request for a link cannot be stored, the answer is "try again later" (503) instead of "check your mail". Addresses over 255 characters are refused.
- **Changing the app encryption key** without the old one in the key ring ends all open links.

### Alerts, DNS and event logs

- **Alert notices are not lost.** If a restart or an outage interrupts the notices of an open alert, they are sent afterwards, once for each channel and person, up to one hour later. After a snooze, escalation steps go on. New metric: `breeze_alert_notice_recovery_total`.
- **Event log forwarding:** a destination that is away for up to three days loses nothing. Events arrive two to three minutes after Breeze has received them, in the index of the day Breeze stored them. When a device changes its organization, the new destination gets only what the device reports from then on. New metric: `breeze_log_forwarding_oldest_waiting_seconds`.
- **DNS policies:** a change that did not reach the provider is sent by the regular sync. After a day the policy shows an error instead.

### Automations, approvals and AI

- **Schedules are caught up for 15 minutes** after an outage or a restart: the latest missed time runs once. Older ones are left out.
- **A run without a queue job is started again or closed.** Runs of a schedule, an event or a signed webhook start up to 30 minutes late. A run that a person started, or that came with the plain webhook secret, is closed as failed instead ("Run it again if it is still needed"). A queued automation starts at most 1 hour late (before: 6 hours). A run that waited longer is closed as failed and says that nothing was sent; a scheduled time that waited longer is left out.
- **An approved action is queued again until it starts or its 10 minutes are over.** Lifting the kill switch within that time starts an action that was waiting.
- **The assistant and the MCP tool `manage_automations` cannot start an automation.** A person starts it on the **Jobs** page. An approval to run one that was given before the upgrade starts nothing.
- **AI agent runs** whose job was lost start again within 45 minutes, or are closed.

- **A schedule that was missed is not made up for on a device that was edited since.**

### Elevations

- **The end of an elevation is retried until the device confirms it,** and the list says what it waits for. Ending one elevation can end a second one on the same device 30 minutes later, when the device says that it is in the way.

### Patching and compliance

- **Large patch runs reach more devices.** Before, a run could stop after 35 minutes and mark the devices it had not reached as failed. Now up to 10 devices at each site install at the same time and the others wait for their turn. A run starts installs for up to 6 hours, or until the next run of its schedule. **What you will notice:** a site with more than 10 devices is patched in rounds, also when many offline devices come back at once, while several sites are patched side by side. The number is fixed in this release.
- **A patch run that is interrupted goes on** when the interruption was shorter than 30 minutes. After a longer one, the devices it did not reach are recorded as not sent.
- **Every device of a patch run gets a result.** A device that got no install says so. A run that did not start within 30 minutes of its time is closed with the reason. A result that arrives after the end of the run replaces "not sent", and a failed run whose devices all succeed in the end becomes "completed".
- **A restart follows its install within 15 minutes or waits for a maintenance window.** A result that is recorded later restarts nothing.
- **An approved CIS change is good for 7 days.** In that time Breeze tries again every hour to send one whose queue job was lost, and an offline device can still receive it. After that it needs a new approval if it was never sent, and ends as failed if the device never took it. It is cancelled when the device moves to another organization, and when the person who requested or approved it may no longer do so at the moment the device takes it. An approver who lost the right before it was sent means a new approval. The Remediations tab says how each one ended.

### Backup

- **A finished backup is not lost when the server is busy or restarts.** The server stores the result before it tells the device, and tries for about 70 minutes to record it. If it cannot, the backup ends as failed with the reason, and the next one can start.
- **The address of a storage target is checked at every use.** Self-hosted servers keep using storage in their own network.

### Software and vulnerabilities

- **A cancelled install stays cancelled,** also when a device asks for work in the same moment.
- **The refresh of vulnerability matches goes on** when one software name cannot be resolved, and the log says how many were left out.
- Behaviour change: saving, applying, activating or resetting a configuration policy now asks for confirmation when that puts a software allowlist that does not allow unknown software in front of devices. The question says whether unlisted software is uninstalled or only reported, and on how many devices (#3381).

### Remote access and sign-in

- **Direct remote desktop sessions follow the password and the sign-in factors of their user.** After a change they end within half a minute.
- **Signing out ends your direct remote desktops,** on every device, at once or within half a minute. The viewer says "You signed out, so the session ended." A sign-out for inactivity does not end a desktop in the viewer app; after a dropped connection, sign in and connect again. Scripts that sign out for a person send `{"trigger":"user_request"}` to `POST /auth/logout`.
- **The audit entry `user.logout` says which kind of sign-out it was** (`signOut`: `user_request`, `inactivity` or `not_stated`), also for a sign-out through Cloudflare Access.

### Sites, organizations and search

- **Erasing an organization deletes the mail of its tickets:** the messages filed on them, and messages without a ticket that refer to one of them. Messages that refer to no ticket stay in the review queue of the partner.
- **Withdraw a confirmed organization erasure.** `POST /admin/tenant-erasure/withdraw` stops one that has not begun. Restoring an archived organization withdraws it too; the restore is refused once an erasure has begun or was interrupted.

## Migrations

The first three below write to existing rows. The others add columns, small tables, functions and indexes and change no row of yours. Indexes on existing tables are built without blocking writes, except a small one on `contract_billing_periods`.

- `2027-03-02-140300-device-patches-pending-since-backfill.sql`: writes a date to every pending row of `device_patches`, in one statement. It takes longer on a server with many devices.
- `2027-03-02-140000-discovered-assets-probe-response-real.sql`: changes the type of one column and rewrites `discovered_assets`, one row per discovered network device.
- `2027-03-01-100000-software-vulnerability-platforms.sql`: adds a column to `software_vulnerabilities` and marks CVEs for a new import from NVD, because the platform of a match was not stored before (#15185). It changes no match itself. The import runs in the background after the upgrade, 60 CVEs in 10 minutes, or 400 with an NVD API key: about 30 hours or 4.5 hours for 10,800 CVEs. Until a CVE is imported again, a match for the wrong platform can still show.
- `2027-03-01-110000-ticket-resolution-note-portal.sql`: a column on `tickets`. Resolution notes written before the upgrade stay hidden in the portal.
- `2027-03-02-130000-ticket-email-intake.sql`: the table `ticket_email_intake`.
- `2027-03-02-130100-billing-work-recovery.sql`: columns that mark open billing work. Existing rows get no mark. A small index on `contract_billing_periods`.
- `2027-03-02-135000-deployment-results-window.sql`, `-135100-deployment-results-window-next-check-idx.sql`: columns on `deployment_results` and a small index. Existing rows stay empty.
- `2027-03-02-135200-org-tenant-status-resolver.sql`: one function.
- `2027-03-02-140200-device-patches-pending-since.sql`: the column that the first file in this list fills.
- `2027-03-03-100000-remote-session-sign-in-epochs.sql`: four columns on `remote_sessions` and `tunnel_sessions`, and new versions of four trigger functions.
- `2027-03-03-100100-mail-links.sql`: the table `mail_links`.
- `2027-03-03-100200` to `-100700` (six files): columns on `event_delivery_receipts`, `ticket_outbox`, `alerts` and `alert_notifications`, the table `log_forwarding_cursors` and four indexes. `-100700` is the index on `device_event_logs` named above.
- `2027-03-03-100800-automation-runs-running-idx.sql`: a small index on `automation_runs`.
- `2027-03-03-100900-backup-jobs-dispatch-claim-and-result.sql`: adds five columns to `backup_jobs`. Existing rows stay empty. `2027-03-03-101600-backup-jobs-received-result-idx.sql`: a small index on them.
- `2027-03-03-101000-org-job-requests-sign-of-life.sql`: adds a column to `org_job_requests`. Existing rows stay empty.
- `2027-03-03-101100-pam-open-actuations-idx.sql`, `-101200-automation-runs-webhook-delivery.sql`, `-101300-ai-agent-runs-open-idx.sql`: small indexes on `pam_actuations`, `automation_runs` and `ai_agent_runs`, and two columns on `automation_runs`.
- `2027-03-03-101400-users-signed-out-auth-epoch.sql`: adds a column to `users`. Existing rows stay empty.
- `2027-03-03-101500-patch-jobs-turns-checked-at.sql`: adds a column to `patch_jobs`. Existing rows stay empty.
- `2027-03-03-101700-device-event-logs-to-forward.sql`: adds a column with a constant default to `device_event_logs` (no rewrite), and a trigger for rows that change their organization.
- `2027-03-03-101800-mobile-devices-installation-id.sql`: adds a column to `mobile_devices`. Existing rows stay empty.
