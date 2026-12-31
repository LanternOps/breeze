---
name: evidence-discipline
description: Use when writing a code review, a bug/issue report, a PR body, a postmortem, an error message, or a test control — anything where a reader will act on your claim. Enforces labelling claims verified/inferred/not-checked, proving a control's mutation landed before trusting a red, and never asserting a cause you have not established. Triggers on "review this PR", "file an issue", "write it up", "is this a real bug", "add a regression test", "why did this fail", and on writing any user-facing error string.
---

# Evidence discipline

Back-and-forth is rarely caused by a wrong conclusion. It is caused by **a confident
sentence that turns out to be an inference**. The reader cannot tell which claims were
checked, so they re-derive all of them or trust all of them — both are expensive, and the
second is how a plausible-but-wrong finding ships.

Five rules. They cost a few words each and remove a round trip.

## 1. Label every claim: verified / inferred / not-checked

State which is which, inline or as a closing block. The point is not humility, it is
routing: it tells the reader exactly where to spend their attention.

```
**Verified:** X at file:line; the CI job sets Y (workflow:1782); all four shards green.
**Inferred:** the 302 comes from the Access policy — consistent with every symptom, not proven.
**Not checked:** GitHub-side ref history; I only have this clone's reflog.
```

Never let silence imply coverage. "The test pins the recheck, **not the lock**" and
"I exported this function to stage the race" are the sentences that make a reviewer's job
cheap — and they are the ones that generate the correct follow-up issue instead of a
false sense of done.

## 2. Argue against your own first instinct, in writing

When you reach for the obvious fix, write one paragraph attacking it before you adopt it.
If it survives, you have a rationale for the PR body. If it does not, you just avoided
shipping the wrong thing.

The obvious fix is disproportionately wrong when the thing you are fixing is a **safety
net** — the shortcut usually works by weakening exactly the property the net exists for.

## 3. A control must be proven to have landed

A red test proves nothing until you have confirmed the mutation hit the line you aimed at.
A control that silently modified nothing looks identical to a passing suite.

- Assert the mutation applied (`assert new != old`) before running.
- Confirm the failing test is the one you *expected* to fail, by name.
- Distrust a control that reds a differently-named case than the branch you mutated.

Corollary: a test that cannot fail and a control that cannot fail are the same defect.
Break the fix, watch the intended case go red, restore, re-run clean — and report the
observed result of each, not "controls pass".

## 4. Never assert a cause you have not established

**This applies to shipped error messages, not just prose.** An error must report what it
*observed*, then enumerate the causes that produce it. Naming one cause sends every reader
down that path, including the ones for whom it is wrong.

Bad — the observation and the guess are one sentence:
```
main can no longer reach v0.107.1 — main was probably force-pushed.
ScreenCaptureKit timed out — process may lack Screen Recording permission
  (check System Settings > Privacy > Screen Recording).
```

Good — observation, then causes, then what distinguishes them:
```
Observed: git merge-base --is-ancestor v0.107.1 origin/main is false.
Two causes produce this. Distinguish them before acting:
  1. main was force-pushed in a way that severed parent links.
  2. the tag was cut from a branch not merged into main (a hotfix release).
```

Also watch for **one error code meaning two things**. If two conditions with opposite
remediations return the same code, the message cannot be honest no matter how it is
worded. Split the code.

## 5. Control the measurement, not just the thing

When you measure against a live system, run a probe whose result you already know. A
deliberately bogus path returning the same status is what turns "I saw a 302" into "the
proxy is intercepting, this never reached the app."

## Scope deliberately, and say so

"Scoped to the parts that can take the fleet offline, not all 80 files" is a better review
than a thin pass over everything — but only because it says so. Unstated scope reads as
full coverage.

## Correct yourself in the same message

If you overstated, retract it before someone else finds it — especially when the
correction *narrows* your own finding. It costs nothing and it is the reason the rest of
your claims get trusted.

## Anti-pattern

Do not turn this into longer write-ups. The labels are a few words. If the block grows
past a few lines, the work was under-verified, not the report under-written.
