# Handoff: Alerts says when nothing is watched

Branch `fix/alerts-say-what-is-watched`, from `origin/fix/shared-parts-joined-26`. No pull request is open.

| Point | State | What |
|---|---|---|
| N2 | fixed now | The Alerts page and the dashboard card say "All clear" only where a monitor looks. Otherwise: "No monitor is watching these devices yet", or "3 of 5 organizations have no monitor", with "Set up monitors". While it is not known, or the read failed, they claim neither. The answer comes from the new `GET /monitor-definitions/coverage`. |
| N12 | fixed now | The strip of recommended monitors stays while an organization in view has none of them in force, and names the first three and a number. The attach dialog can make a policy for all organizations. No new built-in monitor, as decided. |
| N13 | fixed now | The dialog lists inactive policies, marked "inactive"; it says before and after attaching that nothing is watched until the policy is active, with a link. It starts on "new" when there is no policy to choose. |
| N17 | texts fixed now; the mark needs lines in files of others | Both wrong texts are right now. The mark with the button to routing is built and tested in `NotificationChannelList` and `ChannelsSection`, but **does not show until `DeliveryPage.tsx` passes the routing** (lines below). |
| N9 | fixed now, on `/alerts` only | Without the permission there is no button, and the sentence "No devices that you can see yet. Ask an administrator to add one." |

## Deviations

- **Entries outside "Yours".** Three contract tests demand that each new reader is listed: one entry each in `apps/api/src/__tests__/parkedFanout.contract.test.ts`, `apps/api/src/services/featureLinkReaders.contract.test.ts` and `apps/api/src/__tests__/executionMemberReads.contract.test.ts`. The counts of `translationCoverage.test.ts` went up by one for fr-FR and fr-CA ("inactive" is the same word).
- **A new hook file**, `W/monitoring/useMonitorCoverage.ts`: the page, the dashboard card and the strip ask with it.
- **"Set up monitors"** shows only to a person who may change monitors (`alerts:write`). Everybody else reads "Ask an administrator to set up monitors."
- **The mark of a channel** reads "Gets no alerts yet, except from a monitor that names it itself: …". Without the addition it would be false for a monitor that has its own channels. It does not show for a channel that is switched off, for a person limited to some sites, or, on a partner-wide channel, for a person who may not see the rows of every organization.
- **The name of the last routing row** was wrong in pt-BR and tr-TR, also in the older text `newChannelsRequireRouting`. Both use the label of the row now.

What the coverage answer means:

- An organization counts as watched when at least one device that the person sees has a monitor in force. It does not say that every device is watched.
- A live standalone alert rule counts as watching. Alert rules that Breeze keeps for itself do not.
- An organization in which the person sees no device is not in the answer, so it is neither counted nor named in the strip.
- The server looks closely at up to 50 devices of an organization. Where a closer policy switches the monitors off on all of these and there are more, the answer is "not known".
- One organization that is "not known" makes the page claim neither.
- The dashboard card asks again at most every five minutes. The Alerts page asks when its empty list is read.

## Checks

| What | Files | Result |
|---|---|---|
| Web: the folders `alerts`, `dashboard` and `monitoring`, all locale and `lib/__tests__` tests, every test that reads the source from disk, and every test that names a changed part | 449 of 449 | 8250 passed, 1 todo |
| `npx astro check` in `apps/web` | 7013 | 0 errors, 0 warnings |
| API: every contract test, `src/__tests__/*.test.ts`, `routes/monitorDefinitions*`, `services/monitors/` | 305 of 305 | first run 9305 passed, **2 failed**: the source contracts for hidden organizations wanted the shared helper and a list entry. After the fix those two and ten others (12 files) passed; the other 293 files did not run again. |
| API integration: all `monitor*`, `builtInMon*`, `builtInBackup*` | 26 of 26 | 183 passed |
| `pnpm pre-pr` | | 71 passed, 0 failed, 0 skipped (with the type checks of API, web and shared) |

