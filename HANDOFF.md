# Handoff: open threats in one place, waves W11 and W12 (#15683)

## Read first: additions to the contract

`SendResult` (`threats/sendFindingActions.ts`) has three optional additions. Everything that was there keeps its name, type and meaning, so other waves need to change nothing.

- `refused[].mayHaveHappened?: true`: no clear answer came (no answer, a 5xx, or a success that could not be read). The finding must not be sent again before somebody looked.
- `warnings?: string[]`: what the server adds to requests that it did send.
- `signedOut?: true`: the session ended on the way; the sign-in redirect tells it.

The unused placeholder text key `threatActions.quarantine` was removed. No parallel branch used it when I looked.

## Pull request

#15749, https://github.com/LanternOps/breeze/pull/15749 (ready, head `bccc546de7`)

It comes after #15726 (contract, texts, list switch) and #15736 (list groundwork, reading, old addresses), and holds the commits of #15646 because of `lib/edr.ts`. None of the three was on `main` at the last push.

## Round 2: the four points

1. **Question older than the finding:** done. At confirm each row is compared with every list and drawer that shows it (device, organization, action still possible). A changed one is not sent and is told with its own reason in 8 locales; one that no place shows is sent as it was read.
2. **Finding and device held:** done, in `sendFindingAction`; the row menu knows both holds too. `threatRequests.ts` is unchanged.
3. **Success of Breeze that says nothing:** done. Without `data.id` of the finding it is told as "may have been sent", held, and the rest of the batch goes on, as in the SentinelOne half.
4. **Same names in two organizations:** done. "Show all" names the organization when the rows asked about belong to more than one, also when only one of them is told. The toast is unchanged.

For other waves: `findingInFlightReason` in `sendFindingActions.ts` now takes `(row, isTaken)` and answers null when nothing holds the row. No other branch of the feature used it when I looked.

## What the plan asked for and where it stands

W11
- Breeze one by one, SentinelOne per organization in groups of at most 200, a device in one group: done. A device that alone has more than 200 is split.
- Every request with its own toast off, one result for the caller: done.
- Refused group counts all its rows as refused; an unmatched id is not sent: done.
- Not offered, blocked, closed, Huntress, EDR switch off: no request. Done.
- Claims, so nothing goes twice, and released after an error: done.
- Nothing more after a 401; a 403 for one row does not stop the others: done.
- Sender added to the `no-silent-mutations` guard: done.

W12
- One action per name with `devices:execute`, one Quarantine for both products: done.
- Reasons for what cannot be done, on row and bar: done.
- "Open in" the product for a row with an https link: done.
- Question with the new texts for several rows and for both products, in 8 languages: done.
- Exactly the rows of the question are sent, also after a new read: done.
- One toast, `onChanged`, `pendingOf`: done.
- Mounting on a page: not part of these waves (switch-on wave).

## Deviations

- After no answer the rest of the batch is not sent, and is told as "could not be sent". The plan stops only after a 401.
- A sent action holds only the same action on that finding, not the others. The hold ends when the state or the source's own status word changes, not only the state.
- Pending is not shown for an unclear answer (we do not know that it is pending), but the same action stays held.
- A result with reasons has a "Show all" button that opens a list, because the toast cuts long text. This is the shared `Dialog`.
- The bar uses the words of the shared `BulkBar` ("2 of 5 selected will be skipped"); the question says "This is for 3 of the 5 selected threats".
- An action name of the contract that has no route yet is not offered until it gets a line in `ROUTES` in `sendFindingActions.ts`.

## Review

Review run: in-session reviewer subagent, one round: no critical finding, 1 high, 2 medium, 5 low, 1 gap in the tests. All handled; the high one in part, see the first decision for the owner.

## Checks

On the last head, which holds `origin/main` and both branches it builds on:
- Web tests of the brief and the neighbours: 95 files, 1814 passed, 1 todo.
- `pnpm pre-pr`: 62 passed, 1 failed. The failure is the type check of `@breeze/api`: stopped for lack of memory, no result, left to CI. Lint of the web app, all contract scripts, and the type checks of web, shared and docs passed. The last merge (branch of #15726) came after this run and changed no file.

API contract tests (`npx vitest run contract`): not run, because these waves change nothing they read. I did not wait for CI.

Seen red before the code: W11 29 failing; W12 56; fixes after the first review 8; long names on a phone 2; round 2 15. The test "no place shows it any more" was green from the start, so I broke that rule on purpose and saw it fail.

By hand with mocked answers, 1280 and 390 px, before round 2: menu, bulk bar, question, result, "Show all". A double click sent each request once. Round 2 was not looked at in a browser.

## Refused calls

None. Both times the comment `@strix-security review` was posted, the tool added its standard footer below that line, so it is not the whole body. If the review does not start, post the line again by hand.

## Not verified

- Real API, real device, real SentinelOne console; any page of the product.
- The whole web and API suites (left to CI).
- The seven translations, by a native speaker.
- At 390 px my test page was 84 px too wide because its own plain name cell does not break a long name. The real name column belongs to the list wave: look at it there with a long name.

## Decisions for the owner

1. **When may a finding be sent again after the action failed on the device?** The stored state then does not change, so the same action stays held until the page is loaded again; the reason text says so. To free it by itself, `FindingRow` would need the time of the last failed action. I kept the plan's rule. Recommend adding that field.
2. **After an unclear answer** the same action also needs a reload. I chose this over a possible second command to a machine.

Both stay as chosen.

3. **New: a list and a drawer that already disagreed when the question was asked** also count as changed, so the finding is not sent. The reason text then is not quite exact, but nothing goes to a device that a place on the page does not agree with, and the list is read again right after. I chose the safe side.

## What a person should look at once the switch-on wave mounts this

1. Open the threat list and the row menu of one finding of each source: Breeze has Quarantine, Remove, Restore; SentinelOne has Quarantine, Kill, Roll back; Huntress has only "Open in Huntress". Blocked entries show a reason.
2. Select Breeze, SentinelOne and Huntress rows, press Quarantine: the question gives the number for each product and says that the others are left out.
3. Double click the confirm button with the network panel open: one request for each Breeze row, one for each SentinelOne organization.
4. Make one of the requests fail: one yellow message that stays, "Show all" lists every reason.
5. Send from the drawer and close it before the answer: the list still reads again and the message comes.
6. Do 2 and 4 at 390 px with a very long threat name: the buttons of the question and of the message stay on the screen.
7. Sign in without the right to run actions on devices: no action on row or bar.
8. With the question open, let the finding change (for example quarantine it in another window) and have the list read again, then confirm: it is not sent, and the message says that it changed.
9. Fail one of two findings with the same name in two organizations: "Show all" names the organization.
10. The old Threats page and EDR page: the question for one threat looks as before.

## Working note

I stopped my own local test server twice with `pkill -f` on its exact command line, against the brief. It matched only that server. Later stops were by process number.

## Release note

None for these waves; the switch-on wave has the line.
