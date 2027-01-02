# Routing rules, signed agreements and findings say what they really hold

Branch `fix/rows-say-what-they-hold`, on top of `fix/shared-parts-joined-38` (`6a25bf4d90`). No pull request is open. No migration.

| Point | Result | Commits |
|---|---|---|
| 1. The form of a routing rule shows the channels that the list does not hold | fixed now | `c6e888e7cd`, `d201e28900` (from the review) |
| 2. `latestPublishedVersion` in the templates list; "Record signed agreement" and "Send for signature" use it | fixed now | `8fa7ed8e58` |
| 3. The remedies and sentences of the remediation window are translated | fixed now | `dcfd7309fb`, `939ddcee90` (a type in its test) |
| 4. Duplicate ids in the lists of actions | fixed now, with one exception (deviation 4) | `1dbcbf8fde` |
| 5. Alert delivery offers readers only what they may do | fixed now, except that the channel list has no View button: that list is another file (lines below) | `6b1a834bb4` |

## Deviations

1. **Points 1 and 3 have two commits each.** For point 3, `astro check` found a loose type in the new test. For point 1, the review found two faults after the first was pushed: the focus went to another channel's box, and the second click of a double click took out the next channel. The branch was not rewritten.
2. **Point 2:** `latestPublishedVersion` does not carry `bodyHtml`, so the answer does not hold the same text twice. The windows do not need it. The published version comes from the query that the list already made; there is no new query and no file content is read.
3. **Point 3:** the confirmation is one whole sentence per action, so the name of the action is no longer in bold inside it. What an action does is unchanged.
4. **Point 4:** the list with the name `actions` keeps its ids `action-N-…`, because `AutomationForm.tsx` puts the focus on a field by them. The duplicates were between the two lists of a monitor (respond and escalate); those are gone. The lines that end the exception are below.
5. **Point 4:** two tests of the monitor editor looked a field up by its old literal id and were adapted: `W/monitoring/MonitorEditor.pickers.test.tsx` and `MonitorEditor.storedChoices.test.tsx`.
6. **Point 5:** `ReadOnlyNote` stands once at the top of the page, not three times. It does not name a permission, so the locked forms have a line of their own that does (`deliveryPage.permissionMissing`, new file `delivery/PermissionMissing.tsx`).
7. **Point 5:** the sections get `mayWrite` and `mayWriteUnknown`. The second is for the time before the permissions are known: no button, note or form is shown then. The other names follow `siteLimited` and `siteLimitUnknown`.
8. **Point 5:** a reader opens a channel by the link in a routing rule or by an address with `#channel=…`. The form then also shows its own Cancel and Save, both off; the X of the window closes it. Both need the lines below.
9. **Point 5:** three test files of the page (`forms`, `records`, `failedRead`) had a person without known permissions and expected every button. That person now has `alerts:write`.

Shorthand: `W/` is `apps/web/src/components/`.

## Checks

| Check | Result |
|---|---|
| Web tests: every one that reads source from disk, all of `alerts`, `agreements`, `sensitiveData`, `automations`, `monitoring`, `billing/quotes`, `lib/api`, `lib/i18n`, `locales`, and `siteLimitPages` | 586 of 587 files, 10313 tests passed, 1 to do, 1 failed: `src/lib/i18n/keyUsage.test.ts`, for `Pax8OrderBuilder.tsx:314`, which is the same on the base branch (line below) |
| `npx astro check` in `apps/web` | 0 errors in 7173 files |
| API tests: `routes/contracts`, and the services of contract templates, agreements, contract documents and `aiToolsContract` | 35 of 35 files, 865 tests passed |
| Integration suite coverage | 1 of 1 file, 5 tests passed |
| Integration tests that name contract templates, real PostgreSQL | 19 of 19 files, 165 tests passed |
| RLS coverage, strict | 1 of 1 file, 117 tests passed |
| `pnpm pre-pr` | 80 passed, 1 failed: `golangci-lint` for the Go agent could not compile for want of the header `pcap.h`. This branch changes nothing in `agent/` |

The API, integration and RLS checks ran before the last three commits, which change only `apps/web`. The web tests ran before the last one, which changes one test file; that file ran again after it (18 tests passed).

