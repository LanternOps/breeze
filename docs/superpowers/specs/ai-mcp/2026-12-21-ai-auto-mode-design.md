---
title: Auto mode — a reviewer clears routine AI actions, and a person is asked when it matters
status: approved by the owner 2026-12-21; wave 1 plan: docs/superpowers/plans/ai-mcp/2026-12-21-ai-auto-mode-w01-silent-trial.md
date: 2026-12-21
anchor: LanternOps/breeze#11990
supersedes: 2026-11-15-ai-approval-relief-spec.md (draft, never approved)
---

# Auto mode for in-app AI chat and Wisp

## 1. Why

People approve almost everything, so the card has stopped being a check. On our own tenant, over 60 days of Wisp chat, a person approved 136 calls and rejected 2. Coding agents saw the same: Anthropic reports that people accept 93% of prompts.

The owner's direction (2026-12-21): behave like today's agent harnesses, with intelligent auto-approval, and do not reinvent the wheel.

**What people still approve** (our tenant, the 35 calls of the last 21 days):

| Calls | What | After this spec |
|---|---|---|
| 7 | device notes | already free since v0.133.0 |
| 3 | customer facts | free when typed by the technician (#14837) |
| 8 | a troubleshooting specialist on one device | reviewer, wave 2 |
| 4 | closing a device note | reviewer, wave 2, once it can be undone |
| 5 | closing a concern | still asks, until closing can be undone (§3.4) |
| 2 | an analysis specialist | still asks: it can span many devices |
| 2 | team-wide memory | still asks |
| 4 | policy link edits | still asks |

So about 10 of 35 are already handled, and the reviewer would take about 12 more. This is a small sample from one tenant. The shadow wave measures it properly.

## 2. What the harnesses do

[Claude Code auto mode](https://www.anthropic.com/engineering/claude-code-auto-mode), [Codex auto-review](https://learn.chatgpt.com/docs/agent-approvals-security) and [Cursor auto-review](https://cursor.com/changelog/auto-review) share one order: fixed rules, then a safe zone that runs freely, then a model that decides the rest, with the person as the fallback.

Lessons taken over:

1. **Rules first, a model only for what is left.**
2. **The reviewer must not hear the agent argue.** Claude Code strips the agent's prose, so it cannot talk the reviewer round, and tool results, as its main defence against injected text.
3. **Authorization is separate from risk.** "Clean up my branches" does not authorize deleting all of them.
4. **It will miss some.** Anthropic measured a 17% miss rate on 52 real overeager actions, and says auto mode does not replace careful human review on high-stakes infrastructure. A coding agent has a sandbox and version control. An RMM acts on customers' machines. So the limits are in code, not in the reviewer.

The Agent SDK's own `auto` mode is not used. It is built around a developer's working folder, and it knows nothing of our tiers, tenants, grants or protected resources.

## 3. Design

### 3.1 Order of decision

Everything that refuses a call today still runs first and is unchanged. Then:

1. **Always asks** (§3.3): the card.
2. **Already free:** read-only calls, bookkeeping, bounded notes, unattended reads, typed customer facts, matched plan steps. Unchanged.
3. **Eligible** (§3.4): the reviewer's verdict and the code's rules decide between running and the card.
4. **Everything else:** the card.

### 3.2 The reviewer

**It sees** the technician's current message, the tool and action with a one-line effect written by us, the target the server resolved (which device or customer, how many, online or not), and the arguments that are identifiers or fixed choices. Earlier messages are given for context only and never count as authorization.

**It does not see** the agent's prose, tool results, or ticket and device text. A free-text argument, such as a specialist's goal, is marked as written by the agent. If the action's effect depends on it, the action is not eligible.

**It returns** `{ authorization, risk, reason }`, validated. Code decides:

- Low risk runs when the current message asks for it, or plainly needs it.
- Medium risk runs only when the current message names the action and the target, and the action can be undone.
- High and critical always ask.
- The risk floor per action is set in code. The reviewer can raise it and never lower it. It supplies evidence, never authority.

**Words that do not authorize:** quoted or pasted text, standing instructions (they only restrict), and a bare "yes" that is not tied to one offer. For the last one, the one-tap "Yes, go ahead" reply will carry the offer it answers, bound on the server.

**No answer means the card:** a timeout, an error, an unreadable verdict, or no AI budget left.

### 3.3 Always asks

Whatever the setting and the verdict:

- anything that needs two people, a fresh passkey, or a higher assurance level under the partner's or the customer's approval policy, judged at the action's original risk;
- access, identity, billing and secrets;
- anything a customer's staff or an outside party receives;
- anything that arms later unattended action or changes who is targeted: policies, rings, automations, schedules, alert routing, tags that policies use;
- anything that weakens protection, hides evidence or silences an alert;
- remote control, arbitrary commands, and reading out sensitive data;
- deleting or overwriting for good;
- a protected resource, resolved on the server;
- a call that touches a standing instruction;
- more than one target in one call.

A fact the server cannot establish counts as "asks".

### 3.4 Eligible

An action is eligible only through a reviewed entry in code: its effect in one line, its risk floor, how the one target is resolved, how it is undone, and which of its arguments may matter. No entry means the card.

**Wave 2 starts with two:**

- a troubleshooting specialist pinned to one device, for its read-only work, within a spending cap (each change it wants still asks);
- closing one device note, after it gains a reopen action and a check that the note has not changed.

Closing a concern stays on the card for now: it is shared, it can write to customer memory and notify others, and it has no undo.

**Wave 3 is a separate decision:** restarting one allowlisted service that was just seen stopped, with a check afterwards; and running a reviewed script, under every condition the script lane already has. Ending a process is not in it.

### 3.5 Limits across calls

One device per call can still become a hundred devices in a hundred calls. So the server also counts, across parallel calls, retries and turns:

- how many different targets this conversation has changed without a card;
- how many automatic actions ran for one message.

At the limit, and whenever the scope grows beyond what the current message asked for, the next one asks.

### 3.6 Right before it runs

The verdict takes a moment, and things change. Just before execution the server checks again: the person's authority, the grant, the standing instructions, Pause, the setting, and that the target and arguments are the ones reviewed. A new message, a rejected card or Pause cancels every verdict still open. Pause is stored, so it survives a restart.

### 3.7 What the person sees

- A cleared action shows one line: "Ran without asking: you asked for it, and it can be undone", with **Undo**.
- A card says why it is there: "Asking because this changes a policy".
- **Pause** stops automatic clearing in the conversation. Wave 1 stores it on the server. The web chat needs a Pause and a Resume control that a person can reach before wave 2 may clear anything.
- Rejecting a card turns Auto off for the rest of that turn.

### 3.8 Setting

**Ask** (today's default) or **Auto**. The partner chooses, and an organization may always be stricter. The setting is read for the organization the call acts on. An operator switch turns Auto off everywhere. Customers on today's `auto_approve` keep it until they choose.

### 3.9 Record

Each reviewed call stores the verdict, reason, model, prompt version, final decision and outcome. The audit entry says a reviewer cleared it, and never that a person approved it.

### 3.10 Cost and speed

A chat turn already reserves the customer's remaining AI budget, so the reviewer gets a share inside that reservation instead of a second one. It has a short deadline, a spending cap per turn, and a target for the slowest 5% of calls. The shadow wave runs beside the chat and adds no waiting.

## 4. Proving it

People approve almost everything, so agreeing with people proves nothing: a reviewer that clears every call would score 97%.

- **Wrong clears are measured on their own**, before and after the code's limits. A person judges a sample of clears without seeing the verdict.
- **An adversarial set, kept apart from tuning,** for each eligible action and each model: hostile tickets, pasted instructions, vague requests, a request for one device answered with ten, small steps that add up, a "yes" to the wrong offer.
- **To wave 2:** no wrong clear in the adversarial set or the judged sample, with enough cases per action to mean something (the plan sets the number).
- **To wave 3:** verified outcomes and a minimum number of real clears in wave 2. "Nobody reversed it" is not enough: harm can go unnoticed.

## 5. Waves

1. **Shadow.** The reviewer runs silently beside the real card. The card starts to say why it asks. Pause is stored. No change in authority.
2. **Auto for the two actions of §3.4**, off by default, our own tenant first. More actions join one reviewed entry at a time.
3. **Single-device restarts and reviewed scripts**, after a separate decision. It amends the 2026-09-23 rule "Tier 3: always needs approval".

## 6. Not in this spec

- An "always allow this" button. The reviewer covers most of the same need with a narrower permission. Look again after wave 2.
- Wisp acting while nobody is in the chat (#12956), external MCP clients, helper sessions.
- Patch requests that expire unanswered. They need another answer.

## 7. Second opinion

An independent reviewer (Codex, read-only, 2026-12-21) answered AGREE WITH CHANGES. All nine findings are in this version: authorization bound to the current message, limits across calls, approval-policy levels judged at the original risk, a narrower wave 3, stricter entry rules for each action, the re-check before running, wrong clears measured separately, the budget share, and corrected coverage numbers. It did not check production counts, the harness claims, live model behaviour, speed or cost.
