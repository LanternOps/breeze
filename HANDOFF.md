# Handoff: an RDP session is called one, and VPN addresses are in the history

Branch: `fix/agent-sessions-and-tunnels`, from `origin/fix/shared-parts-joined-28`. No pull request is open.

Round 2 is at the end, with the pull request text and the release note to use. The sections before it describe the branch as it is now; their check results are those of round 1.

| Point | Result | In short |
|---|---|---|
| G1: an RDP session on Windows is reported as `console` | **fixed now** | A session that starts over RDP is sent as `rdp`, with its login and logout events. The other cases stay `console`, see "G1" |
| G2: most VPN tunnels are missing in the IP history | **fixed now** | A tunnel without a hardware address counts when it is up and has a VPN name. It is in the IP history only |

## Read this first

1. **The server part goes first.** Install the API of this branch before devices get the new agent version. Wake-on-LAN reads the IP history, and an API without this change can take a tunnel for the address of a relay or for a network to wake.
2. **The tunnels are in the IP history only.** They do not reach the network inventory, the change log, the search for a device by IP address, or the partner API. The LAN address lines (L1 of round 1) are not needed.

## G1

**In the code:** `detector_windows.go` already asks Windows (WTS, `WTSClientProtocolType`) and puts `rdp` in the session's `Type`, but `inferSessionType` looked only at `IsRemote`, which Windows never sets. So no new WTS call was needed.

**Words the API accepts:** `console`, `rdp`, `ssh`, `other` (`submitSessionsSchema`).

**How the API joins a session with its row:** by user name (lower case), type and session id (`routes/agents/sessions.ts`, `getSessionIdentityKey`). Another type for the same session ends the row and inserts a new one. Windows does change its answer: once an RDP client disconnects, the protocol reads as console.

**What the agent does now:** a Windows session keeps the type with which the agent first listed it, until it is gone. The types of the open sessions are in `session_types.json` in the agent's data directory (user name, session id, type, boot time; mode 0600), so an agent restart does not change them. After a reboot they are forgotten. New file: `sessions_type.go`.

**Sessions that are open during the update:** the file does not exist yet, so the agent knows that an older one may have reported them. They go on as `console`, in the same row, until the user signs out. Sessions that start after the first list get their real type. The next updates change neither.

**What stays `console`:**
- a session that was started at the console and is then taken over by RDP (decision 1);
- an RDP session that was already disconnected when the agent first listed it, or whose protocol cannot be read;
- a session that is open while the agent is installed for the first time. The agent cannot tell this from an update.

**A remaining case:** if the agent is rolled back to an older version and updated again without a reboot, sessions that the newer one had sent as `rdp` end and start once at each change.

## G2

**Rule:** no hardware address, up, no loopback, a VPN name by `isVPNInterface` in `heartbeat/ip_tracking.go` (the rule for the type `vpn`), and not `veth`, `docker` or `br-`. First IPv4 and first IPv6 address that are not link-local. The rows come after the adapters, without hardware address and never primary.

The list of names is in `inventory_tunnels.go` (`IsVPNTunnelName`), and `isVPNInterface` uses it.

**Rows of the IP history before and after** (`TestNetworkAdaptersOfMachinesWithVirtualInterfaces`; the lists are written by hand, not recorded from machines):

| Machine | Before | After | New |
|---|---|---|---|
| Windows: Docker Desktop, WSL, Hyper-V, Tailscale, WireGuard | 3 | 6 | Tailscale IPv4 and IPv6, `wg-office` |
| Linux: Docker, Tailscale, WireGuard | 2 | 5 | `tailscale0` IPv4 and IPv6, `wg0` |
| WSL distribution with Docker | 1 | 1 | none |
| macOS: Docker Desktop, Tailscale, WireGuard | 2 | 5 | `utun4` IPv4 and IPv6, `utun5` |

The two `vEthernet` adapters of Hyper-V and WSL have a hardware address. They are reported today and still are.

**Not covered by the rule:** WireGuard for Windows names the adapter after the tunnel. `wg-office` counts, `office` does not. Names such as `CloudflareWARP`, `wt0` (NetBird) or `zt…` (ZeroTier on Linux) are not in the rule either.

