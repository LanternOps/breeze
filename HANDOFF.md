# Handoff: small things that the walks found

Branch `fix/small-things-after-the-walks`, from `origin/fix/shared-parts-joined-47` (`53de22b921`). No pull request is open. No migration.

| # | Point | Result |
|---|---|---|
| 1 | Processes and registry: the held column covers the names at 360 px | **Fixed now.** On a phone the column scrolls with its row; from 640 to 1279 px it is held as before |
| 2 | The MCP address answers 404 | **Fixed now.** `/config` says `mcpOAuth`; where it is `false`, no page asks for the address |
| 3 | Plurals of `eventsLoaded` and `canvasAriaWithDevices` | **Fixed now**, in all 8 languages |
| 4 | Old names of time zones | **Fixed now.** 106 more names from the IANA file `backward` (2026f), 124 in all |
| 5 | Hydration mismatch on the first page after the sign-in in German and Turkish | **Fixed now**, in `L/lib/i18n/index.ts`. The cause was not in `auth.ts`, `Sidebar` or `Header` |
| 6 | The policy asks for the update rings without the right | **Fixed now.** No request and no 403; the same text as before, at once |
| 7 | The comment on `list=classic`, and `builtInDescription` | **Fixed now**, in all 8 languages |

## What changed, in a few words

- **Point 2.** The flag is the same test that mounts the OAuth routes. An older server sends no flag, and a failed read says nothing: then the page asks the address as before.
- **Point 4.** Left out on purpose: names that are still in `zone.tab`, the `Etc`/`GMT`/`UTC` family, and short names such as `CET` and `EST`. Where `backward` names a nearer zone (`#=`), that one is used. Five names go to the nearer zone that `Intl` also takes: Timbuktu to Bamako, Coral Harbour to Atikokan, South Pole to McMurdo, Jan Mayen to Longyearbyen, Yap to Chuuk. The picker now lists `America/Atikokan` where it listed `America/Coral_Harbour`.
- **Point 5, two causes.**
  1. The server draws every page in English. The way from the sign-in page to `/` is a soft navigation, so the language was already German when the English page was hydrated. A page with a wholly new frame now starts in English and changes after hydration, as a hard load does.
  2. The change waited for an idle browser. The browser is also idle between two parts of React's work, so the language changed too early, on a hard load too. Now React itself says when it is done.
- **Point 6.** The question is asked when the person is not of an organization and may read devices, which is what `GET /update-rings` demands. While the session or the permissions are not known, the server decides, as before. Nothing changes about who may do what.

## Deviations

1. Point 5 needed `L/lib/i18n/index.ts`, and it took two commits plus a third one from the review.
2. Three tests outside the named files had to follow: `remoteLists.keyboard.test.tsx` (it demanded the old class), `i18n.test.ts` (it demanded the idle callback), `timezoneNames.integration.test.ts` (several former names now share one zone).
3. Points 1 and 6 have a follow-up commit each, from the test run and from the review.
4. Commits carry a `Claude-Session` line above the `Co-Authored-By` line.
5. This handoff branch was force-pushed by its own author, so that it stays one commit.

## Measured in a browser

Production builds of the base and of this branch, made-up API answers, Chromium.

| What | Before | After |
|---|---|---|
| Names covered by the buttons, 360 px, English and German | processes up to 100 px, registry up to 65 px | 0 px |
| The same at 768, 1024 and 1280 px | 0 px | 0 px, still held at 768 and 1024 |
| Connected apps, 360 and 1280 px, English and German, OAuth off | 1 request for the address, 404 in the console | no request, nothing in the console, same text |
| One network change | "1 events loaded", "1 Ereignisse geladen" | "1 event loaded", "1 Ereignis geladen" |
| Name of the topology map, two devices, German | "2 Geräts" | "2 Geräte" |
| Policy, Patches, as a person of an organization | 1 request for the rings, 403 in the console | no request, nothing in the console, same text |
| Policy, Patches, as a person of the partner | picker | picker |
| Hydration messages: sign in, then `/`, then `/devices`, then reload `/` | German 6, English 0 | German, Turkish and English 0 |
| The same with an answer of `/users/me` after 2.5 s | not measured | German and Turkish 0 |

