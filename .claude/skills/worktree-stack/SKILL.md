---
name: worktree-stack
description: Use when an agent needs a running, seeded, Playwright-ready Breeze stack for the current git worktree. Brings up pg+redis+api+web+portal+caddy running the worktree's own code and emits a JSON descriptor.
---

# Worktree Test Stack

Loop for testing the current worktree end to end:

1. Bring up the stack (per-worktree isolated): `pnpm wt-stack up`
   - Add `--shared` for the singleton stack (ports are always ephemeral, read from `.breeze-stack.json`).
   - Add `--rebuild` after Dockerfile or dependency changes.
   - Add `--org-users` to seed an Org Admin and an Org Viewer. The Org Admin
     is a second approver, so the admin can no longer self-approve.
2. Read `.breeze-stack.json` at the worktree root for `baseUrl`, `apiUrl`,
   `portalUrl`, and admin creds (`admin@breeze.local` / `BreezeAdmin123!`).
   With `--org-users`, `orgUsers` holds the Org Admin and the Org Viewer (no
   `backup:read`) in Default Organization.
3. Drive Playwright: `pnpm wt-stack test -- tests/<spec>.spec.ts`, or point the
   Playwright MCP browser at `baseUrl`.
4. Tear down: `pnpm wt-stack down` (removes volumes by default). Run it from
   the same worktree that ran `up`; the branch does not matter (#9864). `up`
   records the compose project in `.breeze-stack.json` and `down`, `up` and
   `test` reuse it; without a descriptor the name is derived from the worktree
   path (`breeze-wt-<dir>-<hash>`). `down` exits non-zero when it finds no
   matching project instead of silently doing nothing; pass
   `BREEZE_WT_PROJECT=<name>` to target a specific project. A deleted worktree
   still orphans its stack (see "Tear down when done" below).

Notes:
- Requires the Node version in `.nvmrc` on PATH and a populated root `.env` (image refs).
- `.env.stack` pins `RESEND_API_KEY`, `MAILGUN_API_KEY` and `SMTP_HOST` to empty so a QA stack never sends real email even though the root `.env` carries live keys; set `BREEZE_WT_STACK_LIVE_MAIL=1` to keep the root values.
- Caddy serves plain HTTP in dev; `baseUrl` is `http://localhost:<port>`.
- Caddy's host port is random by default and **changes if caddy is restarted** (`docker restart` re-allocates it), stranding anything that read `baseUrl`. Export `BREEZE_WT_CADDY_PORT=<free port>` before `pnpm wt-stack up` to pin it; the descriptor then has `caddyPortPinned: true`. Required for any storm scenario that restarts caddy (`socket-drop`, `storm-suite`) — `storm.sh` refuses to run it otherwise (#8718). `up` refuses to start when another compose project already publishes the pinned port (#9864).
- A stack on its own Docker subnet needs `BREEZE_DOCKER_SUBNET`, `BREEZE_CADDY_IP` (an address in that subnet) and `TRUSTED_PROXY_CIDRS` (`<caddy ip>/32`) changed together; the subnet alone fails at `up` with `no configured subnet contains IP address 172.31.0.10`. Details: `docs/agents/local-stacks.md`.
- OrbStack is recommended for speed but not required — the CLI uses only the
  standard `docker compose` interface.
- `pnpm wt-stack ls` lists running stacks; `pnpm wt-stack info` prints the descriptor.

## Tear down when done (mandatory — nothing reaps a local stack for you)

Every stack you bring up stays up until something tears it down: OrbStack /
Docker never expire them, and each agent session tends to leave its own
behind. On 2026-09-01 the dev machine had **five** Breeze compose projects and
two bare containers running from earlier sessions. Tear down what you brought
up before you end, and say in your final summary what you left running and why.

**`pnpm wt-stack ls` is not the whole picture.** It lists only `breeze` and
`breeze-wt-*` projects. `pnpm test-stack ls` lists only `breeze-test-*`. Neither
shows a `docker-compose.test.yml` brought up without `-p` (project = directory
name, e.g. `worktree-quiet-field-f8d5`) or an ad-hoc `docker run` Postgres from a
plan task. Use the engine-wide listing below.

```bash
# 1. What is still up, across ALL worktrees and sessions?
docker compose ls -a --format json \
  | jq -r '.[] | select(.ConfigFiles|test("breeze")) | "\(.Name)\t\(.Status)"'
docker ps -a --format '{{.Names}}\t{{.Status}}\t{{.Label "com.docker.compose.project"}}' \
  | grep -i breeze            # blank 3rd column = bare `docker run` container, no compose project

# 2. Tear down what YOU brought up, from the worktree that created it
pnpm wt-stack down                                    # this worktree's dev stack (drops volumes)
pnpm test-stack down                                  # this worktree's integration pg+redis
pnpm --filter @breeze/api test:docker:down            # the shared :5433 test stack (docker-compose.test.yml, no -p)
docker compose -f docker-compose.yml -f docker-compose.override.yml.dev down -v --remove-orphans
                                                      # a compose-mode stack — pass the same -f files you used for `up`

# 3. Anything left over (worktree deleted, branch renamed, another session's stack)
docker compose -p <name> down -v --remove-orphans     # <name> = first column of step 1; no -f needed
docker rm -f <container>                              # bare containers, e.g. breeze-<issue>-drift

# 4. Verify — both must print nothing
docker compose ls -a --format json | jq -r '.[] | select(.ConfigFiles|test("breeze")) | .Name'
docker ps -a --format '{{.Names}}' | grep -i breeze
```

**Everything-Breeze reset.** Only when you own every stack on the machine — this
kills other sessions' stacks too, so never run it from a parallel agent:

```bash
docker compose ls -a --format json | jq -r '.[] | select(.ConfigFiles|test("breeze")) | .Name' \
  | xargs -r -I{} docker compose -p {} down -v --remove-orphans
docker ps -aq --filter name=breeze | xargs -r docker rm -f
docker network ls --format '{{.Name}}' | grep -i breeze | xargs -r docker network rm   # stray *-net networks
```

`--keep-volumes` on `wt-stack down` keeps the Postgres data for a re-`up`; the
default drops it, which is what you want at the end of a task.
