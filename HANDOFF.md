# Handoff, round 2: documentation pages for the next release

**PR:** #15205, https://github.com/LanternOps/breeze/pull/15205 (branch `docs/release-page-corrections`)

## Done

1. `origin/main` had not moved, so there was nothing to merge (checked again before the last push). `docs/several-api-processes` is pushed from the previous head, `c1a7d18385`, without a pull request.
2. Taken out of the PR:
   - the page, its entry in `maturity-map.json` (same as `main` again) and its five entries in `scripts/docs-review/mapping.json`;
   - `worker-split`, `tls` and `monitoring/health` are the same as on `main` again;
   - in `environment`, the three mentions; in `upgrades`, the section and the sentence in the PostgreSQL steps.
   - The drain hint says "An install with one API process does not send it." The old claim is gone.
   - `environment`, `POSTGRES_MAX_CONNECTIONS`: `main` says "Raise it before adding API processes". It now says "Raise it when the connection budget under `DB_POOL_MAX` needs more."
3. `features/devices.mdx` checked again, no change needed. It says that search text, device class, sort order, columns and page size are not part of a group, and does not say that the form names them. The star (group shown when the list opens) is described as kept in the browser, which is what the code does.
4. The three dead anchors:
   - `deploy/antivirus-exceptions` links to `/agents/macos-permissions/#zero-touch-grants-with-a-pppc-profile`.
   - `features/automations` links to `/features/monitors/#automation-and-ai-tools` (only the link changed).
   - `features/bandwidth-monitoring`: the sentence around the link was wrong too. It said that bandwidth alerts can't be set up, but monitors have a **Bandwidth** condition (`packages/shared/src/validators/monitors.ts:129`, `apps/api/src/services/monitors/kinds/bandwidth.ts:14`, `apps/web/src/components/monitoring/monitorKindFields.ts:125`). The paragraph is corrected and links to `/features/monitors/#conditions`.
5. Index rebuilt, title and body of the PR updated, security review requested after the last push.

## Checks

| Check | Result |
|---|---|
| Docs build, `astro check` | 220 pages built, 0 errors |
| Links (ad-hoc script) | 52,742 checked, 0 broken |
| Web tests that read the docs | 13 files, 65 passed |
| API tests that read the docs | 13 files, 425 passed |
| Node tests that read the docs | 6 files, 603 passed, 1 failed: "guided --upgrade warns when it replaces a manifest it cannot read" fails when run as root and passes as an ordinary user |
| Customer data guard | OK |
| `pnpm pre-pr` | 56 passed, 1 failed: the API typecheck ran out of memory again, also with nothing else running, and gave no result. Left to CI |

The full contract suite was not run again; it passed in round 1 (285 files, 9,480 tests), and this round changes only docs, the index and the docs mapping. No reviewer subagent was used in this round.

## Left

- Before the parked page is published: merge `main` into `docs/several-api-processes`, check the page again, and put the entries and links back. They are all in that branch.
- Open from round 1, code or internal files: `.env.example` without the variables of that setup; the save form's note on columns and page size (`apps/web/src/components/devices/listStateNotSaved.ts:27,42`); the last step of the rolling loop in `docs/agents/merge-and-deploy.md`.
- Not run: the Linux helper steps on a desktop, the UniFi rollback statement against a database.