No page was wider than its window. The "after" build was made before the two small commits from the review (point 6: token after the page; point 5: 20 s instead of 5 s); these two are covered by unit tests only. Turkish was not measured before the change.

## Checks

| Run | Files | Tests |
|---|---|---|
| Web: `remote`, `discovery`, `devicesDialogHash`, `stores` | 170 of 170 | 3390 of 3390 (one failed at first: the old class of point 1; run again alone after its change, 27 of 27) |
| Web: `settings`, `shared`, `configurationPolicies`, `devicesDialogHash`, `lib/i18n` | 595 of 595 | 10390 |
| Web: every test that reads from disk | 226 of 226 | 5301, 1 todo (before the review fixes) |
| Web: users of the time zone file (flows editor, automations, agent schedules, device logs, default time zone) | 97 of 97 | 1615 |
| Web: `components/auth` with the address card and the features store | 40 of 40 | 479 |
| `packages/shared`, whole | 438 of 438 | 10486, 1 skipped |
| API: `routes/config` | 1 of 1 | 60 |
| API: every test near the time zone file | 228 of 229 | 6090 in all; the one file that fails is `src/routes/orgs.test.ts`, and **it fails on the base too** (its stand-in for the schema lacks `timeEntries`) |
| API: `vitest.config.tz.ts` in `America/Denver` | 58 of 58 | 2007 |
| API integration, Postgres 16: `timezoneNames`, business calendars, patch schedules, stored schedules, backup zones, automations, discovery profiles, flow conversion, `orgMerge`, `orgMergeCustomExecutors` | 16 of 16 | 142 |
| `npx astro check` in `apps/web` | 7229 | no error. The first run found one, a missing type in the new `newFrameLocale.test.ts`; repaired, and run again by `pre-pr` |
| `pnpm pre-pr` | | 81 of 81. The Go lint failed at first because the machine had no libpcap header; with the header it has 0 issues. This branch changes nothing in `agent/` |

**Not run:** the other integration suites (among them cascade and export: no table and no column changed), the e2e tests, and the whole web and API suites.

## Seen red

- Point 1: `remoteLists.keyboard.test.tsx` held the old class and failed on the change; it now demands the new one. The covering itself was only measured in the browser: jsdom has no layout.
- Point 2: config 7, McpUrlCard 2, featuresStore 2. Point 3: with the viewer texts of point 7, 12. Point 4: 8.
- Point 5: 4 of 5 in `newFrameLocale.test.ts`; 1 in `i18n.test.ts` with a stand-in that waits too short.
- Point 6: 2, then 1, and 1 more from the review (the tab went on loading when the token came during the first question).
- **Not seen red, guards only:** the test of the map's label in `NetworkTopologyMap.test.tsx`, English plurals of the map, the two tests added to `newFrameLocale.test.ts` after the review, and the devices hash test (only reworded).

## Review

One reviewer read the finished difference and found no serious defect. Taken: the longer wait for a slow line (20 s), tests for a late token, for two quick navigations and for a page without islands. Not taken: a short flash of English on the sign-in page while it leaves, in browsers without view transitions (cosmetic). The rest is under "Lines for files of others".

## To look at in a browser

1. **Sign-in in German and Turkish.** Data: one person with the language German, one with Turkish, a fresh browser profile. Sign in with the console open. Expect no hydration message on `/`, a short moment of English, then the language of the person. Repeat with "Slow 4G".
2. **Connected apps with OAuth on.** Data: a server with `MCP_OAUTH_ENABLED=true`. Expect the address with its copy button on `/settings/connected-apps` and on the sign-in page. Only "off" was walked.
3. **Processes and registry on a real phone.** Data: an online Windows device. Expect whole names; swipe the table to the left to reach the buttons.
4. **Policy as a person of an organization.** Data: a partner-wide policy with a linked ring, a person of the organization. Expect the text about missing access and no `/update-rings` in the network list.
5. **Topology with a screen reader.** Data: a site with one discovered device and the older map. Expect "1 device" and "inspect it".
6. **Time zone picker.** Data: a site stored with `America/Indianapolis`. Expect `America/Indiana/Indianapolis`, and no unsaved change.

