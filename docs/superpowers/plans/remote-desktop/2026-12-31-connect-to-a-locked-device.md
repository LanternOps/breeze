---
tracking_issue: 15628
related: "#15618 (banner and wallpaper, lands first), #15630 (macOS and Linux)"
status: Draft for review
timing: "Code after 1.0, from main after #15618"
---

# Connect to a Locked Windows Device — Plan

**Goal.** A policy can let a technician connect to a Windows session that is locked, without waiting for consent. It is
off by default. Unlocked sessions keep asking.

**Written against.** `main` at `f599f37d7`. Lines drift: find each symbol again before editing.

## What happens today

**Verified** means read in the code. **Not checked** is for the task to confirm.

1. **Verified:** on a locked PC the prompt runs out unseen. `decideConsent` treats that as "could not be shown", finds
   someone signed in, and refuses with `helper_unreachable`, also under "Proceed" (`heartbeat/consent.go`).
2. **Verified:** the agent can already read one session's lock state from Windows, with "unknown" as its own answer
   (`sessionbroker.SessionLockState`, `WTSSessionInfoEx`).
3. **Verified:** the session picker opens only on on-demand (RDS) hosts, and its rows do not say whether a session is
   locked (`ConnectDesktopButton.tsx`, `SessionInfoItem`).
4. **Verified:** the picked Windows session reaches the server with the connection offer, after the Breeze session row
   already exists (`targetSessionId` in the viewer deep link).
5. **Not checked:** whether switching Windows sessions inside the viewer runs the consent gate again.
6. **Not checked:** that the banner drawn while the PC is locked is on screen right after unlocking.

## The setting

**When the device is locked:** `Block` (default) or `Proceed`. It is shown with consent mode, in the Remote Access
policy, next to "When consent can't be asked", and is independent of it.

- Home: the Remote Access feature of a configuration policy. Level and resolver: as the other fields there. Places the
  concept is configured: 0 before, 1 after.
- Where policies are combined as restrictions, `Block` wins (`remoteAccessRestriction.ts`).
- The value that applies is bound to each start, as `desktop_consent_unavailable_behavior` is.

With `Proceed`, and the picked session confirmed locked, the technician chooses **Connect now** or **Ask first**.
**Ask first is the default** and is today's behavior. Anything that sends no choice (an older web app, the AI tools)
asks.

## How it works

### 1. Which lock counts

The agent reads the lock of **the Windows session the technician picked**, when it handles the start. "Connect now" goes
ahead only if all of these hold:

- the bound setting is `Proceed` and the start carries "connect now";
- the start names the session the technician chose (a switch to another session asks);
- Windows says that session is locked and not disconnected;
- where the policy shows the banner, its helper is connected, so that the banner can be sent.

Anything else, including an unreadable state, behaves as today. Another user's session is never read for this. An
untargeted start never qualifies.

So that there is a session to pick, the web app lists sessions before connecting when the setting is `Proceed`, shows
which are locked, and opens the picker if more than one user is signed in.

### 2. Unlocking during the connection

- The agent reads the lock **a second time, just before it releases the connection answer** (where
  `consentBindingDetail` runs today). If the session is no longer locked, it stops the capture and refuses with "the
  user came back". Connecting again finds an unlocked session and asks.
- The banner follows the policy, as in any other session. Where the policy shows it, it is sent to the helper
  **before** that second read, and the start is refused if it cannot be sent. A user who unlocks after the answer is
  released, but before the first picture, then finds the banner already there.
- A reconnect runs the same checks, so an unlocked session asks again.

The WebRTC path and the WebSocket fallback both do this.

### 3. Older agents

They do not read the new field and keep refusing. The server also protects itself:

- A new reason, `device_locked`, activates a start **only** if that start was bound to `Proceed` with "connect now".
  It is not added to the reasons that "When consent can't be asked" permits.
- Agents that support it report a higher consent protocol version. The web app offers "Connect now" only for those,
  and otherwise says the agent needs an update. Every reader of that version is checked, as it is limited to 0–2 today.

## Audit

`session_consent_bypassed` with reason `device_locked`, the Windows session and the policy value. It is never recorded
as a grant. A refusal because the user came back records its own detail.

An explicit Deny still blocks: a prompt that was shown and answered is never overridden.

## Work

Two pull requests, agent first so that the server never offers what no agent can do. Failing test first in each.

**PR 1 — agent.** Locked rows in `list_sessions`; parse the setting and choice; the gate and both lock reads; the
banner requirement where the policy shows it; the protocol version. Tests: each condition in point 1 missing in turn, unknown
lock state, another session locked, banner turned off by policy, banner on but not sendable, unlock between the two reads, setting absent.

**PR 2 — server and web.** Migration (the setting; setting and choice on `remote_sessions`) with its export-policy
entries; validators, restriction merge, effective-config notice, AI tool description; activation and audit; policy tab,
picker and the choice; docs.

**Lab, on a Windows 11 VM.** Lock and connect now; lock and ask first; unlock while connecting; two users, one locked;
banner on and off; an older agent.

## Decisions

1. **The banner follows the policy**, after "Connect now" as in any other session. Where it is shown and cannot be
   sent, the start is refused.
2. **No cool-off after a Deny.** A technician who was denied can use "Connect now" once the PC is locked, because an
   admin has turned the setting on for that. Both the Deny and the later session are in the audit log.
3. **No notice after unlocking**, and nothing is stored for one. An admin turns "Connect now" on deliberately, and the
   audit log records every session.

## Not in this plan

macOS and Linux (#15630), VNC and third-party tools, and changes to the consent prompt.