**Limit:** at most 20 tunnel rows, and no tunnel row beyond 100 rows in all. The API ignores a longer history list, and a dial-in server has one `ppp` interface for each client.

## Deviations

- G1 writes a small file. Without it, every agent restart would end and start the RDP sessions in the history.
- `go build ./...` ran with `CGO_ENABLED=0` for the three systems: there is no C compiler for Windows and macOS here. The macOS parts that need cgo were not built.
- No locale file changed: there are no new texts.
- The documentation search index (`apps/api/src/data/docsIndex.json`) is not rebuilt, because it is under `apps/api` (L6).

## Checks of round 1

| Check | Result |
|---|---|
| `go test -race ./internal/collectors/...` | 6 of 6 packages pass |
| `go vet ./internal/collectors/...` for Linux, Windows, macOS | clean; the Windows test binary compiles |
| `go build ./...` for windows/amd64, darwin/arm64, linux/amd64 | 3 of 3 |
| `go-race ./internal/heartbeat` (uses both lists) | 2598 tests, 3 failed. Two (`TestPrincipalClaimFromInstalledReceipt`, `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`) fail the same way on the base branch. `TestHandleNotifyUserUsesPreferredNotifySession` failed under load only and passes alone on both |
| `pnpm pre-pr` | all parts pass, but not in one run: the first run was cut off by my time limit after 7 ESLint runs and 59 of 59 contracts. The rest (`golangci-lint`, type check of 5 packages, with `astro check` for `apps/web`) then ran through the script's own functions |
| Tests that read the documentation pages | API 12 of 12 files: 417 of 418 tests pass. The one that fails (`mcpGuidancePromptTools.test.ts`, "publishes every domain and the full per-feature settings reference") fails the same way on the base branch. Web 6 of 6 files, 28 tests. `docsMapping` in `packages/shared` 1 of 1, 110 tests. The documentation builds, 220 pages |
| L1, L2, L3 applied for a trial, then taken out | API 26 of 26 files (557 tests) and the type check, web 2 of 2 files (16 tests). No integration test ran on them, so the SQL of L1 has not met a database |

One reviewer subagent read the difference, one round. Fixed after it: a corrected clock, a failed save, a login event before the first list, one missed list, two sentences in the documentation. Its finding about the LAN address no longer applies. Left: the rollback case above.

**Seen red first**
- G1: `rdp` came back as `console` in the type test, and in the tests for a lasting session, the update, a file that cannot be written and the events.
- G1, after the review: early login event, missed list, corrected clock, failed save.
- G2: the tunnel rows were missing for Windows, Linux and macOS, and both limits had no rows to limit.

Never red, because they hold what was already right: Linux and macOS ask and store nothing, a reboot forgets the types, and the comparison of the two word lists.

## To try on a real machine

Nothing here ran on a real Windows or macOS machine. The session report goes out every 5 minutes, the IP history with each heartbeat.

**Windows, sessions** (a test server or PC, an older agent installed, a user `test1`)
1. Sign in as `test1` over RDP and wait until `GET /devices/:id/sessions/history` shows the row: `console`.
2. Update the agent, wait 6 minutes. Expected: the same row, still active, still `console`, no second row.
3. Sign out (not only disconnect) and sign in again over RDP. Wait 6 minutes. Expected: the old row has ended, a new one says `rdp`.
4. Close the RDP window without signing out, wait 6 minutes. Expected: the same row, `rdp`, state `disconnected`.
5. Restart the agent service while the session is disconnected, wait 6 minutes. Expected: the same row.
6. Connect again, sign out. Expected: the row ends.
7. Restart the machine and sign in at its own screen. Expected: a new row `console`.

**Windows, tunnels** (Tailscale, and a WireGuard tunnel called `wg-office`)
1. Note the LAN address in the device list and the rows under **More → History & Network → IP History**.
2. Update the agent with both tunnels up, wait two minutes. Expected: Tailscale with IPv4 and IPv6 and `wg-office`, assignment VPN, active. The `vEthernet` rows are as before.
3. Turn the WireGuard tunnel off, wait two minutes. Expected: its row is inactive.
4. Look at the LAN address again, also on a PC whose adapter is called `Wi-Fi 2`. Expected: as before, and no tunnel in the network section or the change log.