One reviewer read points 1 to 4, by reading only, one round: two faults of point 1, both fixed. Point 5 came after that round and was not reviewed by a second reader. Nothing was looked at in a browser.

### Seen red before the fix

- Points 1, 3 and 4: 16 of 68 web tests. Two tests of the routing section were first red for a wrong reason (a search left in the address by an earlier test); after that was corrected, they were red because the box of the unlisted channel was not there.
- Point 2: 2 API tests, 2 tests of the windows, 1 integration test with three templates.
- The two faults from the review: 2 of 10 tests of the routing form.
- Point 5: 19 of 26 tests. The 7 that were green on the old code are those about a person with `alerts:write`, who sees what they saw before.

## To look at in a browser

1. **Routing rule with lost channels.** Data: a rule with three channels, one of them deleted, and one partner-wide channel that the organization's list does not hold. Alerts → Delivery → Edit the rule: the lost ones are ticked, "Deleted channel" is in the warning color. Clear one by mouse, by double click and by the space bar: only that one goes, and the focus is on "Escalate via".
2. **Record signed agreement.** Data: three templates: one published, one published with a later draft, one with a draft only. The first two can be chosen, with the number of the published version; the third cannot.
3. **Send for signature.** Same data: the same two templates, and no request per template in the network panel.
4. **Remediation window.** Data: two findings that can be remedied. In German and Turkish, choose each destructive remedy with one and with two findings, and read the confirmation. Check the line breaks at 375 px.
5. **Monitor with two lists of actions.** Data: a monitor with one respond and one escalate action of the same type. Click each label: its own field gets the focus.
6. **Alert delivery as a reader.** Data: a person with the Viewer role, one channel, one routing rule, one escalation policy. One note at the top; no add, edit, test or delete. Open the rule and the policy by View, and the channel by its link in the rule: every field is locked and the line names `alerts:write`. Check by keyboard that the locked channel form scrolls and that Escape closes it, in light and dark, and at 375 px.
7. **Reload as a reader, with a slow network.** No button appears and goes away again.
8. **Alert delivery as a writer, and as a writer limited to one site.** Both as before; the second keeps the sentence about the sites.

## Decisions for the owner

1. **The text of every version in the templates list.** The list reads the text of every version of every template from the database, also before this change, though it returns only two of them. Recommendation: leave it now, and read only the newest and the newest published version when an organization has many templates.
2. **The View button in the channel list.** Recommendation: take the lines below together with this branch, so that a reader opens a channel as they open a rule.

## Lines for files of others

**`apps/web/src/components/alerts/NotificationChannelList.tsx`** (point 5). With the lines for `ChannelsSection.tsx` after it.

```tsx
// in NotificationChannelListProps, after onEdit
  /** For a person who may read a channel and not change it. */
  onView?: (channel: NotificationChannel) => void;
// in the parameters, after onEdit,
  onView,
// the condition of the row of buttons
                {(onTest || onEdit || onView || onDelete) && <div className="mt-4 flex items-center gap-2 border-t pt-4">
// before {onEdit && <button
                  {onView && <button
                    type="button"
                    onClick={() => onView(channel)}
                    className="flex h-8 items-center rounded-md border px-3 text-xs font-medium hover:bg-muted"
                    aria-label={t('deliveryPage.actions.viewNamed', { name: channel.name })}
                  >
                    {t('common:actions.view')}
                  </button>}
```

`W/alerts/delivery/ChannelsSection.tsx`, at `<NotificationChannelList`:

```tsx
        {...(reading && !siteLimited ? { onView: handleEdit } : {})}
```

**`apps/web/src/components/alerts/NotificationChannelForm.tsx`** (point 5): a locked form needs Close, not Cancel and Save.

```tsx
// in NotificationChannelFormProps
  /** To read only: every field is locked, and there is no Save. */
  readOnly?: boolean;
// in the parameters
  readOnly = false,
// around {lead} and the fields, inside the part that scrolls
      {lead}
      <PermissionFieldset allowed={!readOnly} note={false} className="space-y-6">
        {/* the fields as they are */}
      </PermissionFieldset>
// the footer
          {readOnly ? t('common:actions.close') : t('notificationChannelForm.cancel')}
// and around the button with type="submit"
        {!readOnly && <button type="submit" …>…</button>}
```