Notes:

- Not run: the integration tests of other areas, the whole API and web unit suites, and anything in a browser.
- The cost of the coverage read at 10,000 devices was not measured.
- The type check of the whole API in one program ran out of memory on this machine. `pre-pr` checks it in parts, as CI does.

## Seen red

- Coverage service: with the site limit, the resolver, the check for disabled monitors, the check for Breeze's own rules, the partner's rules or the admitted devices of a reviewed group taken out, one or two tests fail each time.
- Routes: 5 failed, 88 passed before the change (400 instead of 200, 201 and 403).
- Alerts page and dashboard card: 15 of 19 new tests failed before the change.
- Strip and dialog: 12 of 23 failed before the change. Two tests from the review failed against the dialog before the fix.
- Channels: 3 of 8 failed before the change. The test of the corrected texts in the same file was never seen red, because the texts were already right when it was written.

## Review

One reviewer read the finished difference, one round, and found no gap between customers or sites. Eight points:

- **Fixed:** the channel text that left out a monitor's own channels; the attach dialog kept its choices when opened again and could make a second policy; standalone rules were checked once per device; a suggested name stayed for the wrong target; the two row names; three missing tests.
- **Not changed, "Not attached for":** that text was decided in the brief. See the decisions.
- **Not changed, the Alerts page asking again on a timer:** its empty list is not read again by itself either, so both are equally old.

## To look at in a browser

1. Partner with devices in two organizations, no monitor attached. Open `/alerts` and the dashboard: "No monitor is watching these devices yet" with "Set up monitors".
2. Same data, a monitor attached for one organization only. Both places: "1 of 2 organizations has no monitor". `/alerts/monitors`: the strip reads "Not attached for:" and the other organization.
3. Same data, a monitor in an active policy for all organizations. Both places say "All clear", and the strip is gone if it was a recommended monitor.
4. Partner without devices. `/alerts` with the permission `organizations:write`: button "Add device". Without it: the sentence, no button.
5. Data of 1, network cut for `/monitor-definitions/coverage`. Neither claim; "Retry" works with the keyboard and keeps the focus.
6. `/alerts/monitors`, a monitor for all organizations, "Attach to configuration policy…", "new", "All organizations". Afterwards the policy is assigned to the partner.
7. One active and one inactive policy. The dialog lists the inactive one last with "inactive"; choosing it shows the note and the link; the message after attaching has the link too.
8. Partner without any policy. The dialog starts on "new".
9. Only after the lines for `DeliveryPage.tsx` are in: a channel that no row selects. The mark shows, and "Go to routing" moves the view and the focus to the heading "Routing".
10. Steps 1, 2, 6 and 7 at 375 px and in German. Look for cut texts in the dashboard card and in the dialog's list.

## Decisions for the owner

1. **"Not attached for" or "Not in force for".** A monitor in an inactive policy, or switched off by a closer one, is attached and yet watches nothing; the strip then says "Not attached for" with a reason that is not true. An organization that left these monitors out on purpose also keeps the strip. Recommendation: "Not in force for: …".
2. **A built-in monitor for an offline device.** Not built. Recommendation: add one. It is the first thing that a new customer expects, and the docs already say that nothing fires until you attach one.
3. **Should a standalone alert rule count as watching?** It does now. Recommendation: keep it while such rules still raise alerts.
4. **Should a partner technician be able to add devices?** The button needs `organizations:write`. Recommendation: decide it for the whole product, not for this page.

## Lines for files of others

**`apps/web/src/components/alerts/DeliveryPage.tsx`**: replace `<ChannelsSection {...props} channels={channels.data} />` with

```tsx
<ChannelsSection {...props} channels={channels.data} routing={siteLimit === 'none' && [routing, policies].every(list => list.status === 'success' && !list.refreshFailed) ? { rules: routing.data, policies: policies.data } : undefined} />
```