**Linux** (Docker, `tailscale0`, `wg0`)
1. Sign in over SSH. Expected: session type `ssh`, as before. There is no `session_types.json` in the agent's data directory.
2. Start a container, bring `wg0` up, wait two minutes. Expected: new rows for `tailscale0` and `wg0` only, none for `docker0`, `br-…` or `veth…`.
3. `wg-quick down wg0`. Expected: its row is inactive.

**macOS** (Tailscale or WireGuard app)
1. Expected for the session: `console`, as before.
2. Connect the VPN, wait two minutes. Expected: one `utunN` interface with the VPN address, assignment VPN. The system's own `utun` interfaces have only an `fe80::` address and give no row.
3. Disconnect. Expected: the row is inactive.

## To look at in a browser

1. Device page, **Overview**, **User Idle**. Data: a Windows server with one user at the console, long idle or disconnected, and one active over RDP. Hover it: the list names `rdp` for the second. The figure is that of the console session while that one is connected, and of the RDP session when the console session is disconnected.
2. Device page, **IP History**. Data: a device with Tailscale. Filter **VPN**: the tunnel rows show, and the search for the tunnel's address finds them.
3. Device list with the **LAN IP** column, and the same device in the mobile app. Data: a laptop with `wlp2s0` and `tailscale0`. It shows the LAN address, as before.
4. Network section of the device page. Data: the same device. The tunnel is not listed.

## Decisions for the owner

1. **Should a console session that is taken over by RDP become `rdp`?** Now it stays `console`, because the API would end its row. Recommendation: yes, in two steps. First L3 in the API, so that a row survives a new type. When that is on the servers, a later agent can send the present type and needs no file.
2. **Tunnels in the network inventory and the change log too?** Answered: no, the IP history only.

## Lines for files of others

L1 (LAN address) is not needed. L2, L4 and L5 are in the branch since round 2. L3 and L6 are open.

**L3. The row of a session survives a new type** (`routes/agents/sessions.ts`, for decision 1). Needs a unit test and an integration test with the same user and session id, first `console`, then `rdp`: one row, still active.

```diff
diff --git a/apps/api/src/routes/agents/sessions.ts b/apps/api/src/routes/agents/sessions.ts
index 1b25582497..02b50057af 100644
--- a/apps/api/src/routes/agents/sessions.ts
+++ b/apps/api/src/routes/agents/sessions.ts
@@ -84,6 +84,20 @@ sessionsRoutes.put('/:id/sessions', zValidator('json', submitSessionsSchema), as
           ])
         );
         const seenKeys = new Set<string>();
+        // One OS session keeps its row when its type changes (a console
+        // session taken over by RDP): join it by user and session id.
+        const reportedKeys = new Set(activeSessions.map((session) => getSessionIdentityKey({
+          username: session.username,
+          sessionType: session.sessionType,
+          osSessionId: session.sessionId ?? null,
+        })));
+        const retypedRow = (username: string, osSessionId: string | null) =>
+          osSessionId === null ? undefined : existingActive.find((row) => {
+            const rowKey = getSessionIdentityKey({ ...row, osSessionId: row.osSessionId ?? null });
+            return row.osSessionId === osSessionId
+              && row.username.toLowerCase() === username.toLowerCase()
+              && !reportedKeys.has(rowKey) && !seenKeys.has(rowKey);
+          });
 
         for (const session of activeSessions) {
           const osSessionId = session.sessionId ?? null;
@@ -96,7 +110,10 @@ sessionsRoutes.put('/:id/sessions', zValidator('json', submitSessionsSchema), as
 
           const loginAt = sanitizeTimestamp(session.loginAt) ?? now;
           const lastActivityAt = sanitizeTimestamp(session.lastActivityAt) ?? now;
-          const existing = existingByKey.get(key);
+          const existing = existingByKey.get(key) ?? retypedRow(session.username, osSessionId);
+          if (existing) {
+            seenKeys.add(getSessionIdentityKey({ ...existing, osSessionId: existing.osSessionId ?? null }));
+          }
 
           if (!existing) {
             await tx
@@ -121,6 +138,7 @@ sessionsRoutes.put('/:id/sessions', zValidator('json', submitSessionsSchema), as
           await tx
             .update(deviceSessions)
             .set({
+              sessionType: session.sessionType,
               idleMinutes: session.idleMinutes ?? null,
               activityState: session.activityState ?? 'active',
               loginPerformanceSeconds: session.loginPerformanceSeconds ?? null,
```