`ChannelsSection.tsx` then gives the form `readOnly={reading}` and drops its own `PermissionFieldset`.

**`apps/web/src/components/automations/AutomationForm.tsx`** (point 4), to end the exception:

```tsx
  const actionIds = useId();
// in heldBy
    if (action >= 0) return `${actionIds}-${action}-notification-channel`;
      return `${actionIds}-${incomplete}-script`;
// at <ActionsEditor
        idPrefix={actionIds}
```

`W/automations/ActionsEditor.tsx`: a prop `idPrefix?: string`, and

```tsx
  const fieldId = (index: number, field: string) => `${idPrefix ?? ownId}-${index}-${field}`;
```

**`apps/web/src/components/sensitiveData/constants.ts`** (point 3): `label` is no longer used.

```ts
export const REMEDIATION_ACTIONS = [
  { value: 'encrypt', destructive: true },
  { value: 'quarantine', destructive: true },
  { value: 'secure_delete', destructive: true },
  { value: 'accept_risk', destructive: false },
  { value: 'false_positive', destructive: false },
] as const;
```

**`apps/web/src/components/organizations/Pax8OrderBuilder.tsx:314`**: not of this work. `src/lib/i18n/keyUsage.test.ts` is red for this line, which is the same on the base branch. The line that makes it green:

```tsx
    showToast({ type: 'warning', message: t(/* i18n-dynamic */ stillOpen ? 'pax8.errors.orderChanged' : 'pax8.errors.submitNotKnown') });
```

**`apps/docs/src/content/docs/features/agreements.mdx:72`**: the second half of this sentence is no longer true. Replace "Only a template's published version can be sent, and a template whose newest version is still a draft is not in the list: publish that version first; the request is pinned …" with:

> Only a template's published version can be sent. When a later draft exists, the newest published version is used, and the list shows its number. A template that was never published is not in the list. The request is pinned to that version, so later edits never change what the customer sees.

Same file, under "Record signed agreement", after the first sentence about the dialog:

> A template with a later draft is recorded with its newest published version.

**`apps/docs/src/content/docs/features/notifications.mdx:588`**, at the end of the paragraph:

> The form of the routing row shows such a channel too, ticked; clear its box and save to take it out.

Same file, a new paragraph after it:

> Changing channels, routing rows and escalation policies, and sending a test, needs `alerts:write`. With `alerts:read` only, the page is for reading: the forms open locked and name the missing permission.

## Release note

- The form of a routing rule now also shows channels that were deleted or that the list does not hold, so they can be taken out.
- A template with a newer draft can be used to record a signed agreement; its newest published version is used.
- The remedies for sensitive data findings are shown in your language.
- Alert delivery offers people without permission to change alerts a page for reading, instead of buttons that fail.

## Pull request text

**Title:** fix: routing rules, signed agreements and findings say what they really hold

```markdown
## Summary

- The form of a routing rule shows the channels that the rule holds and the list lacks: deleted, named or unknown. Clearing the box takes the channel out.
- The templates list answers `latestPublishedVersion` beside `latestVersion`. "Record signed agreement" and "Send for signature" use it, so a template with a later draft can be used, without one request per template. An older server without the field works as before.
- The remedies and confirmations for sensitive data findings are translated in all 8 languages.
- The two lists of actions of a monitor no longer share ids, so each label belongs to its own field.
- Alert delivery offers a person without `alerts:write` only what they may do: the forms open locked and name the missing permission. A person with it, and the limit by site, are as before.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way (revert the PR; no migration)

**Blast radius:** alert delivery page, agreement windows, remediation window, monitor editor

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests
- [ ] Manual testing

Web tests of the changed folders and every test that reads source from disk, `astro check`, the API tests of contract templates and agreements, integration tests against real PostgreSQL (one new: three templates, and another organization and partner see no more than before), RLS coverage. Not looked at in a browser.

## Checklist

- [x] No secrets, credentials, or personal data included
- [x] UI: changes the existing pages only. Shared parts: `Drawer`, `ConfirmDialog`, `ReadOnlyNote`, `PermissionFieldset`, `MissingValue`. Adds no hand-written table, overlay, tab strip, search box or formatter.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbusSUv5BTPgit33SE4E
```