**`apps/web/src/components/alerts/delivery/RoutingSection.tsx`**, line 132:

```tsx
<section id="delivery-routing" className="space-y-3" data-testid="delivery-routing">
```

The tests of the delivery folder and the type check of `apps/web` passed with both changes in place; they are not on the branch. Without the `id` the button does nothing, so both go in together.

**`apps/web/src/components/monitoring/attachMonitors.ts`**, the type `AttachTo`:

```ts
  | { createPolicyFor: { level: 'partner'; name?: string } | { level: string; targetId: string; name?: string } };
```

Then the `as AttachTo` in `DeployMonitorDialog.tsx` can go.

**`apps/api/src/services/partnerCreate.ts`**, lines 208-209, the comment is out of date:

```ts
    // The built-in monitors of this partner. They are definitions only: nothing
    // is watched until somebody attaches them to a configuration policy.
```

**`apps/docs/src/content/docs/features/monitors.mdx`**, after the paragraph "To attach several monitors at once":

```md
For a monitor of **All organizations** you can also create a configuration policy
for all organizations in this dialog, if you may manage partner-wide policies.
Inactive policies are in the list and marked: a monitor in one watches nothing
until you activate the policy.

While no monitor is in force on the devices you can see, **Alerts** and the
dashboard say "No monitor is watching these devices yet" instead of "All clear".
If that is so for some of your organizations, they say for how many.
```

and in "Built-in monitors":

```md
**Alerts → Monitors** recommends them while an organization in view has none of
them in force, and names the organizations.
```

**`apps/docs/src/content/docs/reference/api.mdx`**, table of `/monitor-definitions`:

```md
| `GET` | `/monitor-definitions/coverage` | For each organization in which you can see a device: `watched` is `yes`, `no` or `unknown`. Optional `orgId`, `siteId`, `monitors=all\|recommended` |
```

**`apps/docs/src/content/docs/features/notifications.mdx`**, in "New channels are opt-in" (only together with the lines for `DeliveryPage.tsx`):

```md
**Alerts → Delivery** marks a channel that no active routing row selects.
```

## Release note

- **Alerts tells you when nothing is watched.** The Alerts page and the dashboard used to say "All clear" also when no monitor was attached. They now say "No monitor is watching these devices yet", or for how many organizations that is so, and lead to the monitors.
- **Recommended monitors stay visible** until every organization with devices has one, and name the organizations without.
- **Attach a monitor for all organizations at once:** the attach dialog can create a configuration policy for all organizations. It also lists inactive policies and says that nothing is watched until they are active.
- **Clearer texts for alert channels:** a new channel delivers alerts only once a routing row selects it, and Breeze now says so.

## Pull request text

**Title:** Say when no monitor is watching instead of "All clear"

**Body:**

Refs #14905

An empty list of alerts said "All clear" also for a customer without a single monitor. The Alerts page and the dashboard now ask whether a monitor is in force, and say so when none is.

- `GET /monitor-definitions/coverage` answers `yes`, `no` or `unknown` for each organization in which the caller sees a device. It follows the caller's organizations and sites, returns no names, and decides with the same resolver as the alert sweep. While the answer is missing, the pages claim neither "All clear" nor "nothing is watched".
- The recommended monitors stay on the Monitors page while an organization in view has none of them, and name it.
- The attach dialog can create a policy for all organizations (`createPolicyFor: { level: 'partner' }`, for people who may manage partner-wide policies). It lists inactive policies with a warning, and starts on "new" when there is none to choose.
- The texts about new alert channels no longer promise alerts that only a routing row brings. `ChannelsSection` can mark a channel that no row selects.
- On `/alerts`, "Add device" shows only to people who may add one.

No migration and no new setting.

**Tests:** new integration tests for the coverage read in the caller's own row-level scope and through the routes, and component tests for each state of the page, the dashboard card, the strip, the dialog and the channels.
