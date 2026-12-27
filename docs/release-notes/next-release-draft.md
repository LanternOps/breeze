# Next release — draft notes

Running scratch list for the next tag. **`/release` Step 1 reads this file** and
folds each entry into the GitHub Release body (mostly Self-Hosting / Upgrade
Notes), then clears it in the same PR that publishes the release.

Add an entry the moment you introduce something an operator or self-hoster would
notice — a new env var, a new log line, a new metric, a changed default, a
behaviour change. A commit subject weeks later will not carry it.

Last release: **v0.133.0** (tagged on `76f3485846`). Next: the release after v0.133.0; the range is `v0.133.0..main`.

Entries that shipped in v0.133.0 were removed on 2026-12-17: every entry that was in this file at `76f3485846`, the commit v0.133.0 is tagged on. They are in that release's body and in this file's git history. No entry had been added after that commit. "Release to-do" was left as it is.

Complete up to #15304 (2026-12-25): every pull request merged after v0.133.0 has a line below, or changes nothing that a user, an administrator or a self-hoster notices in this release. Numbers in brackets are pull requests. A pull request that is merged later adds its own line under its area.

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

### Before you upgrade

**Do this before the upgrade**

- **Take a fresh database backup, end long sessions, and do not upgrade during a dump or export** (#12382, #14973, #14944, #15233, #15253). One migration permanently removes two old Microsoft sign-in columns from the portal user table; the backup is the only copy of their values and the only way back to v0.130.x or older. Many migrations need a short lock on a table. End database sessions that have been open for long or are idle in a transaction, or everything that writes to that table waits behind them. Several migrations wait at most 5 seconds: if the wait runs out, the API start fails with `canceling statement due to lock timeout`, nothing is lost, and the next start tries again. If the index build on the command table is interrupted, the next start stops and names it: run `DROP INDEX CONCURRENTLY public.idx_device_commands_latest_wins;` and start again.
- **Stop every old API and worker instance in the same step** (#12382, #14722, #14871). Instances on v0.130.x or older fail once the two columns are gone. An old instance that saves a software policy after the upgrade takes "Permitted, not required" off its rules. Your own scripts that insert into `portal_users` must set `browser_access`. With `AUTO_MIGRATE=false`, the export of an organization fails until the migrations are applied.
- **Upgrade the server first, API and worker together, then the agents** (#15174, #15171, #15112, #15253). The new agent sends the data of VNC sessions and of patch scans in a form that this server reads. New agents come with the server's release, so the normal order is right. If you promote agents yourself, promote them after every API and worker instance runs this version.
- **Look for PSA connections that read Paused** (#15031). Pausing a connection changed only its label before. From this release a paused connection creates no alert tickets. Choose **Resume** on each one that should go on.
- **Decide open AI approvals that change a policy or an automation** (#15209, #14722). Some of them are refused after the upgrade, because what they were made for has changed. Ask for them again.
- **Check the space or the cost limit of SQL Server backup destinations** (#15256). A full backup and its log backups now stay as long as another stored backup needs them. With a plain retention period this adds a little. With daily, weekly, monthly and yearly retention and no version limit we estimate about half as much again, growing over the first year. Schedule full backups even if you rely on log backups: with logs only, nothing can be removed.
- **Save scripts with the identity they need.** Running a script as another identity than the saved one now needs the permission to edit scripts (`scripts:write`), in the run dialogs, the API, the assistant and MCP, and Fleet Hygiene. In monitors, Jobs, policies and flows it is needed to set **Run as** at all. The built-in technician roles do not have it. If your technicians start a script with another **Run as**, or an API client sends `runAs`, save the script with that identity, twice if you need both. API clients without the permission leave `runAs` out when they create or change monitors, Jobs, policies and flows. Stored monitors, Jobs, policies and flows keep running.

**Check after the upgrade**

- **Deferred patches start to wait** (#15246, #15252). A deferral had no effect before. Now a patch deferred to a date in the future is held until then, and one without a date is held until somebody decides. Some older deferrals made for one organization hold the patch for all of your organizations. Open the patch list, filter by **Deferred** and go through it once, security patches first. An install that is already queued for an offline device follows the decision too.
- **Automatic software uninstalls wait longer and stop after 5 attempts** (#14700, #14697, #14819). An uninstall that a software policy starts waits up to 7 days for an offline device (about 30 minutes before), so a device that was away can lose the application when it returns. After 5 failed attempts in a row the page shows "Gave up after 5 attempts", and **Remediate** starts it again. An automatic uninstall also waits while a maintenance window suppresses automations. `SOFTWARE_UNINSTALL_REMEDIATION_MAX_ATTEMPTS` changes the limit; the Compose files do not pass it, so add it in an override.
- **Approve in Software Inventory now means permitted, not required** (#14708, #14722). An approved application is allowed where it is installed and is no longer reported missing. The upgrade converts earlier approvals: every rule in an organization's "Default Allowlist" that has only a name and a vendor, also one typed by hand. If an application must be present, open the list and turn off **Permitted, not required** on its rule.
- **Automations in a configuration policy have a quiet period** (#14451, #14439, #15209). A device runs the same automation at most once in this time. Automations that you already have run as often as before: the upgrade sets their quiet period to 0, unless they have several triggers or somebody chose another value than 60. If you had set 60 on purpose, set it again. New automations start with 60 minutes, counted from the scheduled time or the event, so an hourly schedule still runs every hour. An automation with a quiet period starts at most 60 event-started device runs a minute and needs Redis.
- **More devices can show a failed patch scan** (#15277, #15288, #15290, #15295). With the new agent, a scan that could not reach its update service, or that ended with errors, reads failed with the reason. Such scans could read completed before, and the device looked up to date. Look at the devices that fail again and again: often one update service or package source does not answer. On a Mac, the firewall must let `gdmf.apple.com`, `updates.cdn-apple.com` and `swscan.apple.com` through. On Linux, a repository that is gone for good must be disabled, and at least one package source must carry the operating system itself. The security source of Debian or Ubuntu alone is normally enough, but then only security updates are listed.
- **A few more Windows devices can show "Reboot pending"** (#15226). With the new agent, a file rename that Windows keeps in its second registry value counts too. Windows seldom uses that value. Where a policy restarts devices with a pending reboot, such a device is restarted as well.
- **Compliance rules that can only fail must be completed** (#15105). They stay as they are and go on failing. When somebody presses **Save** on that tab of the policy, the page marks them, and they must be completed before the tab can be saved.
- **Counts and percentages change** (#14996, #15004, #15244, #15259, #15266, #15301, #14568). Security, patch, posture and CIS pages count only devices that were measured. Compliance totals count only the current rules of a policy. The password card shows the share of compliant devices, not an average score. The antivirus page and card report antivirus only, so firewall, encryption and being offline no longer count there, and a Mac without a recognized product reads "Unprotected". Stored security scores correct themselves with the next run. No device became better or worse by this.
- **File backups leave out application caches** (#14581). Every policy, also an existing one, now leaves out a built-in list of folders that applications rebuild by themselves, such as browser caches, temporary files and `.cache`. To back them up again, turn off **Skip application caches** on the policy's Backup tab; **What is skipped** shows the list. The first backup after the upgrade sees these folders as removed. No agent update is needed.
- **SQL Server and Hyper-V backups without a restore point** (#15260). If a completed backup of a device that had no WebSocket connection is missing from the list of restore points, it cannot be restored from Breeze. Run it again.
- **Backups of a bare drive letter get larger** (#15053). If a policy selects `C:` without the backslash, the next backup with the new agent covers the whole drive. Check older restore points of such devices: a run without a shadow copy saved only one folder.
- **Registry values edited in Remote Tools before** (#15032). A 64-bit number above 9,007,199,254,740,992 was saved rounded, and a list value lost its empty entries. If somebody edited such a value, compare it with a known good device.
- **Custom fields enforce their rules on every write** (#15017). Length, pattern and "Required" are checked for imports, scripts and the API too. Check scripts and integrations that write custom fields.
- **API keys with `configuration:read` can read flow definitions** (#14944). The Partner API has an export of flows that this scope opens. Webhook secrets are never included. Remove the scope from keys that should not read flows.
- **Full Disk Access on Macs** (#15197). On macOS 13 and later, the console shows Full Disk Access as granted only when both the agent and its desktop helper have it. A Mac where only one of them has it changes to missing. Allow both programs in System Settings.
- **Major macOS upgrades need a manual approval** (#13509). Once a Mac runs the new agent, a major macOS upgrade is a feature update, and an update ring that does not approve feature updates leaves it for you on the **Patches** page. Point releases and security updates follow the ring as before.
- **Device filters** (#14354, #14395). A Tags "contains" condition now works, so a dynamic group that has one can gain devices. A condition on the number of accounts no longer matches a device that reported none, so such a group can lose devices.
- **Scripts that run as the logged-in user** (#14456, #14457, #14746, #13691, #14878). With the new agent, such a script on Linux or macOS goes to the person at the screen and does not run at the login window. A Linux host with several signed-in users and no active screen does not run it either: use **System** there. On Linux it starts in a private folder, normally `~/.cache/breeze/scripts`, so use full paths. The agent sets up a helper for each user and creates the group `breeze`; the user normally has to sign in again once.
- **Notification channels, jobs and webhooks** (#14433, #14961, #14593). Enter the message templates of a notification channel again; they were not stored before. A job that is set to notify on failure needs a channel before you can save it. Webhooks and automations that listen for `patch.installed` or `patch.failed` now also get these events for winget installs.
- **CVE findings can drop** (#14484). CVEs that name one version of a product are now matched to that version only. Breeze fetches the affected CVEs from NVD again in the background and then closes findings that no longer match. The server needs outbound access to NVD, and an `NVD_API_KEY` makes it faster.
- **Invoices with a number and no sent date** (#15012). If **Issue & send** failed on an invoice, it may have been issued without an email. Open it and send it.
- **Scheduled software reports have more rows** (#15011). The report could be empty or out of date before. Above 4,000 rows the email has a link instead of a PDF.
- **The classic Devices list is gone** (#14447). **Use the classic list** is no longer offered, and links with `#list=classic` open the new list. The VPN filter, sorting by disk usage and the scope switch for disk usage are not in the new list.

**If you run the server yourself**

- **Monitoring stack: Grafana Alloy replaces Promtail** (#13325). Only with `docker-compose.monitoring.yml`. Take the new Compose file and `monitoring/alloy-config.alloy`, then start with `--remove-orphans`, or each log line is stored twice. `ALLOY_IMAGE_REF` replaces `PROMTAIL_IMAGE_REF`. Keep the `promtail_positions` volume, and move your own changes to the Alloy file.
- **Health checks** (#14545, #13794). `READINESS_CACHE_TTL_MS` now defaults to 4000. A value of 5000, the old example, runs as 4000 and logs a warning: set 4000 or remove the line. If Redis loses its data while Breeze runs, recurring jobs come back by themselves within a minute, and the log names them in a line with `[jobSchedulerLoss]`. If one cannot come back, `/ready` answers 503 and that line starts with `[CRITICAL]`.
- **Cloudflare Tunnel** (#15285). If you copied the path list or the `remote_ip` tip from the older docs page into your own setup, compare it with the page as it is now.
- **S3 backups can use more server capacity** (#14865). A backup or restore session may handle up to 500 files a second while the API is healthy (100 before). `BACKUP_STORAGE_SESSION_MAX_OBJECTS_PER_SECOND=100` goes back.
- **Saved filters**. The table of saved filters is still there in this release; a later release removes it. Convert or save the filters that are left on the **Device Groups** page. The old saved filter addresses of the API end on January 31, 2027.
- **Preview key for displays** (#15069). If `BREEZE_PREVIEW_FEATURES` names `remote_multi_monitor`, the name is ignored and logs a warning. You can remove it.

### API clients and scripts

- `POST /system-tools/devices/:id/files/trash/purge` needs `trashIds` or `purgeAll: true`; an empty request is a 400. (#15032)
- When a device does not answer in time, SQL Server and Hyper-V backups, discoveries and actions answer 503 with the code `command_timeout`; they answered 200 before. A backup that was never sent answers 503 with `command_not_sent`. (#15018, #15006, #15145)
- `GET /incidents/:id` returns `timeline` beside `incident`, and the list of incidents no longer has it. Closing a closed incident is a 400. (#15215)
- `summary.averageScore` of `GET /cis/compliance` and `compliancePercent` of the password policy are `null` when nothing was measured. (#14963, #14996, #15004)
- `GET /devices/:id/filesystem` answers 200 with `data: null` for a device that was never scanned; 404 means that the device was not found. (#14609)
- `from` and `to` of `GET /invoices` apply to the issue date, a date that is not on the calendar is a 400, and `GET /contracts` applies its `cursor`. (#15015)
- An unknown key in the `templates` of a notification channel is a 400. An empty or `null` `notificationTargets` on `/automations/:id` clears the stored targets; leave the key out to keep them. (#14433, #14961)
- `?orgId` on the list of device groups no longer narrows the device count of partner-wide groups. (#14615)
- `GET /remote/sessions/history` answers 400 to a date it cannot read. (#15032)
- `PATCH /time-entries/:id` answers 400 when `startedAt` or `endedAt` is `null`, `0` or a boolean. (#15200)

### New optional settings

No new setting is required. An `.env` from v0.133.0 works unchanged.

- `AGENT_WS_TUNNEL_BYTE_BUDGET_CAPACITY`, `AGENT_WS_TUNNEL_BYTE_BUDGET_REFILL_PER_SECOND`, `AGENT_WS_TUNNEL_MESSAGE_BUDGET_CAPACITY`, `AGENT_WS_TUNNEL_MESSAGE_BUDGET_REFILL_PER_SECOND`: how much VNC and proxy data one session may send. The defaults fit several screens at once. (#15174)
- `BACKUP_STORAGE_SESSION_MAX_OBJECTS_PER_SECOND` (500, 100 to 1000): files a second for one backup or restore session. (#14865)
- `BACKUP_GC_DRAIN_RETIRED` (`report`; `off`, `on`): the extra clean-up of expired restore points. (#14960)
- `SOFTWARE_UNINSTALL_REMEDIATION_MAX_ATTEMPTS` (5): attempts of an automatic uninstall. Not in the Compose files. (#14700)
- `PATCH_INSTALL_OUTCOME_RETENTION_DAYS` (180) and `PATCH_INSTALL_OUTCOME_RETENTION_ENFORCE` (`false`): install results are kept until you set the second one to `true`. (#14563, #14593)

### Going back to an older version

- **To v0.133.0** (#15294)**:** set `BACKUP_SNAPSHOT_CLEANUP_CRON=off` first if your storage holds backups that this database does not know, because the older version deletes them after 9 days. Automatic work that v0.133.0 does not know, such as deferred patches that wait, stops, and software that was approved earlier counts as required again after somebody edits its policy there.
- **To v0.131.x or v0.132.x** (#14871)**:** stop the API and the worker, and run this SQL as the database owner first. It changes nothing where the old column is already empty.
  ```sql
  BEGIN;
  SELECT set_config('breeze.scope', 'system', true);
  UPDATE unifi_integrations i SET api_key_encrypted = NULL
   WHERE EXISTS (SELECT 1 FROM unifi_integration_keys k WHERE k.integration_id = i.id);
  COMMIT;
  ```
- **To v0.130.x or older** (#12382, #14871)**:** restore the backup that you took before the upgrade.

## Known issues (fold into the release body)

- **Held versions:** while a version is held, agents refuse every version of that package until you release the hold. **Install anyway** on one device still works.
- **Amazon Linux 2023** machines behind the newest release read "Not scanned", and their scan button reports a problem.
- **SQL Server backups with go-sqlcmd 1.8.2** fail with a clear status, because that version refuses an option that the agent uses. Version 1.11.0 and ODBC 17 or 18 work.
- **Long backups:** a running backup can be marked failed when the agent loses its WebSocket connection for 15 minutes, although the device stays online.
- **SQL Server backup files** can stay in SQL Server's own backup folder when the agent restarts during a backup. You can delete them when no backup is running.
- **Old Safari and Firefox versions:** choosing **Stay** after Back drops the pages that Forward could open.

Listed for v0.133.0; no pull request in this range names them as fixed. Check each one before the tag.

- **Breeze Assist on Linux:** it opens, but it cannot connect to the agent, so requests are not available (#13233). After an agent restart with a user signed in it cannot connect until the computer restarts (#14330).
- **Breeze Assist on macOS:** no notification when a technician replies; the reply is in Assist when the person opens it (#14345). On macOS 27 there is no Assist icon in the menu bar (#14346).
- **Breeze Assist on Windows:** a click on a reply notice in the notification center does not open Assist (#14331). After an agent restart Assist is absent for about half a minute (#13773).
- **macOS remote desktop:** the desktop stays black after sessions on a Mac that lost its wallpaper recovery file (#14347).
- **Agent:** each update leaves its downloaded installer in the temp folder (#14382). On a Linux computer with a desktop session, the watchdog cannot reach the agent after a restart and later uses its fallback mode; an update offered then is held for an hour (#14425).
- **Backups:** a stopped backup shows as "completed with warnings" and leaves partial data in the destination (#14381).
- **Remote desktop** can fail to start on a Windows server whose user session is in RDP or is a disconnected RDP session (#2160); run `tscon <session id> /dest:console` from the device's Terminal first. Between two machines on one network it can fail without hairpin NAT (#11293). Sites that block outbound UDP need TURN over TLS on port 443 (#11838). A Windows elevation prompt may not show in the viewer on some machines (#5484).
- **The first AI chat message after an API restart** can pause the API for several seconds (#11004).

## Features / API

### Devices and device groups

- **Lock** (#14391, #14443). Tick devices and choose **Lock** to lock all signed-in sessions. It needs agent 0.134.0 or later on Windows or Linux and the same permission as a restart. macOS is not supported. A device that is offline is locked only if it comes back within 15 minutes. On Windows, the Breeze user helper must run in the session.
- **Bulk actions on more device lists** (#14374, #14442). Encryption, Firewall, Password policy, Antivirus, OneDrive, vendor updates and the Terminal and File Transfer launchers offer the actions of the Devices list. Lists where no bulk action makes sense have no tick boxes.
- **Device groups on your dashboard** (#14701, #14707, #14696). Choose **Show on dashboard** on a group to see its device count on your own dashboard, for up to 8 groups. The count opens the devices.
- **Device groups on the device page** (#14954). The Details tab of a device lists the groups it is in, whether jobs on each group run on it and, for a group that needs review, whether the device was admitted. API: `GET /devices/:id/groups`. `groups` on `GET /devices/:id` is unchanged.
- **Leave out sites in a group rule** (#14702, #14704). The Site condition of a device group also offers "is not" and "is none of", so a group can cover every site but some.
- **Connect from the Devices list** (#15147). **Connect** is in each row and on each card, and **Connect with…** in the row menu lets you choose the tool.
- **Guest VMs, boot profiles and badges in the Devices list** (#14452, #14461, #14468, #14595, #14597, #14745, #14982). Guest VMs stand under their host and can be folded, in the table and in the grid. The offline profiles of a multi-boot machine are folded under the active one; **Collapse linked inactive profiles** under **More actions** changes this. When some guests of a host are on another page, the list says so and links to them. Row badges such as "Update stuck" are back, and Enter opens a device. The list says when a selection includes folded devices. API: agent rows of `POST /devices/query` carry an optional `vmGuestTotal`.
- **Maintenance in the Devices list** (#15233). A device reads Maintenance for as long as its maintenance runs, and the filters, counts, bulk actions and CSV export agree with that. Removed devices can be listed again with **Show removed devices**.
- **One device menu everywhere** (#15108, #15147). **More actions** on a device is the same menu on desktop and phone. An action that is not possible says why, and a double tap no longer confirms the question it opens. Tickets and incidents offer the same menu for their device.
- **Device page** (#15245, #15046). The page works in the device's own organization, whichever one is chosen in the header. It shows when the device is in maintenance, until when and why. Texts and errors appear in your language, a failed read offers Retry, and a device you have no access to says so.
- **One name for a device** (#14614, #14754, #14755, #14758, #14929). Tables across the console show the display name with the hostname below it, and several searches find both. The privileged access CSV has a new last column, `deviceName`.
- **Filters on a phone** (#15084). The filters of a device list open from one **Filters** button.
- **Device group pages** (#15129, #14599, #14611, #14612). Static groups list all their members, and with all organizations in view each group names its organization. The review list shows all five decisions as buttons, and group rules and list filters use the same words.
- **Start and end maintenance** (#14743). The actions are now called **Start maintenance** and **End maintenance**. On the device page they are under **More actions**, not under Power.
- **Device filters** (#14354, #14395, #14410, #14939). A Tags "contains" condition works. A condition on the number of local or administrator accounts no longer matches a device that reported no accounts. A link or saved filter that cannot be read says so and loads nothing until you clear it. API: a filter value that its field cannot read gets a 400 that names the field.
- **Devices list** (#14747, #14619, #14744, #14592, #14617, #15010, #14615). Network and manual assets open from the list, and the edit window loads the whole record first. **Export CSV** exports the list you see. Select all and export wait until the new rows are there. The bulk bar stays in view while you scroll. The number of matches of a partner-wide group covers all organizations you can open.
- **Small device faults** (#14613, #14600, #14590, #14604, #14271). Start chat is not offered for quarantined devices and says why a chat cannot start. Codes in fleet findings and OneDrive drift read as words. Escape closes **Add filter**. The terminal says "Connected!" only when the device is connected. Script history, the fleet report and filter details show the right values.

### Sites, organizations and search

- **A full page for each site** (#14536, #14547, #14546, #14559, #14561, #14569, #14938). Click a site under **Sites** or on an organization's **Sites** tab. **Overview** shows the address, the contact and counts for devices, policies, open alerts and network assets, and each count opens its list. **Devices** is the full device list of the site. **Configuration Policies** shows what is assigned at the site and what reaches it from the partner, the organization and device groups. API: `GET /orgs/sites/:id/summary`.
- **Other pages filtered to one site** (#14550, #14554, #14552, #14555, #14551, #14557, #14556, #14560, #14930, #14570). From a site's Overview you open its network map, network assets, network changes, baselines, printers, alerts, software, tickets and monitoring. A "Site" chip shows the filter; remove it to see the whole organization. API: an optional `siteId` on alerts, the alert summary, software inventory, tickets, monitoring assets and monitors.
- **Search finds customers, sites and tickets** (#14539, #14558, #14926, #15122). Global search (Cmd/Ctrl+K) opens an organization or a site by name, one of their tabs directly, and a ticket by its number or a word in the subject. An alert in the results opens the alert. Each kind needs its own read permission.
- **Users of a customer organization** (#15201, #14822, #14846). An organization has a **Users** tab. There you list its members, invite somebody, change a role, remove a member, reset MFA and send an invitation again without switching to that organization. It is for partner staff with access to all organizations and the permission to read users; changes need MFA. API: `/orgs/:orgId/users`.
- **Move a user to a customer organization** (#15270, #14846). In **Settings > Users**, **Move to organization…** takes a person off your team and makes them a member of one customer organization, with the role and sites you choose. The dialog shows what ends with the move, such as sessions and API keys. It needs access to all organizations, the permissions to invite and to remove users, and a passkey or authenticator code. API: `POST /users/:id/move-to-org`.
- **Organization page** (#14553, #15129, #15094). Overview links to the customer's policies, software, network assets and network map. Devices in maintenance, quarantined, updating or pending are counted apart from offline ones, and the critical alerts listed are the ones that are counted. Breeze asks before a document is shown to the customer in the portal.
- **One layout for record pages** (#14999, #15044, #15061, #15094, #15042, #15043). Sites, organizations, flows and configuration policies show breadcrumbs, the name, one main button, and the rest under **More actions**. Back and Forward between tabs do not reload the page. When access is refused you can try again without a reload.
- **Deleting and merging organizations** (#15249, #15258). Both work when a policy of the organization uses a backup profile or a compliance policy from the library. A merge combines built-in alert rules that both organizations have, keeps all alerts, and its result says what was combined or switched off. Alerts and automations follow the merge into the surviving organization. **If deleting an organization failed before, ask for the deletion again.** A merge that failed can be started again.

### Remote access and device tools

- **Display picker for everyone** (#15069). The picker for devices with two or more displays is no longer a preview. Viewers 0.132 and 0.133.0 show it as soon as the server is upgraded.
- **File browser asks before it replaces** (#15032). Copy, Move and Upload name what is already in the target folder and offer to replace it or leave it out. Copy and Move work on Windows. A refused action gives the device's own reason, and a folder copy says how many links it left out. API: a copy or move that would write over its own source fails with `source_inside_target`.
- **Event logs, tasks, services and processes** (#15032, #15243). Event log filters go to the device and cover the whole log, with a button for older events. Pages no longer show details that the device does not send.
- **An action without an answer is not called failed** (#15032, #15240, #15204, #15145). When a device does not answer in time, file, registry, process, service, task, Hyper-V and SQL Server actions and script starts say that the outcome is not known and what to check, instead of "failed" or "Internal Server Error". API: such answers carry `unverified: true` or a code such as `command_timeout`, with status 503.
- **Session history** (#15032, #15113, #15243). It covers all your ended sessions, not only the newest 100, with totals, search and date filters that can be bookmarked. The export holds exactly what the page shows, with the display name of the device as a new last column. You can connect again from a row.
- **Remote access pages name the device** (#15113, #15032). They show which device and organization you are working on. Quick Support asks before it ends a live session. A proxy tunnel that did not open, a refused VNC password and a VNC session that dropped give the reason. The trash names what could not be restored or deleted.
- **Registry editor** (#15032). A 64-bit number above 9,007,199,254,740,992 is shown and saved digit for digit. A list value is saved with its empty entries, once the device runs the new agent; until then a list can be read but not edited. An edit is refused when the value on the device changed in the meantime. API: `PUT .../registry/value` refuses a JSON number above 2^53 for a `REG_QWORD` (send the digits as text) and takes an optional `expected`.
- **Copying a file into its own folder** (#15035). On macOS and Linux this left the file empty. The copy is now refused and the file stays as it is.
- **File actions use the items shown as selected** (#15045). Delete, copy and move no longer include files of the folder that was open before.
- **Remote sessions** (#14499, #15076, #14469, #15286). Sessions that renew at the same moment stay open, and remote desktop, terminal and VNC sessions through the server do not pause for a moment while they renew. Input over the WebSocket connection arrives once and in order. An ended tunnel keeps its first reason.
- **VNC sessions** (#15174, #15171, #15113). VNC data is sent in larger pieces and nothing is lost on the way. A session that goes over its limit ends with a reason. The clipboard says when characters cannot be sent.
- **Endpoint messages** (#15032, #14750). A message reads "Retracted" only when the device answered. **Send message** says at once when endpoint messaging is off for the organization.

### Patches

- **Devices behind a patch as a list** (#15257). Click the number of devices behind a patch and choose **Open as a list** to see them on the Compliance tab, tick them and install. The number no longer includes removed devices.
- **Patches that an update ring holds with no end date** (#15216). Update Rings has a **Held indefinitely** column, and the ring editor warns before you save such a rule. This concerns updates without a release date in a ring with a deferral. API: `GET /update-rings/held-indefinitely`.
- **Hold a version** (#14602, #14625). On **Patches**, the **Held versions** tab holds back a version of a winget package for all your customers, in patch jobs, device installs and software updates. **In this release a hold stops every version of that package, also a newer one, until you release it.** You need the permission to run actions on devices, access to all organizations and MFA. **Install anyway** on one device's Patches tab still works.
- **Suspend BitLocker before a restart** (#14459, #14390, #14431). The Patch tab of a configuration policy has the switch **Suspend BitLocker before restart**, off by default. It is for PCs with a BitLocker PIN or startup key. With the switch on, a Windows device with an agent older than 0.133.0 is not restarted until its agent updates or you choose **Don't suspend BitLocker this time**. A restart with a delay is refused. Turning the switch on needs MFA. API: `bitLockerChoice: "none"` on a restart; a misspelled BitLocker field gets a 400.
- **Deferred patches wait** (#15246, #15252). A patch deferred to a date is not installed before that date, and one deferred without a date waits until somebody decides. The list shows **Deferred until** with the date. An install that is already queued for an offline device follows the decision: the device leaves that patch out, installs the others, and the job says why.
- **Approve, decline and install say what they cover** (#15099, #15093, #15246, #14753, #14748, #14591). Approving or declining several patches asks first and names who the decision counts for. Declining lets you choose between this scope and all rings. The result says how many patches it covered. **Unapprove** removes only the approval. The pages say why a patch is left out, held or approved by a ring. **Install patches** counts only devices with something to install.
- **Patch scans that find nothing** (#15253, #15280, #15290). A Linux device without outstanding updates reads scanned and compliant instead of "Not scanned", and updates installed outside Breeze leave the pending list at the next scan. A machine whose package sources cannot be reached says so and keeps its list. This needs the new agent.
- **Patch scans that fail say so** (#15277, #15280, #15288, #15290, #15295). A scan counts as complete only when the update system confirms it, on Windows, macOS and Linux and for winget and Chocolatey. An open Chocolatey update stays listed while its source is away, and a Mac that cannot reach Apple's update servers no longer looks up to date. When it could not look at everything, the updates it found are still listed, and the scan says what to check. This needs the new agent.
- **Patch installs and history** (#14042, #15278, #14467, #14573, #14624, #14498, #14788). An install that takes longer than 30 minutes is no longer reported as failed. One that was canceled before delivery reads "Cancelled" with the reason, not "Pending". A restart after an install is sent again when it did not go out. Winget packages with "+" in their ID are accepted. Installed updates that a device no longer reports leave the list. **Compliance** opens with all update rings selected.

### Software

- **Remove software from many devices** (#14703, #14733, #14756, #14785, #14791, #14802, #14838, #14861). Choose **Remove from devices** in **Software Inventory** or on an application's devices. The window shows the devices for each organization and names the ones it skips, with the reason. One removal covers up to 500 devices, and you follow the state of each. Offline devices follow when they check in, up to 7 days later. **Stop removal** cancels what no device has picked up yet. It needs the permission to run actions on devices and MFA. The Breeze agent and Breeze Assist are not removed this way.
- **Keep removing** (#14735, #14771, #14778, #15238, #14951). Choose **Keep removing** on a title, or turn on **Uninstall when found** on a blocklist rule. Breeze then uninstalls the application whenever it is found. This adds the title to the organization's Default Blocklist and turns on enforcement of that list. **Stop removing** ends it, and the title stays blocked. The page says when nothing will be removed, for example because the list is inactive.
- **Approve, deny or clear many titles** (#14695, #14708, #14721, #14722, #14772, #14951). Filter Software Inventory by policy status, tick up to 1,000 titles and choose **Approve**, **Deny** or **Clear Status**. This needs one organization selected in the header. **Approve** also works on a denied title and takes it off the blocklist.
- **Deploy one package across organizations** (#14712, #14716). With all organizations selected, the deployment wizard can target partner-wide device groups. It installs packages of the partner on up to 500 devices and creates one deployment for each organization. It is for partner users with access to all organizations and needs MFA.
- **Run a script on the devices of an application** (#15137). **Run script** is available on the devices of a title in Software Inventory.
- **Deployment wizard** (#15093, #15099, #15238, #14997, #14440). It finds every package of the library and keeps the package you opened it from, or says why that one cannot be deployed. The last step names the devices, groups or filter, the time or maintenance window with its time zone, and a forced reinstall.
- **Deployments and library lists** (#15137, #15099, #15238, #15196). Filters and search cover every deployment and the whole library, and results can be paged beyond 200 devices. Canceling a deployment asks first and counts what was really canceled. A deployment for a maintenance window needs a window that is still scheduled and has not ended.
- **Software policies** (#15099, #14819, #15137, #14862, #14700, #14697, #15282). An uninstall that waits for an offline device is checked against its policy again when the device returns, and is canceled when the policy does not ask for it any more. Inactive policies can be listed and activated again, after a question that says what the policy installs or removes. A failed uninstall shows its reason. Recent violations load up to 500 entries and name the policy and the applications. The editor shows the grace period that applies.
- **Edit a software package** (#15204). Name, vendor, category, description and addresses of a package can be changed. The window says what a new name means for flows that deploy it.
- **Software lists after an uninstall** (#14861, #14450, #14410, #14543). They settle sooner. Quarantined devices are left out of the deployment wizard. A software update may run for 2 hours, the same as an install.

### Configuration policies and audit baselines

- **Create a device group from a policy** (#14693, #14694). Under **Applies to** you can create a dynamic group without leaving the policy. Each row shows how many devices it covers, with a link, and a line explains how groups rank.
- **Compliance status of a policy** (#15143). It works for policies of the whole partner too: it covers the devices you can see and names the organization of each. The list pages through all results, and each number opens the matching ones.
- **Policy pickers and texts** (#15135, #15105, #14610, #14956, #14997). Pickers reach every script, software package, notification channel and policy, and keep showing the stored choice. The choices for a failed automation step say what happens: "Notify" stops the remaining steps on that device, as it always did. For reviewed device groups the editor says which features wait until a device is admitted.
- **Compliance rules must be complete** (#15105, #14963, #15004). A rule that could only fail can no longer be saved. **Save** names the rule set and goes to the field. Disk space rules save the value they show, and required software asks for a version or "Any version". **Deploy software** is no longer offered as a remedy, because it installed nothing; use a software policy for that.
- **Maintenance settings no longer offer notifications** (#14963, #15004). "Notify before", "Notify on start" and "Notify on end" could be saved, but no notification was ever sent. They are gone from the form and stored values are kept.
- **Audit baselines** (#15105, #15004, #14404, #14591). Approve, Reject and Execute ask first and say how many devices were asked, left out and failed. Switching a baseline on or off changes nothing else in it. Baselines are changed by people with access to all sites of the organization; others see them without the controls. A baseline for Linux or macOS says that Apply is only for Windows. API: in an update through `POST /audit-baselines`, a field that the request leaves out keeps its stored value.
- **Configuration policy page** (#15105, #15043). The Backup tab of a policy no longer says that a provider does not support a lock when the destinations could not be read. When the server refuses to read a policy again while you have unsaved changes, the page keeps them and offers Retry.

### Alerts and monitors

- **Act on an alert from every place** (#15122, #15147, #15223). Suppress, end a suppression, dismiss and resolve an alert, with an optional note, from the list, the side panel, the alert's own page, the device's Alerts tab and the ticket it belongs to. This includes alerts suppressed "Forever". **Resolve group** asks from three alerts on.
- **Script monitors that wait** (#15269). A script monitor can wait until the script has kept failing for 1 to 1440 minutes before it alerts. Without this setting it alerts at the first failure, as before.
- **Monitor duration** (#15287). A new bandwidth, disk I/O or process resource monitor saves the duration that the form shows. Before, the form showed 5 minutes and saved none: open such a monitor and set the duration if you want one.
- **Event log monitor by Windows event ID** (#14805). The optional field **Windows event IDs** takes up to 50 IDs, for example `4625, 4740`. Only these events count. Empty counts every event, as before.
- **Filters on Alerts** (#15136). Alerts uses the filter bar of the Devices list. Search, status, severity, time range and device filters stay in the link. You can filter by a device group and save the device conditions as a group. Dismissed alerts are hidden until you choose a status, and the bar says so. Old links still open.
- **Alerts name the customer** (#15122, #15241). Alerts and groups of related alerts name their organization, and the alert's page also its site. The list keeps its page and fits a phone.
- **Monitors and channels** (#14623, #15241, #14956, #14997, #14433, #14485, #14752). A cooldown of 0 minutes works. The monitor list follows the chosen organization. The editors keep a stored channel, policy or script that is no longer in the list. The message templates of a notification channel are saved. Antivirus alerts show readable text; edit and save an existing antivirus monitor to get it. A refused **Acknowledge** or **Resolve** says so.
- **Saving or turning on a monitor that runs a script or a command needs `scripts:execute`.** This is the rule that automations follow. It covers responses, recurrence actions and the diagnostic script of a **Script** monitor, on the Monitoring page, in the API, in the assistant, in conversions and in Fleet Design; the caller also needs access to each script named. A **Deploy software** response needs `devices:execute` and MFA. The answer is `403` with `SCRIPTS_EXECUTE_REQUIRED`, `SOFTWARE_DEPLOY_EXECUTE_REQUIRED` or `MFA_REQUIRED`, or `400` with `SCRIPT_NOT_ACCESSIBLE`; the bulk action skips such a monitor. Turning a monitor off, deleting it or removing those responses needs nothing more, and the automatic restart of a watched service is not affected. Built-in roles that can edit monitors already have these permissions; check custom roles that have `alerts:write`.

### Flows, automations, jobs and scripts

- **Several triggers on a policy automation** (#14451, #14439, #15209). An automation in a configuration policy can have up to 5 triggers, at most 3 of them schedules, and a quiet period. Use **Add schedule** and **Add event**. The run history shows which trigger started a run.
- **Several triggers in the flow editor** (#14538, #14607). The editor handles up to 5 triggers and a quiet period. An existing flow does not change until you edit and save it. After that its event starts are limited to 60 a minute for each organization, and it can also be started by hand.
- **Partner-wide flows on partner-wide device groups** (#14706, #14720, #14719). A flow for all organizations can target partner-wide groups, and each organization's run acts on its own members. A partner-wide job with such groups can be moved to a flow. Nothing moves by itself.
- **Change many scripts, monitors and flows at once** (#14726, #14724, #14727, #14731, #14732, #14725, #14782). Delete scripts or change their category. Enable, disable or delete monitors. Enable or disable flows and delete drafts. Up to 200 at a time, with the same permissions and MFA as for one item, and the result names what was skipped and why.
- **Number of devices a run reaches** (#15255). The target picker of automations and flows shows how many devices a run reaches, for one organization or for all of them, without removed and quarantined devices. It asks before a change of owner drops the devices, groups or sites you picked.
- **Flows and jobs ask first and keep your edits** (#15103). Disabling flows asks first. After several flows are enabled, the page names those that need a new webhook secret. With all organizations in view, a new flow asks which one it is for. **Run now** links to the run or says why it did not start.
- **All runs of a flow** (#15210). The Runs tab of a flow reaches every run, with the total, a status filter in the link and the schedule in words. API: `GET` of a flow's runs also pages with `cursor`.
- **Jobs and script runs** (#15144, #15241, #15103, #15129, #14962, #14997). Jobs and script runs are listed completely. Jobs offer every script and package and ask for the parameters of their script. A refused run can be corrected and sent again. The list of runs updates while runs wait for their device. A script started on device groups offers the same choices as on the Devices list and shows the groups and the number of devices first.
- **Script runs** (#14594, #15128, #15147). A run that is past its deadline shows as failed. Canceling a script reports what really happened. Script pages offer the scripts of the device's own organization.
- **Editing a job or a flow** (#14961, #14373, #15094). A job keeps its time zone, action settings and channels when you change something else. A target filter needs complete conditions before you can save. When somebody else changed a draft, the message says that it was not deleted.
- **Moving all jobs to flows** (#14944). A job that cannot be moved no longer stops the others, and the answer says how many failed or were left out. API: `POST /flows/conversions/bulk` returns `failed` and `notAttempted`.

### Security, compliance and logs

- **Security numbers count measured devices only** (#14996, #15004, #15244, #15259, #15266, #14963). Security, patch, posture and CIS pages and the password card leave out devices that sent no data and show them apart as **Unknown**, **Not reported** or **No data**. An organization without any reading has no score. The password card shows the share of compliant devices. Compliance totals count the current rules of a policy only. API: `compliancePercent` and `averageScore` can be `null`; `passwordPolicyCompliance` in `GET /security/dashboard` is the share of compliant devices.
- **Antivirus, firewall and encryption** (#14568, #14409, #14446, #14410, #14450, #14603). The **Antivirus Coverage** page and card report antivirus only: "Protected", "Unprotected" or "Unknown". Firewall has an "Unknown" tile, also in the CSV. Encryption counts other methods under "Other". These lists show agent devices only.
- **Threat actions ask and name what they act on** (#15104, #15144). Kill, Quarantine, Roll back, Remove and Restore name the threats and the devices first, on the security pages and on the device. Threats and incidents from SentinelOne and Huntress are listed completely.
- **Scans of all devices** (#15259, #15156). IOC Scans lists the active and past scans of every device, with pages, a total and filters. API: `GET /security/scans`.
- **CIS benchmarks** (#15143, #15145, #15105, #14963, #15004, #15244). The lists page and search over all rows. Before the first scan the page says "Nothing scanned yet" instead of 100%. A scan says for how many devices it was queued and gives the reason when one failed.
- **Privileged access and DNS** (#15104). The "To" date includes the chosen day, and an export that stops at 1,000 rows says so. DNS policies show whether they reached the provider and why not.
- **Audit trail and logs** (#15020, #15244). Each audit row shows whether the action succeeded, failed or was denied. An export of the audit trail stops at the newest 10,000 lines and says so on the page and in the file. A log search that failed shows an error with Retry, and a search saved with "Last 24 hours" keeps that range. Logs follow the organization chosen in the header. API: `result` per entry of `GET /audit-logs`, `matched` and `truncated` in its export, `lastHours` in log searches.
- **Time synchronization by domain** (#15204, #15135). The Time synchronization page lists the AD domains of all devices, the worst first, and every number opens these devices. API: `GET /time-status/domains`.
- **CVE findings and incidents** (#14484, #14495, #14389). CVEs that name one version of a product are matched to that version only. A link on Incidents opens the EDR page. The menu highlights the page you are on.
- **EDR** (#14870, #15031, #15167). A vendor tenant is mapped through one connection at a time; to move it, unmap it on the first connection. When you link an endpoint, a picker searches all devices of the organization. Large Huntress accounts sync.
- **Patch part of the posture score** (#15301). It counts installed and outstanding critical and important patches only, no longer patches that the last scan did not report. Scores can go up or stay the same.

### Dashboard and reports

- **Reports for a device group** (#14705, #14709, #14751). Device inventory, software inventory and compliance reports have a **Device group** card, and the PDF and the email name the groups. If a group is deleted, the next run of the report fails and sends nothing; the question before you delete a group lists the reports that use it.
- **Dashboard and analytics** (#15005). "Critical", "High" and "Medium" each count the open alerts of that severity, and each tile opens exactly what it counts. A value that was not measured is missing instead of 0, and a failed read is an error with Retry. API: `byStatus` in the device counts, `scheduleTimezone` per report.
- **List of reports** (#15005). It loads more, names the time zone of the next run and shows when the last email failed.
- **Software report** (#15011). It lists the applications that agents report now. Above 4,000 rows the email has a link instead of a PDF. A report of more than 300,000 rows fails with a reason: narrow it with a device group.

### Backup

- **Stop many backup jobs** (#14723, #14728). The job list has sorting, pages and tick boxes. Tick jobs and choose **Stop**, up to 200 at a time.
- **SQL Server backup chains** (#15145, #15199, #15230). The SQL Server tab shows the chains of each database, broken ones first, with the device, the last backup and the reason why a chain is broken.
- **Restores run until they are done** (#14549). A file restore stops only after 30 minutes without progress, or after 7 days. Restores and checks use less memory. File backups on Windows also save owners and permissions; this needs the new agent, and restore points made before do not have them.
- **SQL Server and Hyper-V backups can take a day** (#15203). They run for up to 24 hours, whether started by hand or by a policy, and wait up to 7 days for others on the same device. A backup started by hand no longer makes the policy skip its next one.
- **Backups are kept while others need them** (#15256, #15248). A SQL Server full backup, and the log backups in between, stay while a stored differential or log backup cannot be restored without them. The newest complete backup of everything a policy covers stays until a newer complete one has replaced it, and the list says why it is still there.
- **Storage cleanup keeps backups that the server does not know** (#15294). After a restore of the server from an older dump, or on a bucket that already held backups, finished backups without a record stay. The log names them, and the metric `breeze_backup_gc_unrecorded_backups` counts them. Turn cleanup off on a copy of the server that runs beside the live one.
- **File backups leave out application caches** (#14581). Policies have **Skip application caches**, on by default. **What is skipped** lists the folders. API: `skipAppCaches` in the settings of the Backup tab.
- **Backup page says what happened** (#15006, #15018, #15243, #15266, #14608, #15130). Failed, canceled and waiting backups are named as such. A check, a list or an estimate that could not be read shows an error with Retry, not "all is well". Applying a checkpoint, stopping a virtual machine, deactivating a vault and similar actions ask first. Restore as VM offers only backups that can become a machine.
- **Run overdue backups** (#15144, #15018). The button starts overdue devices that are online, the longest overdue first, up to 500 at a time and at a steady pace. You see how far it is, can stop it, and are told what was not sent.
- **Backups to S3 storage** (#14860, #14865). A finished backup is ready to restore up to 5 minutes sooner, and restores can read more files at the same time.
- **Backups that report over HTTP** (#15260). A SQL Server or Hyper-V backup from a device without a WebSocket connection gets its restore point. A backup that reports success without any details is shown as failed, because there is nothing to restore from.
- **Whole drives, checkpoints and storage** (#15053, #14867, #14928, #14976, #14983, #14449, #14403). A selection of a bare drive letter such as `C:` covers the whole drive (new agent). Storage clean-up counts every live backup on a destination, also after a device moves. A backup never shows an earlier job's restore point as its own. UK accounts of Dropsuite can be connected.

### Tickets, time and incidents

- **Work on an incident from its page** (#15215). Move an incident to its next step, close it with a summary, add notes and create a report. Its timeline, actions and evidence have tabs of their own. API: `POST /incidents/:id/status` and `POST /incidents/:id/notes`.
- **Log time for an earlier day** (#15127). Log time for a day up to one year back, from a ticket or from the timesheet. Approvers can select a whole day or week.
- **Limits for time entries** (#15200). A time entry is up to 24 hours long and cannot start in the future or before the year 2000. A running timer can always be stopped. The phone app lists entries that the server refused under "Not saved" with the reason. API: refusals are a 400 with a code such as `TIME_ENTRY_TOO_LONG`.
- **Ticket queue** (#15141, #15127). It has pages, so every ticket can be reached, and it uses the filter bar of the Devices list. The filters, the search and the queue tab stay in the link. Closing several tickets warns about open checklist steps.
- **On a ticket** (#15147, #15239, #14606). Attach a file from an AI run by searching for the ticket's number or subject. Tickets can be assigned only to people who can sign in. The status list offers only the changes a ticket allows.

### Billing, catalog and agreements

- **Invoice, quote and contract lists** (#15015). Search and sorting cover every record, and the totals above the lists come from all records, separately for each currency. The dates above Invoices filter by issue date. A new quote can start from any quote of the organization. API: `search`, `sort`, `dir`, `includeTotal` on the lists; `GET /invoices/totals`, `/quotes/totals` and `/contracts/totals`.
- **Contracts, invoices and agreements ask first** (#15123, #15147, #15204). They name their customer with a link. Breeze asks before it generates or issues an invoice, archives or publishes an agreement template, deletes a draft or reminds a recipient. Draft contracts can be deleted. Agreement templates can be renamed, archived ones restored, and older versions opened.
- **Catalog** (#15031, #15135). Search, filter, sorting and pages cover the whole catalog, and items can be marked as taxable or not. Imports from TD SYNNEX and Pax8 follow your default markup and tax setting. The Pax8 page lists every subscription. API: `GET /catalog` accepts `page`, `sort` and `dir`; `GET /pax8/subscriptions` accepts `search` and `page`.
- **Issue and send** (#15012). An invoice is sent also when the box for billed devices was changed.
- **Amounts, dates and tax rates** (#15239, #15266, #15031). Invoices, contracts and the catalog show the right currency, dates and tax rate. A price with too many decimals or a minus sign on a quote is refused with a reason.

### Network and discovery

- **Discovery profiles** (#15036). Editing a profile changes only what you edited. A profile started by hand stays manual, and stored SNMP communities and passphrases are kept until you replace or remove them. A new subnet or site asks for the SNMP secrets again. API: `PATCH /discovery/profiles/:id` takes an optional `updatedAt` and answers 409 when the profile was changed since.
- **Discovery changes and assets** (#15036, #15204, #15239). All network changes can be reached, page by page. A subnet chip shows the assets whose address is in that subnet. Network assets have a row menu with **Open Web UI**, also in the printer list. The network map spreads out devices that nobody has placed yet.
- **Printers** (#15036). The list says when supply estimates are missing and why, instead of showing 0.
- **Monitoring and SNMP templates** (#15036). A tab that could not be read says so. A template that is in use cannot be deleted. **Import from file**, which did nothing, is gone. API: `DELETE /snmp/templates/:id` answers 409 `TEMPLATE_IN_USE`.

### Integrations

- **Pause a PSA connection** (#15031). Pausing stops new alert tickets until you choose **Resume**. Tickets that exist are still updated and closed. After Resume, alerts from the pause that are still open and recent get their tickets.
- **Connection states** (#15031, #14601). Google Workspace shows **Needs attention** with the reason when its regular check failed. A retest of Microsoft 365 reports its result. Each backup provider shows its own customers or its own error. If UniFi rejects an API key, the page names the key.
- **Stored secrets** (#15014). A new tenant or client ID for Microsoft 365, or a new domain, admin email or key client for Google, needs the secret or key entered again.
- **Deletes and rotations name what they remove** (#15014). Disconnecting an integration, resetting an email template, archiving a billing profile and disabling or revoking a service principal ask first.

### Settings, users and sign-in

- **Confirm a device move at your identity provider** (#14206). Partner technicians can confirm a device's move to another organization with a fresh MFA sign-in at their OIDC provider. It is off by default. Turn on **Allow identity-provider MFA for device moves** in the partner's security settings.
- **Settings are saved field by field** (#15014, #15017, #15034, #15247). A page that could not read its values shows an error with Retry and no form. A save sends only what was changed. Leaving with unsaved changes asks. A name that is already taken says so. API: `PATCH /orgs/organizations/:id/settings/:section`.
- **Rules of custom fields** (#15017). Minimum and maximum length, the pattern and "Required" are checked each time a value is written: on the device page, by an import, a script, the API and the assistant. A stored value stays until it is changed. API: new reasons `too_short`, `pattern_mismatch` and `required`; `POST /custom-fields` accepts `ownerScope`.
- **Roles, profile and API keys** (#15026). A copied role keeps its parent when that is allowed, and the page says which permissions the copy lacks. **Use organization default** clears the chosen remote tool. The search for API keys covers every key and names the organization. API: `POST /roles/:id/clone` takes `parentRoleId`; `GET /api-keys` takes `search`.
- **Enrollment keys** (#15014). **Delete expired** names the number of keys and the organizations. A key that has expired and is rotated gets a new end date. API: `POST /enrollment-keys/purge-expired` takes `orgId` and `expiredBefore`.
- **Tenant variables** (#15031). The question before you delete a variable lists the scripts that use it. API: `GET /tenant-variables/{id}/usage`.
- **Access reviews and SLA times** (#15031, #15014). A review has one reviewer, and the form says whose access it covers. SLA targets take hours and minutes, for example `1h 30m`.
- **Administration** (#15034). Lists that could not be read show an error with Retry. The list of account deletion requests shows its total, and **Suspend** on a sending domain asks first.
- **Invitations and setup** (#14847, #15034). An invitation for somebody who is already a member leaves that person unchanged and says so. The first setup saves only after your organizations and sites were read, and a second Save changes the same record.

### AI assistant and Wisp

- **Remove software with the assistant** (#14779, #14789, #14803, #14820, #14955, #14844). Ask the assistant to remove an application from up to 500 devices in one organization, to keep removing it, or to stop. One person asks and another approves, and the approval names the devices. It needs MFA.
- **Approvals** (#14850, #15247, #15019). A card says why it asks, for example that a request reaches several devices. The approvals page shows the parameters of a request, and a link to a waiting approval opens it. A paused chat stays paused after a reload and offers **Resume**.
- **AI pages show what was read** (#15019, #15025). AI risk, AI usage, approvals, runs, Fleet and AI for Office name the organization they show, say when a list was cut and show an error with Retry instead of zeros. The agent editor asks before it discards changes.
- **Wisp** (#14832, #14837, #14863). Where Wisp is on, replies are shorter, and names of devices, tickets and customers are links. Reads that only look, such as a list of services, need no card.
- **AI connections and files** (#14462, #14853, #14497). Tool calls work with reasoning models that need the effort set to `none`, and the model details show why a verification failed. Renaming a file from the chat works, and the approval shows both names.

### Console

- **Unsaved changes** (#15274). Leaving a page with unsaved changes asks once, also with the browser's Back and Forward and from the command palette. **Stay** keeps your edits and your place.
- **Pages say when something could not be read** (#15223, #15224, #15225, #15230, #14953, #15266). A failed read shows an error with Retry instead of zeros or an empty list. A page you may not open says that access is missing. Actions you have no permission for are not shown.
- **Easier to read** (#15266, #15274, #14605). Badges and fields are readable in the dark theme. Wide tables no longer make the whole page scroll sideways. Failed bulk actions say why in your language. Windows that ask for a password or code accept Enter.
- **Links to a tab** (#15239, #14465). A link to a tab of the page you are on opens that tab. Live updates reconnect after a long outage.

### API and self-hosting

- **Partner API: flows** (#14944). `GET /api/v1/partner-api/flows` returns each flow's draft and live publication, read only. It needs `configuration:read`. The webhook secret is never included.
- **Clean-up of a large backlog of expired backups** (#14960). A separate pass can remove files that the normal clean-up has not reached. By default it only counts and writes the numbers to the log. To delete, set `BACKUP_GC_DRAIN_RETIRED=on` and leave `BACKUP_GC_MAX_DELETES_PER_RUN` blank or `0`.
- **Queued actions check the person who asked** (#14873, #14967, #14974). When a device picks up an action that a person queued, Breeze checks that this person has the permission it needs. If not, the action is canceled and the command history gives the reason. Somebody with the permission can queue it again.
- **Data kept in Redis** (#14366, #14364). Connections of MCP clients, portal state and live event tickets survive a restart of the API. While Redis is down, MCP sign-in answers 503. Several API containers can start at the same time.
- **Less database work** (#14869, #14940). Checks of alerts, monitors and scans ask the database less often.
- **Changes to one device arrive in order** (#15112, #15016, #15080, #14828). If two restart schedules, log levels, update settings or policy changes for one device are on their way, the newer one waits until the older one is answered, or up to 45 seconds plus one heartbeat. A command whose delivery is uncertain is not sent again at once.
- **Images and libraries** (#14474, #15134). The container images have a security update of busybox. The viewer and Breeze Assist use a newer window library.

### Agent 0.134.0 (needs the new version)

- **Commands and results** (#14834, #14959, #15120, #15128). The agent keeps a command result until the server confirms it, for up to 7 days and 64 MiB. The same command delivered twice normally runs once. A script canceled before it starts does not start. A command that arrives while the agent stops no longer crashes it.
- **Scripts as the logged-in user** (#14456, #14457, #14746, #13691, #14878). On Linux and macOS such a script goes to the person at the screen, and it does not run at the login window. On Linux the Breeze user helper sets itself up, scripts start in a private folder of the user, and `sudo` works within the user's own rights.
- **Remote desktop on Windows** (#15193, #15219, #15090, #15117, #15272). Clicks land on the exact pixel, on the selected display and on an elevation prompt right away. The picture follows the selected display. Remote input works while local input is blocked.
- **Remote desktop on all systems** (#15152, #15155, #15157, #15163, #15088). A viewer that asks for a new picture gets one even when nothing moves on the screen. Pasted text keeps its spaces. Keys and mouse buttons are released when the connection is lost or the session ends, and the agent connects again quickly while a session is live. A helper that stops unexpectedly starts again without a wait of 10 minutes.
- **Remote desktop on Linux** (#13692, #15066). Only the selected screen is captured, and the wheel scrolls the right way.
- **Antivirus** (#14409, #14501). Bitdefender is recognized on macOS and Linux. On Windows, a failed query no longer reports Microsoft Defender as off.
- **Pending restarts on Windows** (#15226). File renames that wait in the second registry value (`PendingFileRenameOperations2`) are found, and one that a restart cannot carry out no longer counts after that restart. A program that adds the same failing rename again after every start keeps the device at "Reboot pending".
- **Log of the Windows user helper** (#15284). The line "OpenH264 library not available, remote desktop will use placeholder encoder" no longer appears at every start. It was wrong: remote desktop used the right encoder.
- **macOS permissions** (#15197). The Mac asks for Accessibility again while it is missing, and Breeze's message names every missing permission and the programs that need it. The permission notice closes by itself soon after the last one is granted. If Screen Recording or Accessibility is allowed late and Full Disk Access is still off, the console can go on showing it as missing until a remote session starts.
- **macOS major upgrades** (#13509). A major macOS upgrade is a feature update, so an update ring that approves only other updates does not approve it.
- **Networks a device is attached to** (#12480). The agent reports, for each network with a default route, the IP address and the hardware address of the gateway. The server stores it for a later feature, and no page shows it yet. `LEARNED_NETWORKS_INGEST_ENABLED=false` stops the recording.
- **Network and certificates** (#15140, #14598). Linux devices show the DNS servers that an interface really uses. After a client certificate is renewed, all connections of the agent use the new one at once.
- **SQL Server backup chains** (#15199). The agent reports the log positions, so a full backup made by another tool is noticed, and renaming a computer no longer marks a good chain as broken. Server and agents can be updated in any order.
- **Screenshots and actions of the assistant** (#14402, #14730, #15107, #15119). Screenshots of an idle Windows desktop work and have the right colors. Clicks land on the right display, also on displays wider than 1920 pixels.
- **DNS checks on Windows** (#15298). A DNS monitor could call a healthy server offline when Windows did not know its hardware address yet. The check now asks one question at a time and repeats one that gets no answer.
- **Restores with links** (#15075, #15304). Restoring files and recovering a machine now keep the content behind links and junctions. A file restore no longer reports a failed item for such a link, and a link that a restore leaves out is named in a warning.

### Viewer 0.134.0 (needs the new version)

- **Session window and displays** (#15162, #14477, #15092, #15212). Connecting again to a device that is open brings its window back when it was minimized. **Fit to window** also enlarges a remote screen that is smaller than the window. After a short network cut the current picture and the right displays appear again.
- **The viewer says when something did not arrive** (#15125). It tells you when input, a paste or a key combination did not reach the device.
- **Keyboard and clipboard** (#15077, #15228, #15231). Copying an image and **Copy screenshot** work. Shift is released, the keyboard works again after a click on the toolbar, and accents typed with Option on a Mac arrive. On Windows, full screen with Ctrl+Alt+Shift+F no longer leaves Ctrl and Alt held on your own computer. Coming back to a full screen session with the Windows key and a number no longer leaves that key held on your own computer.
- **Changing to VNC and back** (#15079). The old session stays until the new one is ready, and **Retry** is offered only while the session exists.
- **Viewer on Linux** (#15172, #15175). Breeze links open the viewer after its first start, also in GNOME and Firefox. Full screen no longer closes the viewer, and "f" and Esc reach the remote device.

### Breeze Assist and phone app (needs the new version)

- **Breeze Assist** (#15160, #14424, #14455, #14458). On Windows a minimized window comes back when you click the tray icon, choose **Open Breeze Assist** or start Assist again. The welcome screen uses your display name and tells Windows users where the icon is. An entry in the tray menu opens its page directly.
- **Phone app** (#14844). The approval of a software removal names the devices. This needs a new version of the app.

## Migrations

28 files. "Adds a column" means a change to the table definition only: a short lock, no rewrite, no change to existing rows.

- `2027-02-20-090000-sso-device-move-step-up-acr.sql` (#14206): adds a column to `sso_providers` for the confirmation of device moves.
- `2027-02-21-100300-automation-runs-trigger-key.sql` (#14451): adds two columns to `automation_runs` that name the trigger of a run. Older runs stay empty.
- `2027-02-21-110000-partner-holding-area-technician-access.sql` (#14051): adds a switch to `partners`, off for everybody. No table rewrite.
- `2027-02-21-110100-queue-nvd-reimport-unbounded-cpe-matches.sql` (#14484): adds a column and a small index to the table of CVEs, and **writes to existing rows**: it marks CVEs to be fetched again and logs their number. It deletes nothing.
- `2027-02-22-100300-patch-install-outcomes.sql` (#14563): creates two empty tables for install results, adds a trigger on `devices`, and builds one index on `alert_rules` again, which blocks writes to that table for a moment.
- `2027-02-23-100300-patch-version-holds.sql` (#14602): creates the table for held versions and adds two switches to `patch_policies`.
- `2027-02-23-110000-device-reattachments-park-provenance.sql` (#14584): adds two columns and a check to `device_reattachments`. Older rows stay empty.
- `2027-02-24-100300-patch-advisories.sql` (#14630): creates an empty table, replaces the function that reads held versions, and adds an index on one of the new tables.
- `2027-02-25-100300-signed-feed-cursors.sql` (#14632): creates a small empty table.
- `2027-02-25-100400-software-compliance-uninstall-attempts.sql` (#14700): adds a counter to `software_compliance_status`. It starts at 0.
- `2027-02-25-120000-software-deployments-request-id.sql` (#14712): adds a column and a partial index to `software_deployments`. Writes to that table wait while the index is built.
- `2027-02-25-140000-software-approvals-permitted.sql` (#14722): **writes to existing rows**: it marks plain rules in each "Default Allowlist" as permitted, not required. It locks only the policies it changes. Going back to an older version does not undo it.
- `2027-02-25-150000-software-removal-runs.sql` (#14703): creates two tables for removals and their devices.
- `2027-02-26-100000-device-commands-redelivered-at.sql` (#14836): adds a column to `device_commands`.
- `2027-02-27-110000-ai-sessions-paused-at.sql` (#14850): adds a column to `ai_sessions` that stores a pause. Existing chats are not paused.
- `2027-02-27-120000-ai-action-reviews.sql` (#14854): creates an empty table.
- `2027-02-28-120000-portal-users-drop-entra-columns.sql` (#12382): **permanently drops** `entra_oid` and `entra_tenant_id` from `portal_users`, with their index and trigger. It locks the table fully for a moment and waits at most 5 seconds for that lock.
- `2027-02-28-150000-device-commands-authorization-subject.sql` (#14873): adds a column to `device_commands` and a function. Commands queued earlier stay as they are.
- `2027-02-28-155000-unifi-integrations-copy-legacy-only-keys.sql` (#14871): **writes to existing rows**: it copies UniFi keys that exist only in the old column into the key table, then clears old copies that hold the same value. The column stays until a later release.
- `2027-02-28-170000-device-commands-latest-wins-idx.sql` (#14973): builds an index on `device_commands` without blocking writes. It waits for open transactions, and the API starts after it has finished.
- `2027-02-28-180000-partner-export-flows.sql` (#14944): prepares the export of flows. It adds triggers and **writes one new row for each organization**. It briefly blocks writes to `flows`, `flow_versions` and `organizations`, and waits at most 5 seconds for each lock.
- `2027-02-28-190000-backup-parts-lookup-indexes.sql` (#15067): builds two small indexes on `backup_snapshots` and `backup_jobs` without blocking writes.
- `2027-02-28-200000-broken-install-display-name.sql` (#14875): adds a column to one of the new tables.
- `2027-02-28-200000-ticket-mailbox-imap-foundation.sql` (#15087): prepares ticket mailboxes on an IMAP server.
- `2027-02-28-210000-config-policy-automation-existing-quiet-period.sql` (#15209): **writes to existing rows**: it sets the quiet period of existing automations with at most one trigger from 60 to 0. Partners that use the incremental export read their configuration policies once more.
- `2027-02-28-210000-patch-version-holds-org-reach.sql` (#15220): adds a column, an index and a check to `patch_version_holds`, and replaces one policy and one function.
- `2027-02-28-220000-alerts-open-critical-device-idx.sql` (#15233): builds an index on `alerts` without blocking writes. It reads the whole table and waits for open transactions, and the API starts after it has finished. An interrupted build repairs itself at the next start.
- `2027-02-28-230000-devices-last-patch-scan-at.sql` (#15253): adds an empty column to `devices` and waits at most 5 seconds for that table.
