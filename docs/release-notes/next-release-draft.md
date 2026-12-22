# Next release — draft notes

Running scratch list for the next tag. **`/release` Step 1 reads this file** and
folds each entry into the GitHub Release body (mostly Self-Hosting / Upgrade
Notes), then clears it in the same PR that publishes the release.

Add an entry the moment you introduce something an operator or self-hoster would
notice — a new env var, a new log line, a new metric, a changed default, a
behaviour change. A commit subject weeks later will not carry it.

Last release: **v0.133.0** (tagged on `76f3485846`). Next: the release after v0.133.0; the range is `v0.133.0..main`.

Entries that shipped in v0.133.0 were removed on 2026-12-17: every entry that was in this file at `76f3485846`, the commit v0.133.0 is tagged on. They are in that release's body and in this file's git history. No entry had been added after that commit. "Release to-do" was left as it is.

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
- [ ] **Check the phone build before store upload** (#13963). Verify that `REQUESTER_REPLY_PUSH_MIN_APP_VERSION` in `packages/shared/src/utils/mobilePushReasons.ts` matches the store version in `apps/mobile/app.json` (both currently `1.0.8`). Run the checklist in PR #13994 on a device.
- [x] **Record the Breeze Assist and agent lab results** (#13963, W09). Include Windows 11, macOS, Linux desktop and the upgrade-in-place checks in the release sweep document. The lab server for these checks must be reachable over HTTPS with a certificate the test machine trusts: Breeze Assist gets its per-person sign-in only over HTTPS, so a plain-HTTP worktree stack cannot run them (the 2026-12-14 macOS attempt stopped there). The test machine's console must be unlocked, and someone must be able to click the notification.
  Done: recorded in `docs/testing/release-sweeps/` in PR #14319, run on `v0.133.0-rc.2`.
- [ ] **Ship all three chat changes together** (#13963). Any release that includes the server refusal of new ticket-less chats (#13995), the console's **Start chat** action (#14000) or the Breeze Assist and agent changes (#13990) must include all three.
- [ ] **Later releases only** (#13963). One release after this one, remove the presence path for tabs left open across the deploy (requests without `client` or a claim). Once the 13-month record retention period has emptied the chat tables, delete the chat routes, tables, validators and the API's chat command lists.

## Self-Hosting / Upgrade Notes (fold into the release body)

- **Instance patch advisories run in shadow** (#14135, part of #14129). A new job, `patch-advisory-aggregator`, runs every 15 minutes and looks at the results of third-party (winget) updates across partners. When one version removed the app, or failed to install, on devices of several established partners, it records a **candidate** advisory. Candidates are visible only to platform administrators and are enforced nowhere. Nothing reaches the job until agents report update outcomes, which `PATCH_OUTCOME_MIN_AGENT_VERSION` still holds back. New settings: `PATCH_ADVISORY_AGGREGATION_ENABLED` (on by default; any value other than `true`, `1`, `yes` or `on` turns the job off and removes its schedule), `PATCH_ADVISORY_AUTO_ACTIVATE` (off by default; leave it off until the thresholds have been checked against real candidates) and `PATCH_ADVISORY_THRESHOLDS` (an optional JSON object that overrides the starting thresholds; an invalid value falls back to the defaults, logs one warning, and turns automatic activation off). See the environment reference.
- **Optional hourly fetch of a signed patch advisory feed** (#14137, part of #14129). New outbound traffic, off by default: with no `PATCH_ADVISORY_FEED_URL` and no `PATCH_ADVISORY_FEED_PUBLIC_KEYS` (there is no default for either) the API schedules nothing and makes no request. When both are set, once an hour it makes plain HTTPS GET requests for `manifest.json`, `manifest.json.ed25519` and only the entry pages it has not applied. The requests carry no query string and nothing that identifies the instance (the only headers are `Host` and the fixed `User-Agent: Breeze-RMM`); nothing is sent. The signature is checked before anything is parsed, and a failure applies nothing and is shown to platform admins at `GET /api/v1/admin/patch-advisories/feed-status`. To switch it off, set `PATCH_ADVISORY_FEED_ENABLED=false` (or leave the URL or keys unset) and restart the API. New settings: `PATCH_ADVISORY_FEED_ENABLED` (on by default, inert until configured), `PATCH_ADVISORY_FEED_URL` and `PATCH_ADVISORY_FEED_PUBLIC_KEYS` (the feed's own keys; release-signing keys are never accepted). See the environment reference.
- **Publishing approved patch advisories as a signed feed (manual)** (#14138, part of #14129). A platform admin can approve an active advisory that the instance computed (`POST /api/v1/admin/patch-advisories/:id/publish-approval`, MFA, audited; revoke with `{ "approved": false }`), and `GET /api/v1/admin/patch-advisories/export` shows exactly what would be published. A new manual `Patch Advisory Feed` workflow, run from a release tag in the `signing-production` environment, signs the approved advisories with the feed's own key and uploads them as assets of a prerelease. New variable `PATCH_ADVISORY_EXPORT_TOKEN`, unset by default: unset, the internal export route answers 404, and it needs at least 32 characters to turn on. Two separate human steps stand between an advisory and the feed: the admin approval and the dispatch of the workflow, which nothing schedules or starts automatically. An exported entry holds only the package, version, severity, failure class, replaced versions, state and times. Nothing tenant-facing changes, and an instance that pulls the feed sends nothing. See the environment reference.
- **File backups skip application caches by default** (#14580). After the upgrade, every configuration policy's file backup also excludes a built-in list of folders that applications rebuild by themselves: browser caches (Chrome, Edge, Firefox), Windows temporary files and web cache, the new Outlook local store (`AppData/Local/Microsoft/Olk`), the Teams and Spotify caches, `Cache`, `Code Cache` and `GPUCache` folders directly under an app folder in `AppData`, VS Code extensions (`.vscode/extensions`), macOS `Library/Caches` and Linux `.cache`. This applies to existing policies too: a policy saved before the upgrade has the setting on. No agent update is needed, because the server adds the patterns to the exclusions it already sends. The policy's own exclusion patterns are unchanged. To back these folders up again, open the policy's **Backup** tab and turn off **Skip application caches** (API: `skipAppCaches: false` in the backup link's `inlineSettings`). The tab's **What is skipped** list shows every pattern. Snapshots already taken are not changed; cache files in them stay until retention removes them. The first backup of each device after the upgrade sees these folders as removed.
- **The old single UniFi key column is no longer used** (#12279, part of #11808). UniFi Site Manager keys have been stored in their own table since v0.131.0. This release stops writing the old copy, `unifi_integrations.api_key_encrypted`; a later release drops it. If a cloud connection has its key only in the old column (made on a pre-v0.131.0 instance during a rolling upgrade or a rollback), the upgrade copies the key into the key table and logs `copied N key(s) that existed only in the legacy column`. Nothing to do on upgrade, and nothing to do to go back to v0.133.0. The old column keeps whatever key it held, also after that key is replaced or deleted, so going back further needs one step, as the database owner:
  - **To v0.131.x or v0.132.x**: those versions overwrite a connection's only key with whatever the old column holds, so empty it first. They sync from the key table, so no key is lost; a key that exists only in the old column is left alone.
    ```sql
    BEGIN;
    SELECT set_config('breeze.scope', 'system', true);
    UPDATE unifi_integrations i SET api_key_encrypted = NULL
     WHERE EXISTS (SELECT 1 FROM unifi_integration_keys k WHERE k.integration_id = i.id);
    COMMIT;
    ```
  - **To v0.130.x or older**: that code reads only the old column and can use one key per connection, so put the first enabled key there.
    ```sql
    BEGIN;
    SELECT set_config('breeze.scope', 'system', true);
    UPDATE unifi_integrations i
       SET api_key_encrypted = (SELECT k.api_key_encrypted FROM unifi_integration_keys k
                                 WHERE k.integration_id = i.id
                                 ORDER BY k.is_enabled DESC, k.created_at, k.id LIMIT 1)
     WHERE i.connection_type = 'cloud'
       AND EXISTS (SELECT 1 FROM unifi_integration_keys k WHERE k.integration_id = i.id);
    COMMIT;
    ```
    After upgrading again, enter the key again for each connection made or reconnected on v0.130.x or older, even if it still syncs.
<!-- For the release that ships the drop, not the one that carries #14871. -->
- **The old single UniFi key column is removed** (#12279, part of #11808). UniFi Site Manager keys have been stored in their own table since v0.131.0; this release drops the unused copy, `unifi_integrations.api_key_encrypted`. If a cloud connection has its key only in the old column (made on a pre-v0.131.0 instance during a rolling upgrade or a rollback), the upgrade copies the key first and logs `copied N key(s) that existed only in the legacy column`. If a connection's old value differs from its stored key, the upgrade keeps the stored key and logs the connection id. That is normal after a key change or a secret rotation; enter the key again only if that connection reports a rejected key. Nothing to do on upgrade from the release before, and nothing to do to go back to it. **Going back to v0.131.x, v0.132.x or v0.133.0** after this upgrade: the older version starts, but its UniFi pages, connecting and key changes (and, on v0.131.x and v0.132.x, syncs) fail until the column exists again. Before starting the older version, run this as the database owner. It leaves the column empty on purpose: v0.131.x and v0.132.x overwrite a connection's only key with whatever the column holds. No key is lost, because those versions sync from the key table.
  ```sql
  BEGIN;
  SELECT set_config('breeze.scope', 'system', true);
  ALTER TABLE unifi_integrations ADD COLUMN IF NOT EXISTS api_key_encrypted text;
  UPDATE unifi_integrations SET api_key_encrypted = NULL WHERE api_key_encrypted IS NOT NULL;
  COMMIT;
  ```
  **Going back to v0.130.x or older**: that code reads only the old column and can use one key per connection, so put the first enabled key back:
  ```sql
  BEGIN;
  SELECT set_config('breeze.scope', 'system', true);
  ALTER TABLE unifi_integrations ADD COLUMN IF NOT EXISTS api_key_encrypted text;
  UPDATE unifi_integrations i
     SET api_key_encrypted = (SELECT k.api_key_encrypted FROM unifi_integration_keys k
                               WHERE k.integration_id = i.id
                               ORDER BY k.is_enabled DESC, k.created_at, k.id LIMIT 1)
   WHERE i.connection_type = 'cloud';
  COMMIT;
  ```
  When you upgrade again, the migration does not run a second time, so the column stays, with any key in it. If you had gone back to v0.130.x or older, a connection made or reconnected there has its current key only in that column: enter the key again for each such connection, even if it still syncs. Then, before changing any other UniFi key, run `ALTER TABLE unifi_integrations DROP COLUMN IF EXISTS api_key_encrypted;`.

## Known issues (fold into the release body)

## Features / API

- **Vendor updates: Dell runs need a restart Breeze controls** (#14673, part of #11065). The Dell tool restarts a device by itself after an install when nobody is signed in, so a policy with "Never restart" sends no Dell run and Run now on a Dell has no "Leave reboot to me". HP and Surface are unchanged. Dell gates stay closed.
- **Vendor updates: scheduled Dell runs start at least 2 hours before the window closes** (#14713, part of #11065). A policy window under 3 hours sends no Dell run, and the policy editor and the device page say so; a Dell that already restarted by itself is not restarted a second time. Other makers are unchanged. All Dell gates are closed, so nothing changes on a real device yet.
- **Platform review of patch advisories** (#14135). `GET /api/v1/admin/patch-advisories` lists every advisory with counts computed on demand; `POST /api/v1/admin/patch-advisories/:id/activate` and `/:id/withdraw` (a reason is required) need a platform administrator with MFA and write the audit entries `patch.advisory.activate` and `patch.advisory.withdraw`. An active advisory holds that version on every install path, the same way an automatic hold does, unless the partner releases it or a ring has "hold versions that are failing" switched off. `GET /api/v1/patches/held-versions` also lists active advisories, only for packages the caller's own devices have, with no counts and nothing about other partners.
- **Technicians can triage the holding area** (#8318 wave H). A partner can let technicians limited to selected organizations assign parked devices and reattach them, with the new partner switch `holding_area_technician_access` (off by default). `POST /api/v1/pre-assignment/technician-access` turns it on or off: full partner administrators only, MFA, and a fresh step-up (`holding_area_technician_access_enable`) to turn it on; each change writes the audit entry `partner.holding_area_technician_access.update`. `GET /api/v1/pre-assignment/access` tells the caller whether they can triage. While the switch is on, a technician sees the holding-area list and can assign parked devices (one or in bulk) into organizations they can reach; another organization answers 403 `TARGET_ORG_ACCESS_DENIED`, per item in a bulk request. Each assignment's `device.parked.assigned` audit entry now carries `actorRole` (`full_admin` or `technician`). A technician can also reattach a parked device onto an earlier record in one of their organizations, except a reattach backed only by hardware hints of a device a deploy key parked, which stays with full partner administrators (403 `full_admin_required`) wherever the device is now, also after it was assigned out of the holding area; a device with holding-area history but no enrollment record counts as deploy-key parked. This also applies to a technician's hint-only reattach of such a device that an administrator assigned. Turning the switch off stops a technician's bulk assignment at its next item and cancels their open reattach requests at the next step (`requester_revoked`). Reviewing a TPM key change on a parked device stays with full partner administrators. In the console, a full partner administrator turns it on from **Technician triage** on the Deploy keys tab of Unassigned devices (a second factor to turn it on, none to turn it off); a technician then gets the Unassigned devices entry and the list of waiting devices, without the Deploy keys tab. Technicians need a role with `devices:write` to list and assign, and `devices:delete` as well to reattach; the built-in Partner Technician role has neither, so give them a custom role.

## Migrations

- `2027-02-21-110000-partner-holding-area-technician-access.sql` (#8318 wave H): adds `partners.holding_area_technician_access boolean NOT NULL DEFAULT false`. The constant default means no table rewrite; existing partners start with the switch off.
- `2027-02-23-110000-device-reattachments-park-provenance.sql` (#8318 wave H follow-up): adds `device_reattachments.source_key_parked boolean` and `source_deploy_key_id uuid` (no FK), both nullable, with a CHECK that a named key goes only with `source_key_parked`. Each confirmed reattach now records whether its source counted as deploy-key parked (the rule that keeps a hint-only reattach of such a device with full partner administrators) and the deploy key that parked it, so adopting a key-parked device can be audited from the reattach row. Rows confirmed earlier keep both NULL; nothing is backfilled.
- `2027-02-24-100300-patch-advisories.sql` (#14135): creates `patch_advisories` (instance-level, forced row-level security, written only by the system), replaces the `breeze_patch_held_versions` function to also return active advisories, and adds a partial index on `patch_install_outcomes (created_at)` for bound install rows. The outcome table is new and empty until agents report outcomes, so the index builds at once.
- `2027-02-28-140000-unifi-integrations-copy-legacy-only-keys.sql` (#12279): copies a cloud connection's key into `unifi_integration_keys` if it exists only in `unifi_integrations.api_key_encrypted`. Data only; the old column stays until a later release.
- `2027-02-28-150000-unifi-integrations-drop-legacy-key.sql` (#12279; placeholder slot, ships in the release after #14871): repeats the copy of keys that exist only in `unifi_integrations.api_key_encrypted`, then drops that column. The table is locked while it runs; it holds at most a few rows per partner.