**L6. Documentation index:** `npx tsx scripts/build-docs-index.ts` after the join, for `/features/user-sessions/` and `/features/ip-history/`.

**An observation, not changed** (`sessionbroker/detector_windows.go`, `WatchSessions`): when the watcher first sees a session before its user has signed in, the login event has no user name and is dropped, and none follows. The session itself appears with the next list, up to 5 minutes later.

## Round 2

| Point | Result | In short |
|---|---|---|
| 1. Tunnels in the IP history only (L5), one list of names (L4) | **done** | `CollectNetworkAdapters` leaves the tunnels out, the new `CollectHistoryAdapters` returns both, and only `ip_tracking.go` calls it. `isVPNInterface` uses the collector's list; the test that compared two lists is gone |
| 2. Wake-on-LAN does not read tunnels | **done** | `wakeOnLan.ts` leaves out `vpn` rows for the target's IPv4 networks and for the relays. **Also in a third query:** the one that looks for IPv6. Otherwise a device with nothing but a tunnel would answer "only IPv6 history" and not the same as one without an address |
| 3. Link-local IPv4 on a tunnel | **done** | 169.254 addresses are passed over. If the tunnel has a second, real address, that one is taken |
| 4. User Idle and the ticket panel (L2) | **done** | A disconnected session counts only when there is no other |

The two documentation pages follow points 1, 3 and 4. L1 is not needed. L3 and L6 are open, as you said.

### The corrected sentences

They are corrected in this file, in the pull request text and in the release note. I compared the one about the tunnels with the code:

- **Network inventory, change log:** both take `CollectNetworkAdapters`.
- **Search for a device by IP address:** it reads the stored adapters, which hold no tunnel.
- **Partner API:** it does read the IP history, but shows a row only when an adapter of the same name is in the network inventory. So a tunnel without a hardware address does not get through.
- **One exception to know:** the AI tool `get_ip_history` reads the IP history itself. Asked which device had an address at a given time, it does find a tunnel address.

### What the Wake-on-LAN change also does

It goes by the type `vpn`, so it also leaves out tunnels that have a hardware address, which were in the history before (`tap0`, for example). A device whose LAN adapter itself has a VPN name can no longer be woken or be a relay.

### Checks