## Decisions for the owner

1. **Search all former names in the time zone picker?** Today the picker finds one former name for each zone, so "Canberra" finds nothing. **Recommended: yes**, with the lines below.
2. **Services and scheduled tasks on a phone.** Both still hold their column with the old classes. **Recommended: the same classes**, lines below, unless another branch already has them.
3. **Text for a person of the partner who may not read devices.** They read "Your service provider manages them", which is not true for them. It was so before. **Recommended:** a text of its own, in a later change.

## Lines for files of others

**`W/remote/ServicesManager.tsx`** (lines 379 and 459) and **`W/remote/ScheduledTasks.tsx`** (lines 913 and 967): in the class names, `max-xl:sticky max-xl:right-0 max-xl:bg-…` becomes

```
sm:max-xl:sticky sm:max-xl:right-0 sm:max-xl:bg-…
```

**`W/shared/TimezoneSelect.tsx`** (lines 79 to 84):

```ts
const formerNames = new Map<string, string[]>();
for (const [former, current] of Object.entries(CURRENT_ZONE_NAMES)) {
  formerNames.set(current, [...(formerNames.get(current) ?? []), former]);
}

function searchableNames(timezone: string): string[] {
  return [timezone, ...(formerNames.get(timezone) ?? [])].map(searchable);
}
```

With this, the remark on the order of the names in `packages/shared/src/utils/timezone.ts` can go.

**`settings.json`, `partnerRemoteAccess`**: `builtIn` and `description` still say "WebRTC desktop session". Offered for English: `"builtIn": "Built-in (Breeze Viewer)"`, and at the end of `description` "Without a default provider, Breeze Viewer is used." In `es-419`, `fr-FR` and `fr-CA`, `description` also names the button "Connect Desktop" in English; the button is called «Conectar escritorio» and « Se connecter au bureau ».

**`e2e-tests/narrow-windows/answers/shell.ts`**, `GET /config`, `features`: add `mcpOAuth: false,`. Without it the walk behaves as with an older server and asks the address.

**Documentation, `D/features/mcp-server.mdx`**, in the note "OAuth is opt-in", after "only mount when `MCP_OAUTH_ENABLED=true`.":

> While it is off, **Settings → Connected apps** says that OAuth sign-in is switched off on this server, and the sign-in page shows no MCP address.

**Documentation, `D/features/configuration-policies.mdx`**, table "Patches", row "Approval Ring", at the end:

> People of an organization do not see the rings; the linked ring is kept when they save.

## Release note

- On a phone, the buttons in the process and registry lists no longer cover the names.
- Former names of time zones, such as `US/Eastern` or `Australia/Canberra`, are read as the names of today.
- The first page after the sign-in loads cleanly in every language.
- A server without OAuth for AI programs no longer causes an error in the browser console, and a policy no longer asks for update rings that the person may not read.
- Counts of one read correctly in network changes and in the topology map.

## Pull request text

fix(web): small things that the walks found

Refs #14905

- **Remote tools on a phone.** The actions of processes and registry values scroll with their row below 640 px, so they no longer cover the names. From 640 to 1279 px they stay in view as before.
- **MCP address.** `GET /config` has a new field `features.mcpOAuth`, the same test that mounts the OAuth routes. Where it is `false`, the connected apps page and the sign-in page do not ask for the discovery document. A server that does not send the field is asked as before.
- **Counts.** `eventsLoaded` and `canvasAriaWithDevices` have a singular and a plural in all 8 languages.
- **Time zones.** 106 former names from the IANA file `backward` are read as the names of today.
- **First page after the sign-in.** The server draws pages in English. A soft navigation to a wholly new frame now hydrates in English and then changes to the language of the person, as a hard load does. The change waits for React's commit and no longer for an idle browser.
- **Update rings.** The Patches tab of a policy does not ask for the rings as a person who may not read them. Who may do what does not change.
- **Texts.** Connect Desktop opens the Breeze Viewer app; the comment on the devices hash no longer names a classic list.

No migration and no new setting. Each point has tests, except the covered names, which were measured in a browser at 360, 768, 1024 and 1280 px in English and German.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburEpu9Gb9UZt35SHVj
