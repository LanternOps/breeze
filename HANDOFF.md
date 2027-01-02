## State
Working: points 1 to 5 are committed on `fix/one-way-for-lost-answers`; next 6, 7, 8, then the full checks and a review.

## Before: what each set handled (at `2fed5f93e3`)
| Case | tickets (core) | other pages (`useLostAnswer`) | policies |
|---|---|---|---|
| lost at once (before the server) | two looks, 3 s apart; then the caller says it | two looks; "not in the list yet" stays in the form | one look; "was not created / not saved" |
| late answer of a check after the form is gone | ignored (`gone`) | ignored | ignored (null) |
| offline / the check fails | `unread`; again when online, on return, by Retry; no timer | the same, and every 15 s; quiet | online, return, Retry; no timer; each repeat changes the notice |
| window in the background | online reads; no timer | nothing is read until it is visible | online reads; no timer |
| signed out | the check ends, nobody hears of it | goes on; the closing message with the name can show after sign-out | goes on |
| refused read (403, 404) | ends; button free, "not known" stays | read as "could not be read": repeated for ever, button held for ever | every 4xx ends it, also 429 |
| closed while not known | caller decides (`gone`) | says so once, list read again | page reads the policy again; the header offers the check |
| second press while checking | caller holds the button | held with the reason | held with the reason |
| second press after "not there" | sends at once (a reply looks first) | looks once more, then sends | create: looks once more; feature: reads first; details: sends the same values |
| two lost answers | a reply: both; else the last | all are looked for | one |
| a colleague's entry | ids known before the press, same content | `createdBy`, same content | `createdBy`, owner, no feature yet |
| slack for the clock | 2 s | 30 s | 2 s |
| text changed after "not there" | not handled | **lost when the first entry is found** | fields locked; a changed create is not compared |
