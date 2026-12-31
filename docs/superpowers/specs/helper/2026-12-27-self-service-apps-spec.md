---
title: Self-service apps in Breeze Assist
status: Approved 2026-12-28. OD-1 to OD-5 are settled as recommended
date: 2026-12-27
issues: "#15484 (this spec)"
related: "#10276 (Intune side), #13121 (self-service scripts), #8835 (primary user), #8485, #12587, #12648"
timing: "Code after 1.0"
---

# Self-service apps in Breeze Assist

**Verified** means the author read the code at `origin/main` `22c72fac04`. Nothing was run. Paths under
`services/`, `routes/`, `middleware/`, `jobs/` and `db/` are in `apps/api/src/`.

## 1. Problem

A person who needs an ordinary app has to open a ticket and wait for a remote install, even when the
MSP is happy for everyone to have it. #10276 describes this and gives the Intune answer. This spec is
the answer for devices that Intune does not manage.

**The answer in short.** A technician publishes a Software Library item. Breeze Assist shows a person
the apps published for the device they are sitting at. They ask for one. It installs after a technician
approves it, or right away, as the publication says. The install is an ordinary Breeze deployment to
that one device.

### Goals

- A person gets a published app on their own device without a ticket.
- What can be installed, and where, is decided by a technician beforehand.
- Every request has an answer the person can see. None is lost silently.
- Scripts (#13121) can use the same publishing, request and approval rules later.

### Non-goals for the first version

- The customer portal (follow-up, depends on #8835).
- Assist's AI chat offering or requesting apps (follow-up).
- Uninstalling from Assist, required installs, and choosing another device.
- Running scripts. Section 9 only makes sure they fit.

### This would be a failure even if it worked

- A person at one device causes an install on another.
- Something installs that no technician published, or that differs from what the technician approved.
- A person sees who else asked for what on a shared device.

## 2. What exists

All verified.

| Piece | What it gives us | What is missing |
|---|---|---|
| Software Library (`db/schema/software.ts`) | Items owned by an organization or a partner, versions, winget and Homebrew methods | Nothing marks an item as offered to end users |
| `createSoftwareDeployment` (`services/softwareDeployment.ts:1333`) | Already makes single-device installs with no user as creator, for software policies | It checks no permission, no software policy and no duplicate: the caller owns that. `created_by` references `users`, so it cannot hold the person who asked |
| Assist identity (`middleware/helperAuth.ts`, `services/helperPrincipalTokens.ts`) | A token per OS account and device. The agent vouches for the account | It names an account, not a proven person |
| Assist requests (`routes/helper/requests.ts`) | Limits per account, replay protection, an unread badge with a local notice | They are tickets. They stop when Service Management is off, and have no approval |
| Approvals | PAM (15 minutes), AI actions (up to 24 hours), customer ticket approval (72 hours by default) | Each belongs to its own subject. None fits an end user asking for an app |

Five facts shape the design:

- **Deployments do not check software policies.** A blocked app installs, and is removed afterwards if
  the policy removes automatically.
- **What a library entry installs can change.** A version or an install method can be edited in place.
  `createSoftwareDeployment` reads the source again and takes a new fingerprint, so it does not notice.
- **What a queued install does cannot change.** The command carries the file, the arguments and the scripts. Only
  the download link is renewed at delivery (`services/commandDelivery.ts:142`).
- **An organization context cannot read the versions of a partner-wide custom package.** That was left so
  on purpose (`2027-01-18-186000-software-builtin-keyed-child-select.sql`). Assist and the agent both run
  in an organization context.
- **Breeze does not know what Intune assigns.** It stores Intune devices and their link to Breeze devices
  (`db/schema/m365Sync.ts`), but no apps and no assignments.

## 3. Who is asking

**The device** is always the one the request comes from. It is taken from the credential. A request body
that names a device is refused.

**The person** is the OS account the agent vouches for. A request needs a per-account token. There is no
fallback to the device token. Assist requests already follow this rule.

**How far to trust it.** It is good protection between ordinary users of one device. It is not protection
against a local administrator, who can already install software. The console and the audit log say
"OS account", never "verified user".

**Shared devices.**

- An account sees only its own requests, and only those made from the current enrolment of this device in
  this organization. This is the rule of `services/assistRequests/access.ts`.
- People who share a login are one person to Breeze.
- If another account has a request open for an app, this one sees "Already requested on this computer",
  without a name.
- Installs are for the whole device, so everyone who uses it gets the app.

**What is recorded:** the account's stable key (Windows SID, macOS GeneratedUID or Linux uid), its kind and
display name, the device and its enrolment, the app and version, the optional note, and the times. No email
address is asked for. In the tenant export the key and the note are `excludedSensitive`. The display name is
exported, as for `assist_requests`. All of it, the key and the note included, is kept for 365 days after the
request closes.

**Who cannot use it at first.** On Windows only the console session has an Assist identity. People
connected by Remote Desktop, and users of a terminal server, do not see the feature. The same is true where
the Assist identity rollout is off.

## 4. Publishing

A **publication** offers one library source to people on some devices.

**It pins its source.**

| Source | What people get |
|---|---|
| Library version | That version. A newer one shows "Newer version available" in the console, and a technician moves the publication over |
| winget | The exact version the technician chose (the default), or "always latest" if they pick that |
| Homebrew | Always the latest. It cannot install an older one |

Console and Assist both say "Always the latest version" where that is true.

**How a change is noticed.** Library versions and install methods get a `revision` number that the database raises
whenever the row is edited. Marking another version as latest does not count. The publication stores the source's id
and revision. If they no longer match, the app disappears from Assist and the console shows "Needs republishing".
There is no second copy of the fingerprint logic to keep in step.

Archiving a library item, or disabling or deleting its install method, turns off its publications in the same
transaction.

**What cannot be published at first:**

- a version that downloads from a URL and has no checksum, because the file could change;
- a version with `{{variables}}` in its download address, its arguments, or its scripts from before or after the
  install, because they are filled in when it is deployed;
- a library version set to "Installs right away" without a detection rule, because the installer would run again
  over what is there;
- packages of an integration (`integration_provider`), which have their own way of installing.

**It has its own name and description for end users.** The library's description was written for
technicians and is not shown. The form offers the library name as a starting point.

**One publication is one platform.** An app for Windows and macOS is two publications.

**Its approval setting** is "Needs approval" (the default) or "Installs right away".

**Its targets** are organizations, sites and device groups. A partner-wide publication can also target every
organization of the partner. A device is included if any target matches, so publications add up. Groups are
read as other executions read them (`services/executionTargetGating.ts`), so a device cannot put itself in a
group by changing what it reports. The picker says why a group cannot be used. Partner-owned groups cannot be
targets at first, as for deployments.

**Who may publish.** Publishing lets someone else start an install, so it needs `devices:write`,
`devices:execute` and MFA. So does every change that widens reach: enabling, adding a target, choosing
"Installs right away", moving to another version. Unpublishing and removing targets need `devices:write` and
MFA. On top of that:

- every write to a partner-wide publication needs `canManagePartnerWidePolicies`;
- a user limited to some sites can target only those sites, not organizations or groups, and can change or
  unpublish only a publication whose targets are all sites they hold.

**When the person who published it leaves,** the publication stays. It belongs to the organization or the partner,
like a policy. The console shows who last published it and when, and marks one whose publisher can no longer sign in,
so that someone can review it.

**Unpublishing** takes effect at once: nothing new can be asked for, and queued installs fail the check at delivery.
Open requests and queued installs are then cancelled in small batches, and the people who asked are told. An install
that has reached the device is finished (section 7).

### An app that Intune may already assign

Breeze can see that a device is enrolled in Intune. It cannot see which apps Intune assigns to it. So the
first version does not claim to detect an overlap:

- While publishing, the console says how many targeted devices are linked to an Intune device, with a link to
  them: "12 of these 40 devices are managed by Intune. Check that Intune does not already assign this app."
- Assist says nothing about Intune, because Breeze does not know.
- When #10276 adds Intune apps and assignments, one condition joins the check in section 5. An app that
  Intune assigns to this device then shows "Available in Company Portal" and cannot be requested.

## 5. One check, used four times

One set of conditions answers "may this device get this publication now?". It is used when Assist builds the list,
when a request is made, when a technician approves, and when the agent collects the install. It is yes only if:

1. the setting is on for this device, and the publication is enabled;
2. a target includes this device;
3. the source has the stored revision, and the operating system and processor type match;
4. the software policy in effect for this device does not forbid the app;
5. the inventory does not show a newer version of the app on this device.

**At delivery, condition 3 is left out.** The command already carries what was approved, so a later edit of the
library changes nothing. The other four can be read by the agent's organization context, so the delivery check needs no
special access.

**Condition 4, when in doubt, is no.** It uses the policy's own matching on the library name, with the maker and the
version. Some rules cannot be judged before the install, so:

| Policy | The app is offered only if |
|---|---|
| Blocklist | No rule could match it. A rule for a maker counts if the library names no maker. A rule for some versions counts for "always the latest" |
| Allowlist, unknown apps not allowed | A rule surely matches it: name, maker if the rule has one, and version. For "always the latest", only a rule without version limits is enough |
| Audit | Always. The console warns while publishing |

A forbidden app is hidden, and the console tells the technician which rule decided. An app whose installed name differs
from its library name can slip through, and the policy then acts as it does today.

**Condition 5** compares names and versions, like condition 4. It stops a pinned version from replacing a newer one. It
does not apply to "always the latest". Assist shows "A newer version is installed".

**An unlisted app** that is asked for by its id gets the same "not found" as an unknown id.

### Database access

| Step | Context |
|---|---|
| Assist's list | The device's organization, then one short system read of the sources by id, with the tenant written into the query |
| Making a request | Who may ask is checked in the device's organization. Then one system transaction does the locks, the check and the writes |
| Approving, declining | The same: the technician's rights in their own context, then one system transaction |
| At delivery | The context of the claim. No system read |

The system transaction is needed because a locking read must pass the UPDATE policy. An organization context would find no
partner-wide publication to lock. Every query in it names the device's organization and that organization's partner. The
routes manage their own context, so a system transaction never waits inside a request's transaction.

## 6. In Assist

A new **Available apps** tab and tray entry. They are hidden, not greyed out, when the feature is off, there is
no per-account sign-in, or there is nothing to show. The tab stays while the account has an open request or an
answer it has not seen, even if nothing is published any more.

Each app shows its name, maker, description, version, and one state:

| State | When | What this account can do |
|---|---|---|
| Install | Installs right away | Ask, after confirming once |
| Request | Needs approval | Ask, with an optional note (500 characters) |
| Waiting for approval | This account asked | Cancel the request |
| Already requested on this computer | Another account has it open | Nothing |
| Queued | Approved or right away, and the computer has not collected it: "Starts when this computer is online" | Cancel the request |
| Installing | The computer has it. "Too late to cancel" | Nothing |
| Installed | This account's request finished | Nothing for an hour |
| A newer version is installed | Section 5, condition 5 | Nothing |
| Declined | With the technician's reason | Ask again after 24 hours |
| No answer | The request expired | Ask again |
| Cancelled | Unpublished, or stopped by a technician | Ask again if it is still listed |
| Did not install | With a plain reason | Try again, or "Get help", which opens a support request where those are on |

Icons are generic in the first version. `icon_url` can be any address, and Assist must not load pictures from
other sites.

### Limits

All are enforced by the server.

| Limit | Value |
|---|---|
| Open requests for one app on one device | 1 (unique index) |
| New requests, per account | 5 in 10 minutes |
| New requests, per device | 20 in an hour |
| Open requests | 5 per account, 10 per device |
| Same app and account after a decline | after 24 hours |
| Same app and device after an install | after 1 hour |
| Same app and device after failures | 3 attempts a day |

The two rate limits are those of Assist requests today (`routes/helper/requests.ts:47-53`). A client nonce makes
a double click one request.

## 7. Request, decision, install

```
             needs approval
 request ─────────────────► pending ──► approved ──► queued ──► installing ──► installed
    │                          │ │ │                 ▲    │          └───────► did not install
    │  installs right away     │ │ └──► declined     │    └────► cancelled
    └──────────────────────────┼─┼───────────────────┘
                               │ └────► expired
                               └──────► cancelled
```

**A request remembers exactly what was asked for:** the publication and its revision, and the source and its revision. The
approve call sends the publication revision the technician was shown. If either has changed since, the request is cancelled
with "This app has changed, ask again", and nothing installs.

**Only an open request can be decided,** so two technicians cannot both decide. A request past its expiry time cannot be
approved, even if the job that closes it is late. `approved` and the deployment are written in one transaction, and the
command is delivered after it (`deferDelivery`).

**The deployment** is for one device, with `scheduleType: 'immediate'`. It starts as soon as the device is online and does
not wait for a maintenance window, because the person asked for it. After an approval, `created_by` is the approver.

**The outcome is stored on the request,** in the transaction that ends the deployment result. Deleting a device deletes its
results (`services/deviceCascadeTables.ts`), so the request cannot rely on them. A regular sweep closes any request whose
result ended without it.

| Deployment result | Request |
|---|---|
| Pending, command waiting | Queued |
| Pending, command handed to the agent | Installing |
| Completed | Installed |
| Failed, refused at creation, or no answer in time | Did not install, with a plain reason |
| Command not collected before its deadline | Did not install: "This computer was offline too long" |
| Cancelled before the handover | Cancelled, with a plain reason |

The deadline is that of any queued install: 7 days, unless the server is configured otherwise
(`DEVICE_COMMAND_QUEUE_TTL_HOURS`).

**Cancelling, by anyone.** The person, a technician and unpublishing all follow one rule:

- Before the agent has the command, the install is cancelled and the request closes.
- After that, it is too late. The install runs, the request stays open as "Installing", and its real result closes it. If
  Breeze said "cancelled" here, the late result would be ignored, and the person could start a second install.

So "Cancel" on the Deployments page refuses a self-service install that has been handed over: "Too late to cancel. The
computer already has it." Before that it works as today, and also closes the request.

"Retry" there is refused for these deployments and says to ask again from Assist. A retry would skip the checks and could
clash with a newer request.

**At delivery** the agent may collect the command days later. The existing check covers an approver who has since lost the
right to deploy (`services/deviceActionCommandRevalidation.ts`). It is extended with the check of section 5 for every
self-service install, approved or not. It finds the request by deployment id. If the rows cannot be read, it holds the
command instead of cancelling it, as `services/softwareUninstallRevalidation.ts` does.

### Order of locks

#15447 sets one order for deployments: deployment, device, result rows, commands. This feature adds two rows before and one
after, and keeps the rest:

**library source → publication → deployment → device → result rows → commands → request**

A path can leave steps out and never goes back.

| Path | Source | Publication | Deployment | Device | Result rows | Commands | Request |
|---|---|---|---|---|---|---|---|
| Make a request, or approve one | 1. share | 2. share | – | 3. no-key update | – | – | 4. insert or update |
| Decline, expire, cancel while pending | – | – | – | – | – | – | 1. update |
| Cancel an install | – | – | 1. no-key update | – | 2. update | 3. update | 4. update |
| A result arrives, or a command runs out of time | – | – | – | – | 1. as today | 2. as today | 3. update |
| Publish, change, unpublish | 1. share | 2. update | – | – | – | – | – |
| Edit or archive a library source | 1. as today | 2. update, if it turns publications off | – | – | – | – | – |
| Device moved, enrolled again, deleted | – | – | – | 1. as today | 2. as today | 3. as today | 4. update |

- **The source is locked too,** so that an edit cannot come between the check and the moment the deployment reads it.
- **New rows need no place in the order.** Approving inserts the deployment, its result and its command after it holds the
  request. Nobody else can see them, so nobody can wait for them.
- **The device lock protects the limits.** They count requests for several apps, so locking one publication is not enough. It
  also holds off a move or a deletion until the request is written.
- **A cancel first reads the request without a lock** to see whether it has a deployment. If that changed while it waited, it
  starts again on the other path.
- **Unpublishing commits first.** The batches that follow are ordinary cancels.

### Who decides, and where

**Who may approve.** Anyone who can deploy software to that device today: `devices:execute` with MFA, access to the
organization, and access to the device's current site. This is checked when they decide. Declining needs the same
without MFA. Only a signed-in person can approve: not an API key, an AI agent or an AI tool.

**Where.** A new **Requests** tab on the Software page, with a count. It shows the app and version, the device,
organization and site, the OS account, the note, when it was asked and when it expires. Tab and filters are in the
address. A decline can carry a reason, which the person sees.

**The list and its count follow the same limits as the decision.** A technician limited to some sites sees and counts only
requests from devices in those sites. The notifications go only to people who can see the request.

**Telling technicians.** An in-app notification to people who may approve, limited per organization so that many
requests make one notice.

**A request nobody answers** gets one reminder after 3 days and expires after 7. It never approves itself.

### Telling the person

Every row of the table in section 6 that is an answer produces a badge and a local notice. Assist already does this
for replies to support requests, but that path is closed when Service Management or support requests are off. So app
requests get their own unread endpoint and their own revision, with their own gate: a per-account sign-in and the
setting of section 8. The heartbeat sends the two revisions side by side. The local notice does not name the app,
because it can appear on a lock screen.

**No ticket is created,** and the feature works with Service Management off.

## 8. Data, setting and audit

**Tables.** The names avoid "catalog", which the Software Library and the ticketing service catalog both use.

| Table | Owner | Purpose |
|---|---|---|
| `self_service_items` | `org_id` or `partner_id`, exactly one | The publication: kind, source and its revision, name and description for end users, approval setting, enabled, revision, who published it |
| `self_service_item_targets` | Through its item | Either "every organization of the partner", or an `org_id` with an optional `site_id` or `device_group_id` |
| `self_service_requests` | `org_id` | One row per request: device, agent id and ownership epoch, account, snapshot of the app, decision, deployment id, outcome |

- A target for a site or a group also names its organization, with composite foreign keys. So the database refuses a site
  of another organization, and every specific target has an owner to check. A target must belong to the item's tenant.
- `kind` is text with a CHECK, `software` only at first, so adding `script` needs no enum change.
- Row-level security is in the migration that creates each table. Items get the select-only policy for partner-wide rows.
- **Targets have a narrower one.** An organization reads only the "every organization" rows of its partner and its own rows,
  as `2027-02-28-210000-patch-version-holds-org-reach.sql` does. Otherwise one customer could read the organization, site and
  group ids of another.
- All three tables have an `org_id`, so all three are registered for organization delete, merge and export. A merge moves
  targets to the surviving organization and drops duplicates.
- `software_versions` and `software_install_methods` get the `revision` column and its trigger (section 4).
- **Device moved to another organization, enrolled again, or deleted:** open requests are cancelled in the same
  transaction. Finished ones stay with the organization where they were made, with the device's name and no link to
  it. They are not moved, so a customer never receives another customer's account names. The table is added to
  `INSTALL_BOUNDARY_CLASSIFICATION`. An install that the device already has is closed as "Did not install", with the text "This
  computer was moved or enrolled again".
- The link to the deployment is on the request. `software_deployments.request_id` already means something else
  (#13183) and is not used.
- Closed requests, with the account key and the note, are deleted after 365 days. Audit entries stay.

**Setting** (settings rule 9):

| Setting | Home | Levels | Resolver | Places before → after |
|---|---|---|---|---|
| Show available apps (off by default) | Breeze Assist tab of a configuration policy | As the other Assist settings | `resolveDeviceHelperSettings` | 0 → 1 |

The limits, the reminder and the expiry are fixed in the first version.

**Older Assist versions.** The tab is offered through a capability in `GET /helper/config`. An older Assist ignores
it and shows nothing.

**Audit.**

| Event | Actor |
|---|---|
| App published, changed, unpublished | The user |
| Request made, or cancelled by the person | `agent`, with the account's key and display name in the details |
| Request approved, declined | The user |
| Request expired, or cancelled by Breeze | `system` |
| Installed, did not install | `agent` |

There is no "end user" actor type, and this spec does not add one. PAM records the person the same way.

## 9. Scripts from the tray (#13121)

Scripts are not part of this delivery. This section makes sure they can use the same parts, after their own security
review.

Both features are "a technician decides beforehand what a person may start on their own device". Publications, targets,
limits, requests, approval, expiry, answers and audit are the same. These differ:

| | App | Script |
|---|---|---|
| Source | Library version or install method | `script_versions.id` with its `content_digest` |
| What runs | A software deployment | A script execution, as the script version defines |
| Rights to publish and approve | `devices:execute` | `devices:execute` and `scripts:execute` |
| Repeats | One open request | One running, and a pause between runs |

What #13121 asks for:

- **Pinned by content hash:** the source pin of section 4. An edited script needs republishing.
- **No parameters from the person:** a version with a required parameter cannot be published. No value is ever sent.
- **Limits per device, and an audit row per run:** sections 6 and 8. Each run is one request.
- **PAM:** not involved. The agent runs the script. The person gets no elevation, and PAM rules do not apply.
- **Script approval:** publishing does not replace it. A version that may not run today may not be published.
- **AI chat:** may suggest an entry later. The person still presses the button, and the same limits apply.

#13121 says scripts are chosen in the configuration policy. With OD-1 they are published instead.

## 10. Later

1. **Customer portal.** The same publications, after #8835 gives a safe answer to "which devices may this person
   choose".
2. **AI chat in Assist** suggesting a published app.
3. **Approving from the mobile app and `/approvals`.** `approval_requests` needs a new source for this.
4. **"Looks installed"**, from the inventory. It is a match by name, so it needs careful wording.
5. **Icons**, stored and checked by Breeze.
6. **Uninstall** from Assist, where the version has uninstall arguments.
7. **People on Remote Desktop**, when Assist has an identity for them.

## 11. Delivery

The setting stays off until wave 3 is in.

1. **Publishing:** tables, the check of section 5, the API, the "Available apps" tab on the Software page, policy and
   Intune warnings.
2. **Asking:** the setting and capability, the list in Assist, requests and limits. No installs yet.
3. **Approving and installing:** the Requests tab, decisions, the install, the check at delivery, reminder and expiry,
   answers to the person.
4. **"Installs right away".** On its own, because no technician sees each install. It starts after wave 3 has run on
   real devices.

Each wave brings its docs. Waves 2 to 4 are tried on real Windows and macOS devices.

**Tests that matter most:**

- A request cannot name another device. A token for one account cannot read another account's requests.
- The publication moves to another version, or its source is edited, while a request waits: approving installs nothing.
- Two technicians decide at once: one deployment.
- A command is queued, and then the app is unpublished, the device leaves the target, or a policy starts to forbid the app:
  nothing installs. If only the library entry is edited, exactly what was approved installs.
- A cancel and a handover at the same moment: either nothing installs, or the request ends with the real result. Never
  "cancelled" and installed.
- Two apps asked for at once on one device with one free place: one request.
- The device is deleted after an install: the outcome is still on the request.
- Each pair of paths in the lock table, in both orders, without a deadlock.
- The device moves to another organization with a request open: nothing installs, and the new organization sees none of
  the history.
- A technician limited to some sites can neither publish, unpublish, approve, list nor count beyond them.
- An organization cannot read the targets that a partner-wide publication has in another organization.
- A partner-wide app with an un-keyed library version works for an organization's device, and reaches only that partner's
  organizations (real Postgres).

## 12. Decisions

Settled by the maintainer on 2026-12-28, all as recommended.

- **OD-1. Publications of their own,** with only the on/off setting in the configuration policy. Revisions, pinning and the
  links from requests need real rows. A list inside a policy could add up across levels, as monitors do, but it has no rows to
  pin or point to.
- **OD-2. Approving needs `devices:execute`,** as deploying does. A separate permission can be added later without changing
  data.
- **OD-3. The name is "Available apps",** in Assist and on the Software page.
- **OD-4. Approving from the mobile app comes later** (section 10).
- **OD-5. Closed requests are kept for 365 days,** with the account key and the note. Audit entries are kept as usual.
