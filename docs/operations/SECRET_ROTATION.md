# Breeze RMM - Secret Rotation Guide

This guide covers the procedures for rotating every secret and credential used by the Breeze RMM platform. Rotating secrets regularly is a fundamental security practice -- follow these procedures to avoid downtime and data loss.

---

## Table of Contents

1. [General Principles](#1-general-principles)
2. [JWT_SECRET](#2-jwt_secret)
3. [APP_ENCRYPTION_KEY](#3-app_encryption_key)
4. [MFA_ENCRYPTION_KEY](#4-mfa_encryption_key)
5. [ENROLLMENT_KEY_PEPPER / MFA_RECOVERY_CODE_PEPPER](#5-enrollment_key_pepper--mfa_recovery_code_pepper)
6. [AGENT_ENROLLMENT_SECRET](#6-agent_enrollment_secret)
7. [SESSION_SECRET](#7-session_secret)
8. [API Keys (User-Facing)](#8-api-keys-user-facing)
9. [Cloudflare API Token](#9-cloudflare-api-token)
10. [Database Credentials](#10-database-credentials)
11. [Redis Credentials](#11-redis-credentials)
12. [S3 / Object Storage Credentials](#12-s3--object-storage-credentials)
13. [TURN_SECRET (WebRTC)](#13-turn_secret-webrtc)
14. [METRICS_SCRAPE_TOKEN](#14-metrics_scrape_token)
15. [Email & SMS Provider Credentials](#15-email--sms-provider-credentials)
16. [ANTHROPIC_API_KEY](#16-anthropic_api_key)
17. [Rotation Schedule](#17-rotation-schedule)

---

## 1. General Principles

Before rotating any secret, review these rules:

- **Never rotate all secrets simultaneously.** Rotate one secret at a time and verify the system is healthy before moving on.
- **Always test in staging first.** Run the exact rotation procedure against a staging environment before touching production.
- **Keep a rollback plan.** Before changing any secret, record the current value in a secure vault (not in plaintext files or chat logs). You need it if the rotation fails.
- **Log all rotations.** Record who rotated what, when, and why in your audit trail. Breeze logs admin actions to the `audit_logs` table -- supplement this with manual entries for infrastructure-level changes.
- **Use a secrets manager.** Store all production secrets in a vault (HashiCorp Vault, AWS Secrets Manager, 1Password, etc.), not in `.env` files on disk.
- **Coordinate with your team.** Announce rotations ahead of time. Some rotations (encryption keys, database credentials) can cause brief service interruptions.

---

## 2. JWT_SECRET

**What it protects:** Signs and verifies all JWT access tokens and refresh tokens. Compromise of this secret allows forging admin tokens.

**Current implementation:** `apps/api/src/services/jwt.ts` uses `HS256` with `jose`. Access tokens expire in 15 minutes; refresh tokens in 7 days.

> **Before changing this value:** some `enc:v1:` database values written by older
> builds can only be decrypted with it (see section 3). Do not change it until
> the checks in section 3 show that nothing still depends on it.

### Rotation Procedure (Zero-Downtime with a Signing Keyring)

`JWT_SIGNING_KEYRING` is a JSON object of `kid` to secret (each at least 32
characters). `JWT_ACTIVE_KID` selects the entry that signs new tokens; the other
entries only verify. The shipped Compose files pass both variables. This
procedure leaves the `JWT_SECRET` value unchanged.

1. **Generate a new secret:** `openssl rand -base64 64 | tr -d '\n'`.
2. **Add it to the keyring without making it active.** If you have no keyring
   yet, create one and make a first entry active. Tokens issued before that
   carry no `kid` and keep verifying against `JWT_SECRET`.

   ```bash
   JWT_SIGNING_KEYRING='{"<current-kid>":"<current-secret>","<new-kid>":"<new-secret>"}'
   JWT_ACTIVE_KID=<current-kid>
   ```

3. **Recreate every API and worker process** so they all verify both entries.
4. **Switch** `JWT_ACTIVE_KID=<new-kid>` and recreate them again.
5. **Remove the old entry** only after everything it signed has expired. Refresh
   tokens last 7 days, but emailed quote and agreement acceptance links last 30
   days, or until the quote's expiry date if that is later. If the old entry was
   exposed, remove it at once and re-send those links.

`JWT_SECRET` stays configured and still verifies tokens that carry no `kid`. A
keyring rotation therefore does **not** retire an exposed `JWT_SECRET`; change
its value with the hard rotation below.

### Hard Rotation (changes `JWT_SECRET`)

Use this if you run without a keyring, or if `JWT_SECRET` itself was exposed.
Read the warning above first, and record the old value securely.

1. Generate a new secret: `openssl rand -base64 64 | tr -d '\n'`
2. Update `JWT_SECRET` in your environment.
3. Deploy the API.
4. Tokens signed with the old value stop verifying. Without a keyring, that
   means every user must log in again.

Schedule hard rotations during a maintenance window and notify users in advance.

---

## 3. APP_ENCRYPTION_KEY

**What it protects:** Encrypts sensitive data at rest in the database (SSO client secrets, integration tokens, etc.). Uses AES-256-GCM with versioned prefixes (`enc:v1:` legacy ciphertexts and `enc:v2:<keyId>:` key-id ciphertexts).

**Current implementation:** `apps/api/src/services/secretCrypto.ts` derives 256-bit AES keys via SHA-256 from configured secret strings. There are three ciphertext formats:

| Format | Written when | Key used to decrypt |
|---|---|---|
| `enc:v1:` | No `APP_ENCRYPTION_KEY_ID` is set | `APP_ENCRYPTION_KEY`, then `JWT_SECRET`, then `SESSION_SECRET` |
| `enc:v2:<keyId>:` | A key ID is set, value not bound to a location | The `<keyId>` entry in `APP_ENCRYPTION_KEYRING` |
| `enc:v3:<keyId>:` | A key ID is set, value bound to a column or row | The same, plus the matching binding |

For the key ID that is currently active, `APP_ENCRYPTION_KEY` is used when the
keyring has no entry for it. Any other unknown key ID fails to decrypt.
`SSO_ENCRYPTION_KEY` / `SECRET_ENCRYPTION_KEY` are aliases for
`APP_ENCRYPTION_KEY`; `SECRET_ENCRYPTION_KEY_ID` and
`SECRET_ENCRYPTION_KEYRING` are aliases for the other two.

> **WARNING: you can lose stored data here.**
>
> - **Do not change the value of `APP_ENCRYPTION_KEY`.** It is the only
>   dedicated key that reads `enc:v1:` values written under it. A previous
>   `APP_ENCRYPTION_KEY` is **not** part of any fallback. Rotate by adding a new
>   key to the keyring.
> - **Do not remove old key material** after a rotation until the completion
>   check (`--verify`, step 10 of the procedure) prints `VERIFY OK`. A clean
>   re-encryption run says nothing about the short-lived values the script does
>   not re-seal (see
>   [What the script does not cover](#what-the-script-does-not-cover)).
> - Keep a copy of every old key for as long as you keep database backups that
>   were written under it.

### Before you start

**1. Make sure the API receives the keyring.** The shipped Compose files
(`docker-compose.yml` and `deploy/docker-compose.prod.yml`) pass
`APP_ENCRYPTION_KEY`, `APP_ENCRYPTION_KEY_ID` and `APP_ENCRYPTION_KEYRING` from
`.env` to the `api` and `worker` services. Set the keyring in `.env`, recreate
those containers (`docker compose up -d`; `restart` alone does not re-read the
environment), and confirm the variable is present inside the running container
before you change the key ID, without printing its value:

```bash
docker exec breeze-api sh -c 'test -n "$APP_ENCRYPTION_KEYRING" && echo present'
```

If you run your own Compose file or another orchestrator, pass it to every
service that runs API code.

**2. Arrange somewhere to run the script.** The production API image does not
contain `scripts/re-encrypt-secrets.ts` or the tool that runs it. Run it from a
source checkout of the **same release** as the running API, after
`pnpm install`, with network access to the database and with the same values the
API has for `NODE_ENV`, `DATABASE_URL`, `DATABASE_URL_APP` (if set),
`POSTGRES_PASSWORD` (or `BREEZE_APP_DB_PASSWORD`), `APP_ENCRYPTION_KEY`, `APP_ENCRYPTION_KEY_ID`,
`APP_ENCRYPTION_KEYRING`, `MFA_ENCRYPTION_KEY`, `JWT_SECRET` and
`SESSION_SECRET`. It also needs network access to the deployment's own Redis,
with the API's `REDIS_URL` (or `REDIS_HOST`, `REDIS_PORT` and
`REDIS_PASSWORD`): the script counts short-lived Redis records that still carry
an old key ID, and prints the Redis host, port and database it read them from.
Check that line names the deployment's Redis. A shell pointed at another Redis
counts that server's records instead.

**Leave `ENABLE_AAD_V3` unset** for this procedure. It changes the format of
values that are not bound today, and this guide does not cover that migration.

**3. Take a database backup** and store the current key values with it.

### Rotation Procedure

1. **Generate the new key:** `openssl rand -hex 32`.
2. **Add it to the keyring next to every key already in use. Do not change the
   key ID yet.** The keyring is a JSON object of key ID to key string. Key IDs
   may contain letters, digits, `.`, `_` and `-`.

   If you have never set a key ID, list your current `APP_ENCRYPTION_KEY` under
   a label of your choice:

   ```bash
   APP_ENCRYPTION_KEY=<current-value-unchanged>
   APP_ENCRYPTION_KEYRING='{"app-original":"<current-APP_ENCRYPTION_KEY>","app-new":"<new-key>"}'
   ```

   If you already have a key ID, keep **every** existing keyring entry. If the
   current ID has no entry, add one under exactly that ID with the value of
   `APP_ENCRYPTION_KEY`:

   ```bash
   APP_ENCRYPTION_KEY=<current-value-unchanged>
   APP_ENCRYPTION_KEY_ID=<current-id-unchanged>
   APP_ENCRYPTION_KEYRING='{"<current-id>":"<current-key>","app-new":"<new-key>"}'
   ```

3. **Restart every API and worker process** and confirm they start and that an
   integration that uses a stored credential still works.
4. **Switch the key ID:** set `APP_ENCRYPTION_KEY_ID=app-new` and restart every
   API and worker process again. New writes now use the new key.
5. **Give the script's shell exactly the API's key variables, and compare
   digests.** The script writes every value under the material in its own
   environment; material that differs from the API's under the same key id
   produces values the API can never open. Set `APP_ENCRYPTION_KEY`,
   `APP_ENCRYPTION_KEY_ID`, `APP_ENCRYPTION_KEYRING` and `MFA_ENCRYPTION_KEY`
   in the shell you will run the script from, then compare digests with the
   running API without printing any value:

   ```bash
   for v in APP_ENCRYPTION_KEY APP_ENCRYPTION_KEY_ID APP_ENCRYPTION_KEYRING MFA_ENCRYPTION_KEY; do
     echo "$v api=$(docker exec breeze-api printenv "$v" | sha256sum | cut -c1-16) shell=$(printenv "$v" | sha256sum | cut -c1-16)"
   done
   ```

   Every line must show the same two digests. Do not go on until they match.
6. **Dry-run the script.** It refuses to run without a key ID.

   ```bash
   pnpm --filter @breeze/api secrets:reencrypt
   ```

   Review the JSON summary. `errors` and `refused` must be empty. `changed` is
   the number of rows that would be re-encrypted under the new key.

   Each run (dry run, apply, verify) reads every registered table inside one
   database transaction. An interrupted run rolls back whole. Rows an apply
   has rewritten stay locked until it ends, so an application write to one of
   them waits for the whole run, and every run holds a share lock on every registered
   table, so a migration queued behind it blocks application queries too. On a
   large deployment expect the run to take as long as one read of every
   registered table plus, for apply, a second read for the key proof below and
   one write per changed row. Run it outside a deploy or migration window, at
   a quiet time. `--batch-size=<n>` (1 to 1000, default 250) sets how many rows
   are read per query; it does not shorten the transaction.

   Before it writes anything (and in the dry run), the script proves its key
   material against stored values: it opens every stored value under the
   active key id and up to 50 per other key id, and prints a `Key proof`
   block, one line per key id. A value that opens
   proves this shell holds the material that sealed it.

   - If values under the active key id exist and none open, it prints
     `REFUSED: none of the N stored value(s) under the active key id ... open`,
     writes nothing and exits non-zero. This shell holds other material under
     that key id than the API: go back to step 5.
   - If some values under the active key id open and some do not, it refuses
     (`REFUSED: M of N stored value(s) under the active key id ... open and K
     do not`): either those are damaged or sealed with other material, or this
     shell's material is not the API's and the ones that open were sealed by
     an earlier run with it. Once the digests in step 5 match, re-run with
     `--allow-unproven-active-key`; the completion check then lists the values
     that do not open, per location.
   - If no stored value is under the active key id yet (usual on the first run
     after the switch), nothing can prove the active key, and it refuses with
     `REFUSED: no stored value is under the active key id ... yet`. Once the
     digests in step 5 match, re-run with `--allow-unproven-active-key` (dry
     run and apply alike). Alternatively let the API write one value under the
     new key first (for example save any integration credential again) and
     re-run without the option.
   - An old key id that `opens none of the N stored value(s) named with it`
     means the keyring entry for it is not the material that sealed those
     values; the script cannot re-seal them (they appear in `errors`). Fix the
     entry and re-run.

   Leave `ENABLE_AAD_V3` unset for the rotation. With it set to `true` the
   script binds unbound values to their column, which only some readers can
   open, so it first lists the columns it will upgrade (every reader passes
   the binding) and the columns it will not (a reader opens them without it),
   then refuses to run unless you pass `--allow-binding-upgrade`.
7. **Apply:**

   ```bash
   pnpm --filter @breeze/api secrets:reencrypt -- --apply
   ```

   MFA secrets written before `MFA_ENCRYPTION_KEY` existed are sealed with
   the application key; this step rewraps them under `MFA_ENCRYPTION_KEY`, so
   set that variable in the script's environment to **exactly the value the
   API uses**. A rewrap under any other value would replace the user's only
   copy of their second factor with one nobody can open, so the script proves
   the key before it writes anything:

   - It opens every MFA secret already under `MFA_ENCRYPTION_KEY` with the
     value in its environment. If none of them opens, it rewraps nothing,
     prints `REFUSED users.mfa_secret: none of the M value(s) already under
     the MFA key open ...` and exits non-zero. Fix the variable and re-run.
   - If some open and some do not, it lists the user ids whose value does
     not open (`NOTE users.mfa_secret: ... User id(s): ...`) and refuses
     (`REFUSED users.mfa_secret: M of N value(s) already under the MFA key open
     and K do not ...`). A value opens only with the key that sealed it, so
     this proves only that the key here sealed the ones that open: either the
     listed rows are damaged or were sealed under an earlier
     `MFA_ENCRYPTION_KEY` (the key here is the API's), or the key here is an
     earlier one and the listed rows are the current ones. Compare the digest
     of `MFA_ENCRYPTION_KEY` with the API's (step 5). If they match, re-run
     with `--allow-unproven-mfa-key`: the legacy rows are rewrapped and the
     listed users are named again. Those users cannot complete TOTP sign-in
     today whatever happens to the general key. Remedy: reset each listed
     user's second factor (an administrator resets MFA from the user list) so
     they enrol again; the reset clears the stored value, so the completion
     check no longer counts it. Until then the completion check fails on those
     rows and lists the same user ids. If you must finish before every listed
     user has been reset, pass `--accept-unopenable-mfa-users=<id,id>` to
     `--verify` with exactly the ids it listed: values under the MFA key do
     not depend on the general key, and verify passes naming them as
     accepted. It accepts nothing while no value under the MFA key opens (the
     key is wrong, not the rows).
   - If no MFA secret is under `MFA_ENCRYPTION_KEY` yet, there is nothing to
     prove the key against, and it refuses (`REFUSED users.mfa_secret: no value
     under the MFA key exists ...`). Either enrol MFA on one account through
     the app (that writes a value under the API's key) and re-run, or check the
     key by hand and pass `--allow-unproven-mfa-key`. To check it by hand
     without printing it, compare digests of the two values, for example
     `docker exec breeze-api printenv MFA_ENCRYPTION_KEY | sha256sum` against
     `printenv MFA_ENCRYPTION_KEY | sha256sum` in the script's shell; they must
     match.
   - If the variable is not set and legacy MFA rows exist, it refuses
     (`MFA_ENCRYPTION_KEY is not set in this environment`). With no legacy
     MFA rows left it does not need the variable.

   Each rewrapped value is read back with the same key before its row is
   written, and the write only lands if the row still holds the value that was
   read.

8. **Compare digests again before the completion check.** Repeat the loop in
   step 5 in the shell you will run `--verify` from (a new terminal or host
   needs it again). The completion check proves the material in its own shell;
   it can only vouch for the API's material if the two match.
9. **Check.** Run the dry run again and read the whole JSON summary:

   | Field | Expected |
   |---|---|
   | `activeKeyId` | the new key ID |
   | `changed` | `0` |
   | `contended` (apply run) | `0`; otherwise run the apply again |
   | `errors` | empty |
   | `refused` | empty |
   | `skippedMissingTables` | empty, or only tables you know your install lacks |
   | `skippedMissingColumns` | empty, or after a rollback only columns that the newer release dropped |

   Any entry in `errors` means that value was **not** re-encrypted and still
   needs its old key. The script also exits with a failure.

   `unifi_integration_keys.api_key_encrypted` and
   `trust_signing_keys.private_key_enc` are always sealed bound to their
   column when a key ID is set, so the script re-seals them in `enc:v3:` form
   whether or not `ENABLE_AAD_V3` is set.

10. **Run the completion check.** The dry run in step 9 covers only what it
   re-seals. The completion check counts rows per key id in every registered
   location:

   ```bash
   pnpm --filter @breeze/api secrets:reencrypt -- --verify
   ```

   It prints a `Key proof` block (one line per key id) and the
   `Active key id` first, then the agent update signing key, then a
   count-only table (`location | key id | rows`), then, per location, how many
   rows hold a value that could not be opened
   (`location | could not be opened | rows`), then the totals and any location
   it could not read, then transient holders (queued device commands, sealed
   action results, short-lived Redis records) that still carry an old key id,
   then one line on those holders (`No counted transient holder carries an old
   key id.`, or why the old key must stay configured for them), then
   `VERIFY OK`, `VERIFY INCOMPLETE` or `VERIFY FAILED`. It opens every
   stored value the way the re-encrypt step does, and MFA secrets with
   `MFA_ENCRYPTION_KEY`, so run it with the API's values (step 8). After the
   verdict it prints
   `Key ids proved against stored values: ...; not proved: ...` and a reminder
   that a value that opens proves which material sealed it, not that the API
   holds it: if any apply ran with `--allow-unproven-active-key`, the digest
   comparison in step 8 is the only link to the API's material. When an active
   key id is set, its last line is `Service desk alert ticketing: ...`, the
   number of service desk connections whose company links were confirmed under
   another key id and must be confirmed again before they create alert
   tickets. It exits
   non-zero while the active key id opens none of the values under it, while
   any row names a key id
   other than the active one, while any value does not open, while a location
   could not be read, while the signing key does not open with the active key,
   or while a counted transient holder still carries an old key id. If a holder it can count could not be counted
   this run (for example Redis was not reachable), it prints
   `VERIFY INCOMPLETE` and exits non-zero. Keep the old key configured until it
   prints `VERIFY OK` and at least one minute has passed since the active key
   changed (queued agent command relays are not counted; they are cleared by
   that wait).
11. **Keep the old keys configured until the completion check passes.** Leave
   `APP_ENCRYPTION_KEY` and all old keyring entries in place. A result of
   `changed: 0` and no errors covers only the columns listed under
   [What the script covers](#what-the-script-covers); only `--verify` also
   counts the holders listed under
   [What the script does not cover](#what-the-script-does-not-cover). After
   backups and application checks pass, remove old key material from the
   keyring or vault only once `--verify` prints `VERIFY OK`, and not before
   outstanding password-reset links and invites, which are checked against
   every keyring entry, have expired (seven days after step 4). Keep a copy of
   every old key for as long as you keep database backups written under it.

To undo step 4, set the key ID back. Keep the new keyring entry, because values
written in the meantime need it.

### Side effects of changing the key ID

Some values are derived from the active key and are not rewritten by the script.
Fingerprints derived from the active key are comparable only within one key ID.
Nothing becomes unreadable, but:

- Alert ticketing to a connected service desk (PSA) stops creating new tickets
  for every connection confirmed under the previous key ID, until an
  administrator confirms that connection's company links again. The script
  prints the count: `Service desk alert ticketing: N service desk connection(s)
  were confirmed under another key id`.
- Accounting webhooks (QuickBooks, Xero) are routed by a fingerprint of the
  company ID tied to the key ID; events that arrive before the next accounting
  reconcile sweep has recomputed the fingerprints are missed.
- An accounting tenant pick that was pending across the switch fails and has to
  be started again.
- Short-lived signed tokens issued before the change can stop validating if
  their key is not in the keyring.

### Legacy `enc:v1:` fallback (`JWT_SECRET` / `SESSION_SECRET`)

Older builds could encrypt with a key derived from `JWT_SECRET` or
`SESSION_SECRET`. For `enc:v1:` values only, `decryptSecret()` retries with those
two after `APP_ENCRYPTION_KEY` fails, and logs this warning on each such read:

```
[secretCrypto] Decrypted enc:v1: row with legacy fallback key. Run scripts/re-encrypt-secrets.ts to re-encrypt under APP_ENCRYPTION_KEY.
```

The warning appears only when a value is actually read. Its absence does not
prove that no stored value depends on those secrets. Before you rotate
`JWT_SECRET` or `SESSION_SECRET`, run the procedure above until `--verify`
prints `VERIFY OK`: it fails while any value in a registered location is under
another key or does not open. If any `enc:v1:` value remains outside those
locations and may date from such a build, re-enter that credential first.

### What the script covers

The script walks `encryptedColumnRegistry` in
`apps/api/src/services/encryptedColumnRegistry.ts`, and nothing else. In `json`
columns it re-seals strings that are already encrypted, and encrypts strings
whose key or path is marked secret.

| Table | Columns |
|---|---|
| `accounting_connections` | `realm_id_encrypted`, `access_token_encrypted`, `refresh_token_encrypted`, `webhook_verifier_token_encrypted` |
| `automations` | `trigger` |
| `backup_configs` | `provider_config` |
| `backup_provider_connections` | `credentials_encrypted` |
| `backup_storage_credential_history` | `sealed_previous_secret` |
| `billing_link_tokens` | `token_ct` |
| `c2c_connections` | `client_secret`, `refresh_token`, `access_token` |
| `caller_verifications` | `sealed_link_token` |
| `device_network_isolations` | `break_glass_secret_enc` |
| `device_recovery_keys` | `encrypted_key` |
| `discovery_profiles` | `snmp_communities`, `snmp_credentials` |
| `dns_filter_integrations` | `api_key`, `api_secret` |
| `edr_connections` | `credentials_encrypted`, `webhook_secret_encrypted` |
| `edr_tenants` | `installer_secret_encrypted` |
| `flows` | `webhook_secret_encrypted` |
| `google_workspace_connections` | `service_account_key` |
| `huntress_integrations` | `api_key_encrypted`, `webhook_secret_encrypted`, `account_key_encrypted` |
| `invoices` | `public_link_token_ct` |
| `m365_connections` | `client_secret` |
| `mail_links` | `payload` (links sent by mail and pending sign-ups; at most seven days) |
| `manifest_signing_keys` | `private_key_enc` (agent update signing keys) |
| `notification_channel_configs` | `config` |
| `organizations` | `settings` |
| `partner_ai_connections` | `api_key_encrypted` |
| `partners` | `settings` |
| `pax8_integrations` | `client_id_encrypted`, `client_secret_encrypted`, `access_token_encrypted`, `webhook_secret_encrypted` |
| `psa_connections` | `credentials` |
| `s1_integrations` | `api_token_encrypted` |
| `s1_org_mappings` | `registration_token` |
| `sites` | `settings` |
| `snmp_devices` | `community`, `auth_password`, `priv_password` |
| `sso_providers` | `client_secret` |
| `storage_encryption_keys` | `encrypted_private_key` |
| `stripe_connect_accounts` | `credentials`, `api_key` |
| `stripe_connect_credentials` | `api_key` (replaced Stripe keys kept for later use) |
| `support_sessions` | `code_encrypted` |
| `td_synnex_digital_bridge_integrations` | `credentials` |
| `td_synnex_ec_express_integrations` | `credentials` |
| `td_synnex_sftp_integrations` | `credentials` |
| `tenant_variables` | `value` |
| `ticket_import_sources` | `credentials_encrypted` |
| `ticket_push_preferences` | `pushover_user_key_encrypted` |
| `tool_sources` | `auth_config_encrypted` |
| `trust_signing_keys` | `private_key_enc` |
| `unifi_collectors` | `local_api_key_encrypted` |
| `unifi_integration_keys` | `api_key_encrypted` |
| `unifi_integrations` | `api_key_encrypted` (older column, no longer used; removed in a later release) |
| `user_sso_identities` | `access_token`, `refresh_token` |
| `users` | `mfa_secret`: older `enc:` values only, rewrapped under `MFA_ENCRYPTION_KEY` (step 7) |
| `webhooks` | `url`, `secret`, `headers` |
| `workspace_sources` | `credential_enc` (workspace extension, when enabled) |

### What the script does not cover

These values are sealed with the same key material for a short, bounded time
and are **not** re-encrypted: each is consumed or expires on its own. The
completion check (`--verify`) reports them and fails while one it can count
still carries an old key ID:

| Stored value | Notes |
|---|---|
| `device_commands.payload` | Sealed fields inside queued commands; counted while the command is pending or sent |
| `action_intents.result` (`temporaryPasswordEnc`) | Temporary passwords awaiting reveal; removed when revealed or expired |
| Redis `sso:pendinglink:` records | Pending SSO account links; expire after 5 minutes |
| Redis `pending-reg:` records | Sign-ups awaiting email verification that a version before `mail_links` left there; expire after 1 hour. New ones are in `mail_links.payload` and are re-encrypted. A stored value that cannot be read as a sign-up record makes `--verify` print `VERIFY INCOMPLETE` |
| Queued agent command relays (Redis) | Not counted; cleared by waiting one minute after the key ID changes |

This list reflects the code at the time of writing. Do not treat it as proof
that nothing else depends on an old key; that is why the old keys stay
configured until `--verify` prints `VERIFY OK`, and copies of them stay with
your backups.

To cross-check the columns that earlier releases did not re-encrypt, run this
as a database administrator (row-level security hides rows from the
application role). If a listed table does not exist on your install, the query
fails as a whole; remove that line and run it again.

```sql
SELECT src, substring(v FROM '^enc:v1|^enc:v[23]:[^:]+') AS format, count(*)
FROM (
  SELECT 'manifest_signing_keys' AS src, private_key_enc AS v FROM manifest_signing_keys
  UNION ALL SELECT 'm365_connections', client_secret FROM m365_connections
  UNION ALL SELECT 'google_workspace_connections', service_account_key FROM google_workspace_connections
  UNION ALL SELECT 'unifi_collectors', local_api_key_encrypted FROM unifi_collectors
  UNION ALL SELECT 'unifi_integrations', api_key_encrypted FROM unifi_integrations
  UNION ALL SELECT 'huntress_integrations', account_key_encrypted FROM huntress_integrations
  UNION ALL SELECT 's1_org_mappings', registration_token FROM s1_org_mappings
  UNION ALL SELECT 'stripe_connect_credentials', api_key FROM stripe_connect_credentials
  UNION ALL SELECT 'users.mfa_secret', mfa_secret FROM users
) t
WHERE v LIKE 'enc:%'
GROUP BY 1, 2
ORDER BY 1, 2;
```

The query does not include the workspace extension, command payloads or action
results.

### Validation

Focused tests cover mixed-key reads, explicit re-encryption, registry JSON
transforms, and dry-run stats. Run:

```bash
cd apps/api
./node_modules/.bin/vitest run src/services/secretCrypto.test.ts src/services/encryptedColumnRegistry.test.ts
```

---

## 4. MFA_ENCRYPTION_KEY

**What it protects:** Encrypts MFA TOTP secrets stored on the `users` table. Without the key they were written under, users cannot verify a TOTP code.

**Current implementation:** `apps/api/src/services/mfaSecretCrypto.ts` writes TOTP secrets as `mfa:v1:` values under `MFA_ENCRYPTION_KEY` (AES-256-GCM, SHA-256-derived key). Older `enc:` values in the same column are read with the general encryption keys (section 3).

> **WARNING: there is no in-place rotation for this key.** `mfa:v1:` values carry
> no key ID, there is no keyring, and `secrets:reencrypt` does **not** re-seal
> `mfa:v1:` values (it only moves older `enc:` values in `users.mfa_secret`
> under `MFA_ENCRYPTION_KEY`, section 3). Changing `MFA_ENCRYPTION_KEY` stops
> TOTP verification for every user enrolled under the old value.

**Do not rotate it on a schedule.** Keep it stable and backed up.

If you must replace it because it was exposed:

1. Keep the old value stored securely. Restoring it is the way to undo the change.
2. Make sure at least one administrator can sign in without TOTP (a passkey or
   unused recovery codes), and tell users that they will have to enroll again.
3. Set the new value and restart every API and worker process.
4. Reset MFA for each affected user so they can enroll again. An administrator
   can do this for another user (`POST /api/v1/users/:id/mfa/reset`), not for
   their own account. The reset removes all of that user's factors.

---

## 5. ENROLLMENT_KEY_PEPPER / MFA_RECOVERY_CODE_PEPPER

**What they protect:** These peppers are mixed into SHA-256 hashes for enrollment keys and MFA recovery codes, respectively. Used for one-way hashing, not encryption. See `apps/api/src/services/enrollmentKeySecurity.ts` and `apps/api/src/routes/auth/helpers.ts`.

### ENROLLMENT_KEY_PEPPER

`enrollmentKeySecurity.ts` exposes two functions:

- `hashEnrollmentKey(rawKey)` -- always uses the **primary** `ENROLLMENT_KEY_PEPPER`. All new writes hash here.
- `hashEnrollmentKeyCandidates(rawKey)` -- returns every hash a stored row could match: primary first, then one hash per legacy pepper. Lookup paths (e.g. `inArray(enrollmentKeys.key, candidates)`) accept any match.

The legacy fallback list is, in order, every non-empty value of:

1. `APP_ENCRYPTION_KEY`
2. `SSO_ENCRYPTION_KEY`
3. `SECRET_ENCRYPTION_KEY`
4. `JWT_SECRET`
5. `SESSION_SECRET`

(De-duped, and the primary `ENROLLMENT_KEY_PEPPER` value itself is excluded if any of the above happens to share its value.) This list matches the historical "pre-dedicated-pepper" hash sources used before `ENROLLMENT_KEY_PEPPER` was a required env var.

**Rotation Procedure:**

1. Generate the new pepper: `openssl rand -hex 32`.
2. Set `ENROLLMENT_KEY_PEPPER` to the new value.
3. Deploy. New enrollment keys are hashed under the new pepper. Keys hashed under the previous dedicated pepper stop matching, so issue new ones to anyone still deploying.
4. **Keep the legacy values.** Do not remove or change `APP_ENCRYPTION_KEY`, `SSO_ENCRYPTION_KEY`, `SECRET_ENCRYPTION_KEY`, `JWT_SECRET` or `SESSION_SECRET` as part of a pepper rotation: they are also encryption or session-signing keys (sections 2, 3 and 7). Only enrollment keys hashed with one of those values, before a dedicated pepper was set, keep matching through the list.

There is no re-hash script for enrollment keys.

**Installer bootstrap tokens have no fallback.** The same pepper keys the HMAC that `installer_bootstrap_tokens.token_hash` stores (`hashBootstrapToken` in `apps/api/src/services/installerBootstrapToken.ts`), and that lookup consults only the current `ENROLLMENT_KEY_PEPPER`. Rotating it invalidates every outstanding installer link and every already-downloaded installer that has not yet enrolled (Windows MSI, macOS, Linux), for the full installer TTL (30 days by default). Re-issue installers from Add Device or the Enrollment Keys page after rotating.

### MFA_RECOVERY_CODE_PEPPER (no fallback chain)

`MFA_RECOVERY_CODE_PEPPER` is read directly by `getRecoveryCodePepper()` in `apps/api/src/routes/auth/helpers.ts` with **no** legacy fallback -- this is intentional, because recovery codes are a high-value last-resort credential and the operational risk of rotating them is bounded (users regenerate via the UI). Rotation invalidates every existing recovery code.

**Rotation Procedure:**

1. Generate the new pepper: `openssl rand -hex 32`.
2. Update `MFA_RECOVERY_CODE_PEPPER`.
3. Deploy.
4. Notify all MFA-enabled users to regenerate their recovery codes via the UI. Admins can trigger bulk regeneration if available, or force-revoke unused codes.

Schedule during a maintenance window and communicate the impact.

---

## 6. AGENT_ENROLLMENT_SECRET

**What it protects:** Shared secret that new agents must present during enrollment to prove they are authorized.

### Rotation Procedure

1. Generate a new secret: `openssl rand -hex 32`
2. Update `AGENT_ENROLLMENT_SECRET` in the API environment.
3. Deploy the API.

**Impact:**

- Already-enrolled agents are **not affected.** They authenticate using their individual bearer tokens (`agentTokenHash`), not the enrollment secret.
- Any pending enrollments using the old secret will fail. Redistribute the new secret to anyone deploying new agents.

```bash
# New agent enrollment with the updated secret
breeze-agent enroll <enrollment-key> \
  --server https://your-server \
  --enrollment-secret <new-enrollment-secret>
```

---

## 7. SESSION_SECRET

**What it protects:** A fallback signing key for some short-lived authorization state, a legacy decryption fallback (section 3) and a legacy enrollment-key pepper (section 5). Login sessions are not derived from it.

> **Before changing this value:** some `enc:v1:` database values written by older
> builds can only be decrypted with it (see section 3). Do not change it until
> the checks in section 3 show that nothing still depends on it.

### Rotation Procedure

1. Generate a new secret: `openssl rand -base64 64`
2. Update `SESSION_SECRET` in your environment.
3. Deploy.
4. Login sessions stay valid. Authorization flows in progress (accounting and mailbox connect) may have to be restarted.

---

## 8. API Keys (User-Facing)

**What they protect:** Programmatic access to the Breeze API. Keys are stored as SHA-256 hashes.

### Rotation Procedure

API keys are managed by individual users or admins through the application:

- **Individual rotation:** Users regenerate their API key via the UI (Settings > API Keys > Regenerate) or via `POST /api/v1/api-keys`.
- **Admin revocation:** Admins can revoke any API key via the admin panel or `DELETE /api/v1/api-keys/:id`.
- **Bulk revocation:** In a security incident, an admin can revoke all API keys. Users must generate new ones.

No environment variable changes are required. The old key is immediately invalidated upon regeneration.

---

## 9. Cloudflare API Token

**What it protects:** Allows the API to manage mTLS client certificates via Cloudflare's API. Only relevant if `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ZONE_ID` are set.

### Rotation Procedure

1. Go to the Cloudflare dashboard > My Profile > API Tokens.
2. Create a new token with the same permissions as the old one (Client Certificates: Edit for the relevant zone).
3. Update `CLOUDFLARE_API_TOKEN` in your environment.
4. Deploy the API.
5. Verify by checking agent enrollment or certificate renewal.
6. Delete the old token in the Cloudflare dashboard.

**Impact:** Existing mTLS certificates already issued to agents remain valid. Only new certificate operations (enrollment, renewal) require a valid API token.

---

## 10. Database Credentials

**What they protect:** `POSTGRES_USER`, `POSTGRES_PASSWORD`, `DATABASE_URL` -- access to the PostgreSQL database containing all application data.

### Rotation Procedure

1. Create a new PostgreSQL user or update the existing user's password:

   ```sql
   ALTER USER breeze WITH PASSWORD 'new-secure-password';
   ```

2. Update `POSTGRES_PASSWORD` and `DATABASE_URL` in your environment:

   ```
   DATABASE_URL=postgresql://breeze:new-secure-password@localhost:5432/breeze
   ```

3. Deploy the API with a **rolling restart.** Drizzle uses connection pooling; existing connections will be dropped and re-established with the new credentials.

**Considerations:**

- If you run multiple API instances, update them all before the old password is removed.
- Test the new connection string before deploying: `psql "$DATABASE_URL" -c "SELECT 1;"`
- For zero-downtime rotation, create a second user with identical permissions, switch the app to the new user, then drop the old user.

---

## 11. Redis Credentials

**What they protect:** `REDIS_URL` -- access to the Redis instance used for BullMQ job queues, rate limiting, caching, and portal state.

### Rotation Procedure

1. Set or update the Redis password:

   ```bash
   redis-cli CONFIG SET requirepass "new-redis-password"
   # Make it persistent
   redis-cli -a "new-redis-password" CONFIG REWRITE
   ```

2. Update `REDIS_URL` in your environment:

   ```
   REDIS_URL=redis://:new-redis-password@localhost:6379
   ```

3. Restart the API and worker processes. BullMQ will reconnect automatically.

**Considerations:**

- Existing jobs in the queue are not lost -- they are persisted in Redis and will be processed after reconnection.
- If using Redis Sentinel or Cluster, update credentials on all nodes first.

---

## 12. S3 / Object Storage Credentials

**What they protect:** `S3_ACCESS_KEY`, `S3_SECRET_KEY` -- access to the object storage bucket containing scripts, logs, patch reports, and file transfers.

### Rotation Procedure

1. Create a new access key pair in your S3/R2/MinIO console.
2. Update `S3_ACCESS_KEY` and `S3_SECRET_KEY` in your environment.
3. Deploy the API.
4. Verify by uploading and downloading a test file.
5. Delete the old access key in your storage provider's console.

**Impact:** No data is lost. Objects in the bucket are unaffected by credential rotation.

---

## 13. TURN_SECRET (WebRTC)

**What it protects:** Shared secret used to generate time-limited TURN server credentials for WebRTC remote access sessions.

### Rotation Procedure

1. Generate a new secret: `openssl rand -hex 32`
2. Update `TURN_SECRET` in both the TURN server configuration and the Breeze API environment.
3. Restart the TURN server and deploy the API.

**Impact:** Active remote desktop/terminal sessions using old TURN credentials will eventually fail when credentials expire (typically after a few minutes). Users can reconnect.

---

## 14. METRICS_SCRAPE_TOKEN

**What it protects:** Bearer token required to access the `/metrics/scrape` Prometheus endpoint.

### Rotation Procedure

1. Generate a new token: `openssl rand -hex 32`
2. Update `METRICS_SCRAPE_TOKEN` in the API environment.
3. Update the corresponding `bearer_token` in your Prometheus `scrape_configs`.
4. Deploy the API and reload Prometheus configuration.

**Impact:** Prometheus will get `401` responses until its config is updated. No data loss; there will be a brief gap in metrics collection.

---

## 15. Email & SMS Provider Credentials

Covers `RESEND_API_KEY`, `SMTP_USER`/`SMTP_PASS`, `MAILGUN_API_KEY`, `TWILIO_ACCOUNT_SID`/`TWILIO_AUTH_TOKEN`, and related credentials.

### Rotation Procedure

1. Rotate the credential in the provider's dashboard (Resend, Mailgun, Twilio, or your SMTP provider).
2. Update the corresponding env var(s).
3. Deploy the API.
4. Verify by triggering a test notification (e.g., password reset email, test SMS alert).

**Impact:** Notifications and MFA SMS messages will fail between the time the old credential is revoked and the new one is deployed. Keep the old credential active until the new one is deployed.

---

## 16. ANTHROPIC_API_KEY

**What it protects:** Access to the Anthropic API for the AI assistant feature.

### Rotation Procedure

1. Generate a new API key in the Anthropic console.
2. Update `ANTHROPIC_API_KEY` in your environment.
3. Deploy the API.
4. Revoke the old key in the Anthropic console.

**Impact:** AI assistant queries will fail between revocation of the old key and deployment of the new one. The rest of the platform is unaffected.

---

## 17. Rotation Schedule

Recommended rotation intervals for production deployments:

| Secret | Rotation Interval | Disruption Level |
|--------|-------------------|------------------|
| JWT signing key (keyring entry) | Every 90 days | None |
| `JWT_SECRET` | On suspected compromise, or every 90 days without a keyring | Sessions without a keyring entry invalidated |
| Encryption key (keyring entry) | Annually or on suspected compromise | Re-encryption run; old keys stay configured |
| `MFA_ENCRYPTION_KEY` | Only on suspected compromise | Every TOTP user must re-enroll |
| `ENROLLMENT_KEY_PEPPER` | Annually or on suspected compromise | Enrollment keys invalidated |
| `MFA_RECOVERY_CODE_PEPPER` | Annually or on suspected compromise | Recovery codes invalidated |
| `AGENT_ENROLLMENT_SECRET` | Every 90 days | New enrollments need updated secret |
| `SESSION_SECRET` | Every 90 days, after the section 3 checks | In-progress authorization flows restart |
| `DATABASE_URL` credentials | Every 90 days | Brief reconnection |
| `REDIS_URL` credentials | Every 90 days | Brief reconnection |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | Every 90 days | None |
| `CLOUDFLARE_API_TOKEN` | Every 90 days | None |
| `TURN_SECRET` | Every 90 days | Active sessions may drop |
| `METRICS_SCRAPE_TOKEN` | Every 180 days | Brief metrics gap |
| Email/SMS provider keys | Per provider policy | Brief notification gap |
| `ANTHROPIC_API_KEY` | Per provider policy | AI assistant unavailable |
| User API keys | User responsibility | Immediate |

### Emergency Rotation (Security Incident)

If you suspect any secret has been compromised:

1. **Rotate the compromised secret immediately** using the procedures above.
2. **Check audit logs** for unauthorized access during the exposure window.
3. **Rotate related secrets.** If `JWT_SECRET` was compromised, also rotate `SESSION_SECRET`. If database credentials leaked, also rotate the encryption key (section 3) in case encrypted data was exfiltrated.
4. **Notify affected users** if their data may have been accessed.
5. **File a post-incident report** documenting the timeline, impact, and remediation.

### Emergency Rotation Quick Reference (secrets at rest)

For a **confirmed compromise** (assume the database and the full env both
leaked). Anyone holding an old key and a copy of the database can decrypt what
was in that copy, whatever you rotate afterwards. The upstream credentials
themselves therefore have to be reissued.

1. **Back up the database and the current key values.**
2. **Rotate the encryption key** with the keyring procedure in section 3. Do not
   change `APP_ENCRYPTION_KEY`.
3. **Reissue integration credentials** at their providers (SSO client secrets,
   PSA tokens, security-tool API keys, webhook secrets, SNMP credentials, and so
   on) and save them again in Breeze. Include the values in
   [What the script does not cover](#what-the-script-does-not-cover), then check
   with the section 3 query which key they are now stored under.
4. **Then rotate `JWT_SECRET` and `SESSION_SECRET`** (sections 2 and 7), after
   the section 3 checks show nothing still needs them to decrypt. Rotating them
   first can make older `enc:v1:` values unreadable. If forged sessions are an
   immediate threat and you cannot wait, rotate them at once, but record the old
   values securely: restoring them is what makes those values readable again.
5. **Handle `MFA_ENCRYPTION_KEY`** (section 4). Every TOTP user must enroll
   again, and their TOTP seeds should be treated as exposed.
6. **Rotate `ENROLLMENT_KEY_PEPPER`** (section 5).
7. **Rotate `MFA_RECOVERY_CODE_PEPPER`** (section 5). It has no fallback, so
   recovery codes are invalidated at once. Do this after step 5.
8. **Revoke all user-facing API keys** and force a global session reset.

`APP_ENCRYPTION_KEY` itself may still be needed to read older values, and some
features sign with it directly. Replacing it is not covered by this procedure.

Restore from a known-good backup if the integrity of any encrypted column is in
doubt; do not rely on ad-hoc database rewrites.
