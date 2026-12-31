# Web terminal as the signed-in user

Issue: #3541 (also requested in #5875). Status: design, for review. Code waits for 1.0.

## Problem

The web terminal runs as the agent: SYSTEM on Windows. Technicians need a shell that sees what the user sees (mapped drives, HKCU, per-user apps).

## Scope

Windows first. macOS and Linux are a later design; until then the server refuses the choice for them. Several terminals at once (#5875) is separate.

## Requirements

- A Remote Access policy setting, off by default.
- The user sees a notice naming who opened the terminal. No notice, no terminal. No consent prompt in this version.
- The shell has the user's normal rights, also when the user is a local administrator.
- Only a person in the web app can choose the user. AI and API callers start terminals as they do today.
- The server refuses the choice for agents that do not support it.

## Design

### Policy
`terminalRunAsUser: boolean` (default `false`) in the `remote_access` settings. It needs `remoteTools` to be allowed too. In a restrict-only row it may turn the feature off, never on.

### Agent capability
New `terminalRunAsUserProtocolVersion` in `securityCapabilities`, reported on every heartbeat so a downgraded agent reports 0 again. Stored on `devices`.

### API
`POST /remote/sessions` takes an optional `runAs: { windowsSessionId }` for `type: terminal`. Omitted means SYSTEM, as today. With `runAs`, the server requires all of:

1. `isInteractiveUserSession(auth)`
2. the policy setting is on
3. the device is Windows and reports the capability
4. the caller passes the existing terminal permission checks

The choice is stored on the remote session. The terminal WebSocket checks 2 and 3 again before sending `terminal_start`. No AI tool or flow gets a `runAs` parameter.

Open point: check 1 tells an interactive login from an API key or OAuth grant. It cannot tell the web app from a script that signs in as a person. Is that enough?

### Web
The terminal offers "SYSTEM" (default) or a signed-in user. With several users signed in, the technician picks one. The terminal header shows the account the agent reports.

### Agent
`terminal_start` carries `runAs`. In order:

1. Get the token with `sessionbroker.AcquireInteractiveUserToken` for that Windows session. It never returns SYSTEM.
2. Make sure the token is not elevated. If it is elevated and has a linked limited token, use that one. If there is none (for example UAC is off), refuse.
3. Show the notice and wait for the result.
4. Start the ConPTY shell with `CreateProcessAsUser`, the user's environment block and profile directory.
5. Return the account name in the start result.

Any failure ends the start with an error. There is no fallback to SYSTEM.

### Notice
The body names the technician, following the policy's `technicianIdentityLevel`. It is shown regardless of `sessionPromptMode`.

The existing session notice is fire-and-forget (`SendNotification`), so it cannot gate a start. This needs a request that waits for `notify_result` and requires `delivered: true`, with the dialog fallback on. No helper in that session, or a timeout, means no terminal.

Open point: a delivered toast can still be hidden by Do Not Disturb. Is `delivered` enough, or should this notice always be a window on screen?

### While the terminal is open

| Event | Result |
|---|---|
| Lock / unlock | stays open |
| Sign-out | closed |
| Switch to another user, or disconnect of that session | closed |

A lock is still the same person's session. The other two mean the person at the computer may have changed.

Session-change events can be dropped when the agent's channel is full, so the agent also checks the session's state periodically. Closing ends the shell and its child processes (job object).

### Audit
Record the technician, device, Windows account and session ID, start, end, and end reason (including sign-out and user switch). Refused starts are recorded with the reason.

## Tests

- API: each refusal above; a request without `runAs` behaves as today.
- Agent: elevated token handling, notice failure, no user signed in, each session event.
- Real Windows machine: standard user, local admin, two signed-in users, lock, sign-out, switch, mapped drive visible.