| Check | Result |
|---|---|
| `go test -race ./internal/collectors/...` | 6 of 6 packages pass |
| `go-race ./internal/heartbeat` (the repository's script for `go test -race` on this package) | 2598 tests, 6 failed in the full run. Alone, 4 of the 6 pass. The other 2 (`TestPrincipalClaimFromInstalledReceipt`, `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`) fail every time; in round 1 they failed the same way on the base branch |
| `go vet` on both packages for Linux, Windows, macOS | clean |
| `go build ./...` for the three systems, `CGO_ENABLED=0` | 3 of 3 |
| Real tunnel interface in the Linux container (`wg-…`, 192.0.2.77) | The inventory list does not have it, the IP history has it as `vpn` |
| API unit tests: `services/wakeOnLan*`, the routes that use it (`devices/commands`, `mobile`, `agents/heartbeat`, `configurationPolicies`), and the services and contract tests around it | 82 of 82 files, 2540 tests |
| API integration tests on Postgres 16 and Redis: `wakeOnLanMacTargeting` (23 tests), `wakeAttempts`, `wakeStatusPanel`, `wakeAvailabilityParity`, `agentSendOneProcess`, `commandResultFollowUps`, `deviceHistoryReads` | 7 of 7 files, 170 tests |
| Web: `DeviceUserIdleStat`, `TicketEndpointPanel`, `useTicketEndpoint`, and the tests that name the two history pages | 7 of 7 files, 144 tests |
| `pnpm pre-pr`, with the type checks | complete in one run: 72 passed, 0 failed, 0 skipped. That includes the type checks of `api`, `web`, `portal`, `docs` and `shared`, and `golangci-lint` |
| Tests that read the documentation pages | API 13 of 14 files, 428 of 429 tests; the one that fails is the one of round 1 (`mcpGuidancePromptTools.test.ts`), which fails on the base branch too. Web 6 of 6 files, `docsMapping` 1 of 1 |

There is no Docker here, so Postgres and Redis ran from the system's packages, started for these tests and stopped afterwards. The other integration tests did not run. Nothing ran on a real Windows or macOS machine, and nobody has looked at the two web places in a browser.

**Seen red first**
- Inventory: the list held the tunnels of the Windows, Linux and macOS machines. History: it held the 169.254 addresses, and for `wg1` the 169.254 address in place of 10.8.0.9.
- Wake-on-LAN on Postgres: a relay with both rows at the same time was not found when the tunnel was first; the target's tunnel was taken as the network to wake, in both orders; a target with nothing but a tunnel answered `NO_RELAY` and not `NO_SUBNET`; a relay was chosen by its tunnel address. The unit test for the three queries was red too.
- Web: the component and the ticket panel both named the disconnected console session.

The relay with the LAN row first was never red. It holds what was already right.

### To try on a real installation

1. A site with two devices on one LAN, the relay with Ethernet and Tailscale, the other one switched off. Wake it. Expected: the relay is found, and the packet goes to the LAN's broadcast address.
2. Device page and ticket panel. Data: a Windows device with one user disconnected at the console and another active over RDP. Expected: both name the RDP user's idle time or name.

### Release note

- **RDP sessions on Windows are now shown as RDP.** Until now the session history called every Windows session a console session. A session that starts over RDP is now called one. A session that starts at the console and is taken over by RDP later stays a console session, and sessions that are open while the agent is updated keep the old name until the user signs out.
- **The IP history now includes VPN tunnels without a hardware address**, such as Tailscale and WireGuard, while they are connected. They appear in the IP history only, not in the network inventory, the change log, the search for a device by IP address, or the partner API.
- **Wake-on-LAN no longer takes a VPN address for a LAN address**, neither for the device to wake nor for the device that sends the packet.
- **User Idle and the ticket panel show the user who is working.** A disconnected console session no longer hides an active RDP session.
- **Update the server before the agents.** An older server can choose the wrong network for Wake-on-LAN once agents report their VPN tunnels.

### Pull request text

**Title:** fix(agent): report RDP sessions as rdp and VPN tunnel addresses in the IP history

## Summary

- A Windows session that starts over RDP is reported as `rdp`. The type a session was first listed with stays until it ends, also across an agent restart, so one sign-in stays one row in the history. Sessions open during the update go on as `console`.
- A VPN tunnel without a hardware address is in the IP history while it is up, by the name rule that the history uses for the type `vpn`. `veth`, `docker` and `br-` interfaces and link-local addresses stay out. At most 20 tunnel rows are reported.
- The tunnels do not reach the network inventory, the change log, the search for a device by IP address, or the partner API.
- Wake-on-LAN leaves out `vpn` rows of the IP history, for the target and for the relays. All rows of one report have the same time, so a tunnel could stand for a relay and hide its LAN address.
- User Idle and the ticket panel no longer take a disconnected console session for the user while an RDP session is active.
- Both documentation pages say what the agent does now.

**Order of installation:** install the server part before the new agent version is given to devices. An older server can take the new tunnel rows for LAN addresses in Wake-on-LAN.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** one-way (shipped agent binary)

**Blast radius:** session history and IP history of all agents, Wake-on-LAN, and the user shown on the device page and in tickets

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests: session types over an update, a restart, a reboot, a disconnect and a corrected clock; interface lists of Windows, Linux, WSL and macOS machines; Wake-on-LAN with tunnel rows on real Postgres; User Idle and the ticket panel with a disconnected console session
- [x] `go test -race` for the collectors, `go vet` and builds for Windows, macOS and Linux; the API unit and integration tests around Wake-on-LAN; the web tests of both places; `pnpm pre-pr`
- [ ] Manual testing on real machines

Two tests in `agent/internal/heartbeat` fail in the development container with and without this change: `TestPrincipalClaimFromInstalledReceipt` and `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
