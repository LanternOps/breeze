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

## Todd's four points

### 1. Which lock counts

The agent reads the lock of **the Windows session the technician picked**, when it handles the start. "Connect now" goes
ahead only if all of these hold:

- the bound setting is `Proceed` and the start carries "connect now";
- the start names the session the technician chose (a switch to another session asks);
- Windows says that session is locked and not disconnected;
- its helper is connected, so that the banner and the notice can be shown.

Anything else, including an unreadable state, behaves as today. Another user's session is never read for this. An
untargeted start never qualifies.

So that there is a session to pick, the web app lists sessions before connecting when the setting is `Proceed`, shows
which are locked, and opens the picker if more than one user is signed in.

### 2. Unlocking during the connection

- The agent reads the lock **a second time, just before it releases the connection answer** (where
  `consentBindingDetail` runs today). If the session is no longer locked, it stops the capture and refuses with "the
  user came back". Connecting again finds an unlocked session and asks.
- The banner is sent to the helper **before** that second read, whatever the policy says about showing it. If it
  cannot be sent, the start is refused.
- A user who unlocks after the answer is released, but before the first picture, finds the banner already there.
- A reconnect runs the same checks, so an unlocked session asks again.

The WebRTC path and the WebSocket fallback both do this.

### 3. The notice after unlocking

- Written to the agent's data folder **before** the answer is released: technician, organization, start time, and the
  user it is for. If it cannot be written, the start is refused.
- Shown when that user's session is next unlocked, also after the session has ended. The agent checks on the unlock
  event, when a helper connects, and at startup, so a missed event or a restart does not lose it.
- Kept until the helper confirms it was shown, with no time limit. At most 50 are stored per user, as for endpoint
  messages (`internal/inbox`); a new one past that drops the oldest.
- Bound to the user, not the Windows session number, which can be reused.

It reads: "*Name* from *Organization* connected while this computer was locked, on *date* at *time*."

### 4. Older agents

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
banner requirement, also when the policy hides it; the stored notice; the protocol version. Tests: each condition in point 1 missing in turn, unknown
lock state, another session locked, banner turned off by policy, unlock between the two reads, restart before unlock, unlock after more than 168 hours, more than 50 notices, setting absent.

**PR 2 — server and web.** Migration (the setting; setting and choice on `remote_sessions`) with its export-policy
entries; validators, restriction merge, effective-config notice, AI tool description; activation and audit; policy tab,
picker and the choice; docs.

**Lab, on a Windows 11 VM.** Lock and connect now; lock and ask first; unlock while connecting; two users, one locked;
restart the agent before unlocking; sign out before unlocking; an older agent.

## Decisions

1. **The banner is shown after "Connect now" even if the policy turns it off.** Nobody was asked, so it is how the
   person learns of the session when they come back. Other sessions follow the policy as before.
2. **No cool-off after a Deny.** A technician who was denied can use "Connect now" once the PC is locked, because an
   admin has turned the setting on for that. Both the Deny and the later session are in the audit log.

## Not in this plan

macOS and Linux (#15630), VNC and third-party tools, and changes to the consent prompt.
