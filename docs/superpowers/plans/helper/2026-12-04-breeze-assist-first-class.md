---
tracking_issue: LanternOps/breeze#13240
---

# Breeze Assist as a First-Class App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn Breeze Assist from a chat box into the MSP-branded app an end user opens to see whose it is, ask the assistant, send a request to a person, follow it and hear back.

**Architecture:**
- **Shell.** A tab registry (Home · Assistant · Requests · This computer, plus Files) replaces the hard-coded views in `AppShell.tsx`. Home and Welcome carry a branded band; everything sits on the existing `--ws-*` tokens and follows the OS light or dark setting.
- **Identity.** The agent asks the API for a one-hour credential per verified OS account (`helper_principal_tokens`, prefix `brz_p_`) and hands it only to that account's Assist session. Every personal route derives the owner from the credential.
- **Requests.** A request is a ticket (`source = 'assist'`) plus one `assist_requests` row that holds what must never change: the owner and the install it was sent from. The thread is the ticket's public comments. The agent forwards an opaque revision on check-in. Assist fetches unread activity using the person's credential.

**Tech Stack:**
- Assist: Tauri v2, Rust, React, Tailwind v4 (`apps/helper`).
- Agent: Go (`agent/`).
- API: Hono/TypeScript, PostgreSQL with hand-written migrations, Drizzle (queries only), Redis, Vitest.
- Web: Astro + React (`apps/web`). Shared: zod validators and the prompt catalog JSON (`packages/shared`).

**Spec:** `docs/superpowers/specs/helper/2026-12-04-breeze-assist-first-class-design.md` (approved by Todd 2026-12-04). Every § below points into it. Mockups: `docs/superpowers/specs/helper/2026-12-04-breeze-assist-first-class-mockups.html`.

**Entry conditions:**
- Registered features with open waves go first (Todd's 2026-10-25 rule). This feature queues behind them.
- W02 Task 8 (#13016) lands before any other task that adds an Assist policy field.
- At each wave start, `git fetch` and re-check every `file:line` here. They were taken from main at `ceee13a792` (2026-12-04). #12268 (email-first ticket replies) is changing the inbound reply code that Task 25 mirrors.

## Global Constraints

- **Rigor:** high for every wave. They ship to customer machines, and W04–W08 touch auth, RLS and migrations. Red test first, one independent review round per wave. W04 also gets an independent security review before merge (§10).
- **Assist never opens itself** (§2). No task may call `show_window` from anything but a tray click, a menu item, a notification click, a manual launch or an existing security flow.
- **Names** (§3 table):
  - The app's own name is `branding.displayName` from the policy.
  - Every "who you are dealing with" slot is `partnerName` from the prompt identity.
  - The logo comes from the prompt identity.
  - The colour is the policy's `primaryColor`, else the identity's, else the default.
- **Brand band colour:** use the MSP colour only when white or `#191A1F` reaches a contrast of 4.5 on it (`MIN_CONTRAST_RATIO`, `packages/shared/src/utils/brandContrast.ts`). Otherwise use the default palette.
- **Locales:** `en, de-DE, es-419, fr-FR, fr-CA, it-IT, pt-BR, tr-TR` (`packages/shared/src/promptCatalog/negotiate.ts:9`). Every new string lands in all eight, in the wave that adds it:
  - Assist window strings in `apps/helper/src/locales/<locale>.json`;
  - tray and notification strings in `packages/shared/src/promptCatalog/catalog/common.json`, with the agent's copy in `agent/internal/promptcatalog/catalog/` kept byte-identical;
  - web strings in `apps/web/src/locales/<locale>/`.
- **No server text in a notification** (§10). Notification and tray strings are catalog strings with typed parameters. Thread content is fetched by Assist with the person's credential and rendered through `src/lib/safeMarkdown.tsx`.
- **No remote fetch of images on the device.** Logo and tray icon arrive as bytes checked against an announced sha256.
- **Credentials stay in Rust.** The webview never sees a token. `helper_fetch` picks the credential from the URL path (Task 19).
- **Enum values (exact):**

  | Concept | Values |
  |---|---|
  | Tab ids | `home` \| `assistant` \| `requests` \| `computer` \| `files` |
  | `firstTab` setting | `home` \| `assistant` \| `requests` \| `computer` (default `home`) |
  | Assistant state | `on` \| `off` \| `paused` |
  | Request state (Assist) | `open` (ticket `new`, `open`, `on_hold`) \| `waiting` (`pending`) \| `done` (`resolved`, `closed`) |
  | Request entry point | `form` \| `chat` |
  | Owner kind | `windows_sid` \| `macos_guid` \| `linux_uid` |
  | Ticket source (new) | `assist` |
  | Device link source (new) | `assist` |
  | Rollout stage | `off` \| `canary` \| `on` |

- **Limits (exact):**
  - Request text 10,000 characters; subject 120; contact hint 200.
  - Custom tray links: 8, `https://` only, label 40.
  - Tray icon: PNG, square, at least 64 px, at most 64 KB.
  - Attachments follow `TICKET_ATTACHMENT_LIMITS` (10 MiB, 5 per comment), image types only for requesters (`image/jpeg`, `image/png`, `image/webp`).
  - Credential TTL 60 minutes, refreshed at 80 %.
- **Version gating.** Each new agent or Assist capability is advertised (`securityCapabilities.*ProtocolVersion` in the heartbeat, `AuthRequest` fields over IPC) and refused closed by an older peer. The API sends a new payload block only to an agent that advertises it.
- **New Tauri commands** call `deny_message_window` or join the allowlist that `privileged_commands_refuse_message_card_windows` (`apps/helper/src-tauri/src/lib.rs:3181`) checks.
- **New Rust crates** are pinned exactly and carry a supply-chain note in the PR, as `sys-locale` does in `apps/helper/src-tauri/Cargo.toml`.
- **Migrations:**
  - Name after the newest committed migration. Today that is `2027-02-08-100320-*`; re-check `origin/main` before every push.
  - `YYYY-MM-DD-HHMMSS-<slug>.sql`, idempotent, no `BEGIN`/`COMMIT`.
  - Row writes only after `SELECT set_config('breeze.scope', 'system', true);`.
  - Forced RLS and policies in the creating migration. Template: `apps/api/migrations/2027-02-03-110000-device-volume-history.sql`.
  - Composite org FKs are `DEFERRABLE INITIALLY IMMEDIATE`. Then `pnpm db:check-drift`.
- **Tenancy registrations** follow `docs/agents/tenancy-rls.md` lines 46–66; each task names its lists. The org-cascade, merge and export suites run only under Integration Tests.
- **Settings Rule 9:** every PR that adds a setting carries its §8 row in the description.
- **Public repo:** no PR, commit or doc describes how today's Assist credential behaves. Write requirements positively ("requests require a per-person credential").
- **Commands:**
  - Assist: `cd apps/helper && npx vitest run <path>`; Rust: `cd apps/helper/src-tauri && cargo test --lib <name>`.
  - Agent: `cd agent && go test -race ./internal/<pkg>/...`.
  - API unit: `cd apps/api && npx vitest run <file>`.
  - API integration: `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <file>`, then `pnpm test-stack down`.
  - Web: `cd apps/web && npx vitest run <file>`. Shared: `cd packages/shared && npx vitest run <file>`.
  - API typecheck: `NODE_OPTIONS=--max-old-space-size=12288 pnpm exec tsc --build apps/api/tsconfig.tests.json`. Check the exit code.
  - Never put `--` before `--run`.

## Review Focus

1. **A second person signs in on a shared computer.** Expected: B's credential lists none of A's requests, threads, attachments or assistant conversations, and cannot reply to or download from them. Pinned by Task 20, test `owner B sees none of owner A's assistant data`, and Task 25, test `owner B cannot read, reply to or download from owner A's request`.
2. **The network drops while a request is being sent.** Expected: the draft stays in the form with a plain error. Sending again with the same nonce creates exactly one ticket, even when the first attempt reached the server. Pinned by Task 24, test `a repeated create with the same nonce returns the first request`, and Task 26, test `a failed send keeps the draft and the nonce`.
3. **The agent is stopped, or the credential cannot be refreshed.** Expected: Assistant and Requests say they are reconnecting. Home, This computer and the contact card keep working. Assist never retries a personal route with the per-device credential. Pinned by Task 19, test `personal_route_without_principal_token_sends_no_request`, and Task 21, test `personal tabs show reconnecting when the credential is missing`.
4. **The device is re-enrolled or moved to another customer while Assist is open.** Expected: the old credential is refused, requests from the earlier install never appear, and after a move the person's requests follow their tickets. Pinned by Task 20, test `a credential minted before re-enrolment is refused`, and Task 23, test `device org move takes the request row with its ticket`.
5. **An MSP colour, name or logo that does not fit.** Expected: a mid-grey brand colour falls back to the default band; a 60-character app name truncates with an ellipsis and never pushes the tabs off a 360×520 window; a missing logo shows the initial. Pinned by Task 2, test `bandColors falls back when neither ink reaches 4.5`, and Task 4, test `Home fits 360x520 with a 60-character name and no logo`.

---

## Wave W01: Shell and looks

Assist only. No API, agent or setting changes. Requests do not exist yet: the Requests tab and tiles are registered but unavailable.

### Task 1: Eight locales for the main window

**Files:**
- Create: `apps/helper/src/locales/{de-DE,es-419,fr-FR,fr-CA,it-IT,tr-TR}.json`
- Modify: `apps/helper/src/i18n/index.ts:23-26` (`CATALOGS`), `apps/helper/src-tauri/src/ui_context.rs` (embedded catalogs), `apps/helper/src/locales/{en,pt-BR}.json`, `apps/helper/src/components/shell/AppShell.tsx` (`formatDate`, `Untitled`, `turns`, online/offline, line 343), `apps/helper/src/components/shell/ChatView.tsx:206`
- Test: `apps/helper/src/i18n/i18n.test.ts`

**Interfaces:**
- Produces: `CATALOGS` keyed by all eight locale codes; `formatRelativeTime(iso: string, tag: string, now?: Date): string` in `apps/helper/src/i18n/relativeTime.ts`, built on `Intl.RelativeTimeFormat`.
- `deviceInfo.helperVersion` becomes `deviceInfo.assistVersion`, English "Assist version".

- [ ] **Red:** in `i18n.test.ts` add `CATALOGS has the eight shared locales` (keys equal `PROMPT_LOCALES`), and `no component under src/components/shell renders a bare English literal` (a source scan for the six strings named above). In `relativeTime.test.ts` add `formatRelativeTime('2026-12-04T10:00:00Z','en', new Date('2026-12-04T12:00:00Z'))` → `'2 hours ago'`, and the same call with `'de-DE'` → `'vor 2 Stunden'`.
- [ ] **Run:** `cd apps/helper && npx vitest run src/i18n` → FAIL.
- [ ] **Green:** the existing parity test (`i18n.test.ts:15`) already requires equal keys and placeholders; write all six files in full.
- [ ] **Confirm CI runs this suite.** `rg -n "apps/helper" .github/workflows/ci.yml` shows only the Rust steps near lines 4006 and 4024. If no job runs `apps/helper` vitest, add a step to the job that runs the Rust check. Record the result in the PR.
- [ ] **Run** → PASS; `cd apps/helper/src-tauri && cargo test --lib ui_context` → PASS.
- [ ] **Commit:** `feat(helper): main window in the eight shared locales (W01)`.

### Task 2: OS light and dark, and the brand band rule

**Files:**
- Modify: `apps/helper/src/lib/theme.ts`, `apps/helper/src/main.tsx:20`, `apps/helper/src/styles/tokens.css` (band tokens)
- Create: `apps/helper/src/lib/brandBand.ts` (+ `.test.ts`)
- Test: `apps/helper/src/stores/themeInit.test.ts`

**Interfaces:**
- Produces:
  - `initTheme(): () => void`. It sets `data-theme` on `<html>` from `matchMedia('(prefers-color-scheme: dark)')`, follows changes, and returns the unsubscribe. `setTheme` and the `ws-theme` storage key are deleted; `initTheme` removes a stored `ws-theme` once.
  - `bandColors(primary: string | null | undefined): { bg: string; fg: '#FFFFFF' | '#191A1F' } | null`. `null` means "use the default band" (`--ws-accent` with `--ws-accent-contrast`).
  - Tokens `--ws-band-bg` and `--ws-band-fg`, set on `<html>` by `applyBrandingColors` (`apps/helper/src/i18n/branding.ts:80`).

- [ ] **Red:**
  - `bandColors('#1D4ED8')` → `{ bg: '#1D4ED8', fg: '#FFFFFF' }`.
  - `bandColors('#FDE047')` → `{ bg: '#FDE047', fg: '#191A1F' }`.
  - `bandColors falls back when neither ink reaches 4.5`: `bandColors('#777777')` → `null`.
  - `bandColors('not-a-colour')` → `null`; `bandColors(null)` → `null`.
  - `initTheme follows the OS and ignores a stored ws-theme`.
- [ ] **Run:** `cd apps/helper && npx vitest run src/lib/brandBand.test.ts src/stores/themeInit.test.ts` → FAIL.
- [ ] **Green:** contrast comes from `@breeze-brand-contrast`; do not write a second formula. `src/prompt/theme.ts` keeps observing `data-theme`, so prompt cards are unchanged. Security windows stay excluded (`isSecurityWindowHash`).
- [ ] **Run** → PASS.
- [ ] **Commit:** `feat(helper): follow the OS theme and add the brand band rule (W01)`.

### Task 3: Tab registry and shell split

**Files:**
- Create: `apps/helper/src/shell/tabs.ts`, `apps/helper/src/shell/capabilities.ts`, `apps/helper/src/shell/ShellHeader.tsx`, `apps/helper/src/assistant/AssistantTab.tsx`, `apps/helper/src/assistant/SessionHistory.tsx` (moved from `AppShell.tsx:58`), tests beside each
- Modify: `apps/helper/src/components/shell/AppShell.tsx` (703 lines → a thin frame), `AppShell.test.tsx`

**Interfaces:**
- Produces:
  ```ts
  export type TabId = 'home' | 'assistant' | 'requests' | 'computer' | 'files';
  export interface AssistCapabilities {
    assistant: 'on' | 'off' | 'paused';
    requests: 'on' | 'off';
    files: boolean;
    firstTab: Exclude<TabId, 'files'>;
  }
  export interface TabDef {
    id: TabId;
    labelKey: MessageKey;
    available: (caps: AssistCapabilities) => boolean;
    badge?: (state: { openRequests: number }) => number;
    Component: React.ComponentType;
  }
  export const TABS: readonly TabDef[];
  export function useAssistCapabilities(): AssistCapabilities;
  export function useShellNav(): { tab: TabId; go: (tab: TabId) => void };
  ```
- In W01 `useAssistCapabilities()` returns `{ assistant: 'on', requests: 'off', files: <workspace store>, firstTab: 'home' }`. Task 12 feeds it from the server.
- Adding a tab is one `TABS` entry and one component (§2 non-goal on more tabs).

- [ ] **Red:**
  - `tabs render in order home, assistant, requests, computer, files and hide unavailable ones`.
  - `the slim header shows the logo, the app name and the tabs on every tab but Home`.
  - `the first tab is caps.firstTab, or home when that tab is unavailable`.
  - `show-device-info opens the computer tab` and `show-notifications opens the notifications list` (both tray events keep working).
  - `the request-support hash still opens the assistant with the report draft` (`parseRequestSupportHash`, unchanged until Task 26).
  - `past conversations open from the assistant header and go back to the chat`.
  - `Notifications appears only when there are entries` (unchanged behaviour, §3).
- [ ] **Run:** `cd apps/helper && npx vitest run src/shell src/assistant src/components/shell` → FAIL.
- [ ] **Green:** the tab bar stays a `SegmentedControl` (ARIA tabs). The wide-window chat side panel beside Files (`SHELL_WIDE_MIN = 720`) is kept. `DeviceInfoView` moves to `apps/helper/src/computer/ComputerTab.tsx` with its current data; Task 12 rewrites it.
- [ ] **Run** → PASS.
- [ ] **Commit:** `refactor(helper): tab registry and shell split (W01)`.

### Task 4: Home

**Files:**
- Create: `apps/helper/src/home/HomeTab.tsx`, `apps/helper/src/home/BrandBand.tsx`, `apps/helper/src/home/ActionTile.tsx`, `apps/helper/src/home/ComputerCard.tsx`, tests beside each
- Modify: `apps/helper/src-tauri/src/lib.rs` (new command), `apps/helper/src/shell/tabs.ts`, locale files (8)

**Interfaces:**
- Consumes: `bandColors` (Task 2), `usePromptIdentity` (`apps/helper/src/prompt/identity.ts:151`), `useUiContext` (`apps/helper/src/i18n/uiContext.ts`), `TABS` (Task 3).
- Produces: Tauri command `get_os_account(window) -> Result<OsAccount, String>` with `OsAccount { username: String, real_name: Option<String> }` (`whoami::realname()`; `None` when it equals the username or is empty). `useOsAccount(): { username: string; firstName: string | null }`.
- Copy (English, exact):
  - With a name: `Hi {firstName}. How can we help?` Without: `How can we help?`
  - `This is how you reach {partnerName}, the team that looks after this computer.`
  - Tiles: `Ask the assistant` / `Answers and quick fixes`; `Send a request to {partnerName}` / `A person will reply here`; `My requests`.
  - Footer: `Provided by {partnerName}` and the link `What is this app?`.
  - With no partner name, the three `{partnerName}` strings use variants that say `your IT team`.

- [ ] **Red:**
  - `Home shows the band with the app name, greeting and partner line`.
  - `Home shows a tile only for an available capability` (assistant `off` → no assistant tile; requests `off` → no request tiles).
  - `Home shows the computer name with a Copy button that copies it`.
  - `Home fits 360x520 with a 60-character name and no logo`: the name has `truncate`, the logo slot shows the first letter of the partner name, and no element has a fixed width above 360.
  - `Home renders without a prompt identity` (default band, "your IT team" variants).
  - Rust: `os_account_drops_real_name_equal_to_username`.
- [ ] **Run:** `cd apps/helper && npx vitest run src/home`; `cargo test --lib os_account` → FAIL.
- [ ] **Green:** the band uses `--ws-band-bg`/`--ws-band-fg`. The computer card shows the name, signed-in account and system from what Assist already has (`agentConfig`, `get_os_account`, the existing `/helper/device-info`); Task 12 adds the rest.
- [ ] **Run** → PASS.
- [ ] **Commit:** `feat(helper): Home screen (W01)`.

### Task 5: Welcome

**Files:**
- Create: `apps/helper/src/welcome/Welcome.tsx` (+ test), `apps/helper/src/welcome/TrayHint.tsx` (one inline SVG per OS)
- Modify: `apps/helper/src/App.tsx` (delete `UsernamePrompt`, lines 7–49 and 120–121), `apps/helper/src/stores/chatStore.ts:503,629-630,692` (drop the typed name; `username` is the OS account), locale files (8; remove `onboarding.*`)

**Interfaces:**
- Consumes: `useOsAccount` (Task 4), `sanitizeBranding` output (`welcomeTitle`, `welcomeMessage`).
- Produces: `WELCOME_SEEN_KEY = 'breeze-assist-welcome-seen'`; `useWelcome(): { open: boolean; show: () => void; dismiss: () => void }`. `open` starts true when the key is absent. `dismiss` writes `'1'`.
- Copy (English, exact): band `Welcome, {firstName}.` then `{partnerName} looks after this computer. This app is how you reach them.` Rows: `Ask the assistant`, `Reach a person`, `Messages from {partnerName}`. Button: `Get started`.
- The MSP's `welcomeTitle` replaces the first band line and `welcomeMessage` the second when set.
- The privacy line under the button is **not** shipped in W01. Its wording needs Todd's sign-off (§3.2); the slot is left empty until Task 37.

- [ ] **Red:**
  - `Welcome shows on first open and not after Get started`.
  - `What is this app? reopens Welcome`.
  - `Welcome uses the MSP's welcomeTitle and welcomeMessage when set`.
  - `the tray hint matches the OS` (Windows, macOS, Linux each pick their own picture).
  - `Assist no longer asks for a name` (no `UsernamePrompt`, and `chatStore` no longer reads `breeze-helper-username`).
  - `the Reach a person row is hidden while requests are off`.
- [ ] **Run:** `cd apps/helper && npx vitest run src/welcome src/stores/chatStore.test.ts src/App` → FAIL.
- [ ] **Green:** `chatStore` keeps sending `helperUser` (the OS username) until Task 20 makes the server ignore it. A stored `breeze-helper-username` is deleted on start.
- [ ] **Run** → PASS.
- [ ] **Commit:** `feat(helper): Welcome screen replaces the name prompt (W01)`.

### Task 6: Assistant empty state, and the approval popup removed

**Files:**
- Create: `apps/helper/src/assistant/SuggestedPrompts.tsx` (+ test)
- Modify: `apps/helper/src/components/shell/ChatView.tsx:251-259`, `apps/helper/src/components/shell/AppShell.tsx:119,229,661-667` (delete `ToolApprovalPopup`), `apps/helper/src/stores/chatStore.ts:939-946` (delete `approveExecution` and `pendingApproval`), locale files (8)
- Delete: `apps/helper/src/components/shell/ToolApprovalPopup.test.tsx`

**Interfaces:**
- Produces: `SUGGESTED_PROMPT_KEYS = ['chat.suggest.slow', 'chat.suggest.printer', 'chat.suggest.password', 'chat.suggest.wifi'] as const`. English: `My computer is slow`, `I can't print`, `I need to reset a password`, `The Wi-Fi keeps dropping`. Pressing one sends it as the first message.
- The API no longer has the approve route (`apps/api/src/routes/helper/helperApprove.removed.test.ts:159` pins the 404). The popup is removed, not repaired. On an `approval_required` stream event the chat shows one line: `This step needs approval from {partnerName}.`

- [ ] **Red:** `the empty chat shows four suggested prompts and sends the one pressed`; `approval_required shows the approval line and no Allow or Deny button`; `chatStore has no approveExecution`.
- [ ] **Run:** `cd apps/helper && npx vitest run src/assistant src/components/shell/ChatView.test.tsx src/stores/chatStore.test.ts` → FAIL.
- [ ] **Green** → **Run** → PASS.
- [ ] **Commit:** `feat(helper): suggested prompts; remove the dead approval popup (W01)`.

### Task 7: Restyle, accessibility and size pass

**Files:**
- Modify: `apps/helper/src/styles.css` (remove the legacy `:root` aliases at 86–127 once nothing reads `--helper-*`), the components from Tasks 3–6, `apps/helper/src/prompt/prompt.css` (reference only), `apps/helper/src-tauri/src/lib.rs:2007-2032` (window size stays 920×640, minimum 360×520)
- Create: `apps/helper/src/shell/a11y.test.tsx`

- [ ] **Red:**
  - `every tab and tile is reachable by keyboard in visual order`.
  - `the tab bar exposes role=tablist with one selected tab`.
  - `forced-colors: band, tiles and focus rings use system colours` (a CSS-source test that the new stylesheets have a `@media (forced-colors: active)` block covering `.ws-band`, `.ws-tile` and `:focus-visible`).
  - `no component under src/home, src/shell, src/welcome, src/assistant, src/computer uses an inline colour or a --helper-* variable` (source scan).
- [ ] **Run:** `cd apps/helper && npx vitest run src/shell/a11y.test.tsx` → FAIL.
- [ ] **Green:** follow the patterns in `apps/helper/src/prompt/prompt.css:18-67`. Then check by hand with `pnpm --filter breeze-helper dev` at 360×520, 720×600 and 920×640, in light, dark and with a brand colour, and attach the six screenshots to the PR.
- [ ] **Run** → PASS; the whole Assist suite → PASS (`cd apps/helper && npx vitest run`).
- [ ] **Commit:** `feat(helper): restyle and accessibility pass for the main window (W01)`.

---

## Wave W02: This computer and contact

### Task 8: Confirm or fix #13016

**Files:** decided by the finding. Start at `apps/api/src/services/helperSettings.ts:109-157`, `apps/api/src/routes/agents/heartbeat.ts:3091,3420`, `agent/internal/heartbeat/retain_state.go:135`, `agent/internal/helper/manager.go:384-781`, `apps/helper/src-tauri/src/lib.rs:2173-2195`.

- [ ] **Reproduce** on a lab Windows VM and the lab Mac with a `pnpm wt-stack` stack: change `showDeviceInfo` and `portalUrl` in a policy assigned at partner level, then at org level. Record for each hop whether the value arrived: effective configuration, the heartbeat response, `helper_config.yaml`, the tray menu.
- [ ] **Red:** write the failing test at the first hop that drops the value (an integration test for the resolver, a Go test for `Apply`, or a Rust test for the reload).
- [ ] **Green** → **Run** → PASS. If every hop works, close #13016 with the recorded evidence and write no code.
- [ ] **Commit:** `fix(helper): Assist policy settings reach the device (#13016)`.

### Task 9: Assist policy fields

**Files:**
- Create: `packages/shared/src/validators/helperPolicySettings.ts` (+ `.test.ts`)
- Modify:
  - `packages/shared/src/index.ts`
  - `apps/api/src/services/helperSettings.ts:57,84,109-133`
  - `apps/api/src/routes/configurationPolicies/featureLinks.ts:282,698` (validate beside `brandingWriteError`)
  - `apps/api/src/services/aiToolsConfigPolicy.ts:238,1486` (tool description and validation)
  - `agent/internal/heartbeat/heartbeat.go:436` (`HelperSettings`), `agent/internal/helper/manager.go:33,47,707` (`Settings`, `Config`, `settingsToConfig`)
  - `apps/helper/src-tauri/src/lib.rs:265` (`HelperConfig`)
  - `apps/web/src/components/configurationPolicies/featureTabs/HelperTab.tsx`, `apps/web/src/locales/<8>/policies.json`
- Test: `apps/api/src/services/helperSettings.test.ts`, `apps/api/src/__tests__/integration/helperPolicyResolution.integration.test.ts`, `agent/internal/helper/manager_test.go`, `HelperTab.test.tsx`

**Interfaces:**
- Produces:
  ```ts
  export const ASSIST_FIRST_TABS = ['home', 'assistant', 'requests', 'computer'] as const;
  export const assistCustomLinkSchema = z.object({
    label: z.string().trim().min(1).max(40),
    url: z.string().url().max(500).refine((u) => u.startsWith('https://')),
  });
  export const helperInlineSettingsSchema; // passthrough for today's fields, plus:
  //   assistantEnabled?: boolean      (default true)
  //   firstTab?: AssistFirstTab       (default 'home')
  //   firstRunNotice?: boolean        (default false)
  //   customLinks?: AssistCustomLink[] (max 8, default [])
  ```
  `HelperSettings` gains the same four fields. `helper_config.yaml` gains `assistant_enabled`, `first_tab`, `first_run_notice` and `custom_links` (list of `{label, url}`).
- The name `helperInlineSettingsSchema` is the one the Wisp-on-device plan Task 1 uses; that task extends this schema.
- Web in this task: the `Assistant` switch and the `Tab that opens first` select. `showRequestSupport` is relabelled `Requests in Assist`, and `showDeviceInfo` is relabelled `This computer tab`. The controls for custom links and the first-run notice arrive with their consumers (Tasks 14 and 15).

- [ ] **Red:**
  - Shared: `rejects an http custom link`; `rejects a ninth custom link`; `rejects firstTab 'files'`; `defaults leave old inline settings valid`.
  - API: `helperSettingsFromRows resolves the four new fields by level then priority`; `featureLinks rejects helper inline settings with a javascript: link` → 400.
  - Go: `TestSettingsToConfig_CarriesAssistFields`; `TestHelperSettings_UnknownFieldsIgnored` (decodes a payload with an extra field into today's struct, proving an older agent tolerates the new fields).
  - Rust: `helper_config_defaults_new_fields` (a YAML without them → assistant on, first tab home, notice off, no links).
  - Web: `saves assistantEnabled and firstTab into inline settings`; `relabels the two existing switches`.
- [ ] **Run:** the five commands → FAIL.
- [ ] **Green:** if `TestHelperSettings_UnknownFieldsIgnored` fails, send the new fields only when `compareAgentVersions(agentVersion, <first version with this change>) >= 0` (`apps/api/src/services/agentEditionCompat.ts:48`).
- [ ] **Run** → PASS; typecheck → exit 0.
- [ ] **Commit:** `feat(helper): assistant switch and first-tab setting (W02)`. PR body: the §8 rows for both.

### Task 10: Support contact and hours in the device identity

**Files:**
- Modify:
  - `packages/shared/src/types/index.ts:828` (`PartnerSettings.contact`), `apps/api/src/routes/orgs.ts:813` (schema), `packages/shared/src/settings/partnerSettingsCatalog.ts`
  - `apps/web/src/components/settings/PartnerCompanyTab.tsx:176-189` (+ test), `apps/web/src/components/settings/OrgPortalSettingsEditor.tsx:505-516` (a line under the two fields), web locale files (8)
  - `apps/api/src/routes/portal/branding.ts:21-38` (`withPartnerDefaults`), `apps/api/src/services/portalCustomCss.ts:84`
  - `packages/shared/src/promptCatalog/identity.ts:41` (`promptIdentityBlockSchema`), `apps/api/src/services/promptIdentity.ts:47-69,97,280`, `apps/api/src/services/businessCalendars/resolve.ts`
  - `agent/internal/promptidentity/store.go:93` (`HeartbeatBlock`, `ProtocolVersion` 1 → 2), `agent/internal/ipc/prompt.go:316` (`PromptBrandingSync`), `agent/internal/prompthost/branding.go:67`
  - `apps/helper/src-tauri/src/ipc/prompt.rs:1246,1287`, `apps/helper/src/prompt/identity.ts` (`PromptIdentityWire`)
- Test: `apps/api/src/services/promptIdentity.test.ts`, `apps/api/src/routes/portal/branding.test.ts`, `agent/internal/promptidentity/store_test.go`, `PartnerCompanyTab.test.tsx`

**Interfaces:**
- **Setting.** `PartnerSettings.contact` gains `supportPhone?: string` (max 50) and `supportEmail?: string` (email, max 255), edited on Settings → Partner → Company beside the company phone and email. Blank falls back to `contact.phone` and `contact.email`. *Plan call: the spec put these under Branding; the partner contact already lives on the Company tab, and one concept has one home.*
- **Resolver.** `resolvePartnerSupportContact(settings: PartnerSettings): { phone: string | null; email: string | null }` in `apps/api/src/services/promptIdentity.ts`.
- **Portal.** `withPartnerDefaults` fills `supportEmail` and `supportPhone` from that resolver when the org's `portal_branding` values are empty.
- **Device.** The identity block (version 2) gains:
  ```ts
  support?: {
    phone?: string;   // max 50
    email?: string;   // max 255
    hours?: { timezone: string; days: Array<{ day: 1|2|3|4|5|6|7; open: string; close: string }> }; // HH:MM, max 14 entries
  }
  ```
  It carries the partner's values only. An org-level editor cannot change it (§8); the org editor shows `Devices show {partnerName}'s support contact, set in partner settings.` under its two fields.
- **Hours** come from the partner's default business calendar only. Add `resolvePartnerDefaultCalendar(db, partnerId): Promise<ResolvedBusinessCalendar>` beside `resolveBusinessCalendar` (`resolve.ts:35`); no calendar means no `hours` key.
- The API sends `support` only when the agent reports `promptIdentityProtocolVersion >= 2` (`apps/api/src/routes/agents/heartbeat.ts:3307`).
- `PromptIdentityWire` gains `support: { phone: string | null; email: string | null; hours: … | null } | null`.

- [ ] **Red:**
  - API: `support contact falls back to the company phone and email`; `the identity block carries the partner contact even when the org has its own portal contact`; `no support block for an agent at protocol version 1`; `portal branding falls back to the partner support contact when the org has none`; `every catalog entry has a binding` stays green with the two new entries (`apps/api/src/services/partnerSettingsInheritance/bindings.test.ts`).
  - Go: `TestStore_PersistsSupportBlock`; `TestStore_RejectsOversizedSupportFields`; `TestBrandingSync_CarriesSupport`.
  - Rust: `branding_sync_keeps_support_contact`.
  - Web: `Company tab saves the support phone and email`.
- [ ] **Run** → FAIL. **Green** → **Run** → PASS; typecheck → exit 0.
- [ ] **Commit:** `feat(helper): partner support contact and hours on the device (W02)`. PR body: the §8 row, with the home corrected to Company.

### Task 11: Local system details

**Files:**
- Create: `apps/helper/src-tauri/src/this_computer.rs` (inline tests)
- Modify: `apps/helper/src-tauri/Cargo.toml` (`sysinfo`, pinned exactly), `apps/helper/src-tauri/src/lib.rs:1960-1991` (handler list), `apps/api/src/routes/helper/index.ts:648` (`/device-info`)
- Test: `apps/api/src/routes/helper/index.test.ts`

**Interfaces:**
- Produces:
  ```rust
  pub struct Volume { pub mount: String, pub total_bytes: u64, pub free_bytes: u64 }
  pub struct ThisComputer {
      pub name: String,
      pub account: OsAccount,            // Task 4
      pub ip_addresses: Vec<String>,     // non-loopback, non-link-local; IPv4 first
      pub os_name: String,
      pub os_version: String,
      pub model: Option<String>,
      pub serial: Option<String>,
      pub last_restart: Option<String>,  // RFC 3339
      pub storage: Vec<Volume>,          // fixed disks only
      pub memory_total_bytes: u64,
  }
  #[tauri::command] pub fn get_this_computer(window: tauri::Window) -> Result<ThisComputer, String>
  ```
- Model and serial, by OS:
  - Windows: model from `HKLM\HARDWARE\DESCRIPTION\System\BIOS\SystemProductName`; serial `None`.
  - macOS: `sysctl -n hw.model`, and `IOPlatformSerialNumber` from `ioreg -rd1 -c IOPlatformExpertDevice`.
  - Linux: `/sys/class/dmi/id/product_name`; serial `None`.
  - A `None` is filled from the server by Task 12.
- `GET /helper/device-info` gains `serialNumber: string | null`, `model: string | null` and `manufacturer: string | null` from the hardware inventory the device page reads.

- [ ] **Red:**
  - Rust: `ip_addresses_skip_loopback_and_link_local` (pure filter over a fixed list: `127.0.0.1`, `169.254.3.4`, `fe80::1`, `10.0.4.23`, `2001:db8::5` → `["10.0.4.23", "2001:db8::5"]`); `parse_ioreg_serial` (fixture string → `C02XK0AAJGH5`); `get_this_computer_is_denied_to_message_windows`.
  - API: `device-info returns serialNumber, model and manufacturer for the helper's own device only`.
- [ ] **Run:** `cargo test --lib this_computer`; `cd apps/api && npx vitest run src/routes/helper/index.test.ts` → FAIL.
- [ ] **Green** → **Run** → PASS; `privileged_commands_refuse_message_card_windows` → PASS.
- [ ] **Commit:** `feat(helper): read this computer's details locally (W02)`.

### Task 12: This computer tab, contact card, offline Home and server capabilities

**Files:**
- Create: `apps/helper/src/computer/useThisComputer.ts`, `apps/helper/src/computer/ContactCard.tsx`, `apps/helper/src/computer/copyDetails.ts`, `apps/helper/src/shell/capabilitiesStore.ts`, tests beside each
- Modify: `apps/helper/src/computer/ComputerTab.tsx`, `apps/helper/src/home/HomeTab.tsx`, `apps/helper/src/home/ComputerCard.tsx`, `apps/helper/src/shell/capabilities.ts`, `apps/helper/src/assistant/AssistantTab.tsx`, `apps/api/src/routes/helper/index.ts:684-754` (`/config`), locale files (8)
- Test: `apps/api/src/routes/helper/index.test.ts`

**Interfaces:**
- `GET /helper/config` gains:
  ```ts
  assistant: { state: 'on' | 'off' | 'paused' };  // off: assistantEnabled false, or AI not set up for the partner. paused: the org's AI allowance is used up.
  requests: { state: 'on' | 'off' };              // always 'off' until Task 24
  firstTab: 'home' | 'assistant' | 'requests' | 'computer';
  ```
- `useAssistCapabilities()` reads `capabilitiesStore`, which keeps the last answer in `localStorage['breeze-assist-capabilities']` and refreshes on start, on reconnect and every 5 minutes.
- `useThisComputer(): { local: ThisComputer | null; serial: string | null; model: string | null; lastCheckIn: string | null; online: boolean }`. Local values win. The server fills `None` values. The last server values are kept in `localStorage['breeze-assist-this-computer']`.
- `formatDetailsForCopy(c, labels): string` returns exactly these lines, omitting a line whose value is unknown:
  ```
  Computer: DANA-LT-042
  Signed in: Dana Lopez (dlopez)
  IP: 10.0.4.23
  System: Windows 11 23H2
  Model: HP EliteBook 840 G9
  Serial: 5CG1234XYZ
  Last restart: 2026-12-01 08:14
  Assist version: 0.130.0
  ```
- When the assistant is `paused`, the tab stays and says `The assistant isn't available right now.` with a `Send a request` button when requests are on (§3.1).

- [ ] **Red:**
  - `This computer shows the name large with Copy name and Copy all details`.
  - `This computer lists the account, IP addresses, serial, model, system, last restart, storage and memory, and the footer shows connection state, last check-in and the Assist version`.
  - `formatDetailsForCopy omits unknown lines and matches the fixed format` (the block above, exactly).
  - `the serial falls back to the server value and then to the last-known value offline`.
  - `the contact card shows name, phone, email and hours from the identity` and `is hidden when the identity has no support block`.
  - `Home shows the computer card and the phone number with no connection` (identity from Assist's last sync; `helper_fetch` rejects).
  - `Home shows the contact card in place of the request tiles when requests are off` (§5.6).
  - `Welcome hides the Ask the assistant row when the assistant is off`.
  - `the assistant tab and tile are hidden when the server says off`; `paused keeps the tab and shows the unavailable line`.
  - `the first tab follows the server's firstTab`.
  - API: `config reports assistant off when assistantEnabled is false`; `config reports paused when the org budget is exhausted`.
- [ ] **Run:** `cd apps/helper && npx vitest run src/computer src/home src/shell`; API unit → FAIL.
- [ ] **Green:** the budget check is the one `runHelperPreFlight` uses (`apps/api/src/routes/helper/index.ts:136`); call it, do not copy it. Hours render in the device's locale; when today has no entry the card says `Closed today`.
- [ ] **Run** → PASS.
- [ ] **Commit:** `feat(helper): This computer tab, contact card and offline Home (W02)`.

---

## Wave W03: Tray

### Task 13: MSP tray icon

**Files:**
- Modify:
  - `packages/shared/src/types/index.ts:756` (`InheritableBrandingSettings.trayIconUrl?`), `apps/api/src/routes/orgs.ts:938`, `packages/shared/src/settings/partnerSettingsCatalog.ts:320-324`
  - `apps/web/src/components/settings/PartnerBrandingTab.tsx:159` (+ test), `apps/web/src/lib/logoDataUrl.ts`, web locale files (8)
  - `packages/shared/src/promptCatalog/identity.ts:41`, `packages/shared/src/promptHost/schema.ts:274`, `apps/api/src/services/promptIdentity.ts:280-303`, `apps/api/src/routes/agents/promptIdentityLogo.ts:37`
  - `agent/internal/promptidentity/store.go:62-64,455,498` (`ProtocolVersion` 2 → 3), `agent/internal/heartbeat/prompt_identity.go:108-154`, `agent/internal/ipc/prompt.go:316`
  - `apps/helper/src-tauri/src/ipc/prompt.rs:1246-1484`, `apps/helper/src-tauri/src/lib.rs:2088` (tray setup), `apps/helper/src-tauri/Cargo.toml` (tauri feature `image-png`)
- Create: `apps/api/src/services/trayIcon.ts` (+ test), `apps/helper/src-tauri/src/tray_icon.rs` (inline tests)

**Interfaces:**
- `TRAY_ICON_MAX_BYTES = 65_536`, `TRAY_ICON_MIN_SIDE = 64`, PNG only.
- `validateTrayIconDataUrl(value: string): { ok: true; bytes: Buffer; sha256: string; side: number } | { ok: false; code: 'not_png' | 'not_square' | 'too_small' | 'too_large' }`. It reads the PNG header itself and trusts no declared type.
- The identity block (version 3) gains `trayIcon?: { sha256: string; bytes: number }`. Bytes come from `GET /agents/:id/prompt-identity/tray-icon?sha256=`. The agent stores them at `<data dir>/branding/tray.bin` and syncs them in `prompt_branding_sync` as `trayIcon { sha256, bytes, data }`.
- The tray icon is the partner's only. An org-level `portal_branding` logo never becomes a tray icon.
- Rust: `fn apply_tray_icon(app: &AppHandle, png: Option<&[u8]>)`. `None`, a decode failure or a sha mismatch restores `icons/icon.png` as a template image. A custom icon sets `icon_as_template(false)`.

- [ ] **Red:**
  - API: `validateTrayIconDataUrl` accepts a 64×64 PNG; rejects a JPEG renamed to PNG (`not_png`), a 64×32 PNG (`not_square`), a 32×32 PNG (`too_small`) and a 70 KB PNG (`too_large`). `saving partner branding with a bad tray icon returns 400`. `the tray-icon route serves bytes only for the announced sha256`. `no trayIcon block for an agent below protocol version 3`.
  - Go: `TestStore_FetchTrayIcon_VerifiesSha256AndPngMagic`; `TestStore_ClearsTrayIconWhenBlockOmitsIt`.
  - Rust: `tray_icon_falls_back_on_bad_png`; `tray_icon_falls_back_on_sha_mismatch`.
  - Web: `uploads a tray icon beside the logo and shows the size rule`; `rejects a non-square image before saving`.
- [ ] **Run** → FAIL. **Green** → **Run** → PASS; typecheck → exit 0.
- [ ] **Lab:** Windows 11, macOS (light and dark menu bar) and one Linux desktop each show the uploaded icon, and the Breeze icon again after it is removed. Screenshots in the PR.
- [ ] **Commit:** `feat(helper): MSP tray icon (W03)`. PR body: the §8 row.

### Task 14: Tray tooltip, menu and custom links

**Files:**
- Modify: `apps/helper/src-tauri/src/lib.rs:1756-1902,2088,2124-2165` (ids, labels, tooltip, menu events), `apps/helper/src-tauri/src/chrome.rs`, `packages/shared/src/promptCatalog/catalog/common.json` and the agent copy, `apps/web/src/components/configurationPolicies/featureTabs/HelperTab.tsx` (+ test), web locale files (8)
- Create: `apps/web/src/components/configurationPolicies/featureTabs/HelperCustomLinks.tsx` (+ test)

**Interfaces:**
- Menu ids, in order: `open_assist`, `send_request`, `my_requests`, `this_computer`, `open_portal`, `link_0` … `link_7`, `notifications`, `open_chat`. No Exit item.
  - `send_request` replaces `request_support` and shows when `show_request_support` is true. Until Task 26 it opens the assistant, as today.
  - `my_requests` is registered here and hidden until Task 35 gives it a count.
  - `this_computer` replaces `device_info`.
- New catalog keys: `tray.sendRequest` (`Send a request`), `tray.myRequests` (`My requests ({count})`), `tray.thisComputer` (`This computer`), `tray.tooltipNamed` (`{name} Support`).
- Tooltip: `tray.tooltipNamed` with `branding.display_name`, else `Breeze Assist`. The unread suffix from `chat_tooltip` (`lib.rs:1815`) is kept.
- `fn validate_custom_link_url(url: &str) -> bool`: `https` scheme, a host, no credentials. Links open with the shell `open` call used at `lib.rs:2152`.

- [ ] **Red:**
  - Rust: `tray_menu_ids_are_in_the_specified_order`; `custom_links_render_at_most_eight`; `custom_link_rejects_http_file_and_credentials` (`http://a.example`, `file:///etc/passwd`, `https://u:p@a.example` → false; `https://status.example.com/x` → true); `tooltip_uses_display_name_then_falls_back`.
  - Shared: the catalog parity tests (`packages/shared/src/promptCatalog/promptCatalog.test.ts:58,66,82`) pass with the four new keys in eight locales and the agent copy identical.
  - Web: `adds, edits and removes custom links up to eight`; `shows the https rule and refuses an http link`.
- [ ] **Run:** `cargo test --lib tray`; `cd packages/shared && npx vitest run src/promptCatalog`; web → FAIL.
- [ ] **Green** → **Run** → PASS.
- [ ] **Commit:** `feat(helper): tray tooltip, menu and custom links (W03)`. PR body: the §8 row for custom links.

### Task 15: First-run notice and the remaining names

**Files:**
- Modify: `apps/helper/src-tauri/Cargo.toml` (`tauri-plugin-notification`, pinned), `apps/helper/src-tauri/capabilities/default.json`, `apps/helper/src-tauri/src/lib.rs` (setup), `common.json` and the agent copy, `HelperTab.tsx` (+ test), web locale files (8), `apps/docs/src/content/docs/agents/helper.mdx` (names only)
- Create: `apps/helper/src-tauri/src/notify.rs` (inline tests)

**Interfaces:**
- `pub enum Notice { FirstRun, RequestReply }` and `pub fn show_notice(app: &AppHandle, notice: Notice, partner_name: Option<&str>)`. Text comes only from the catalog: `notify.firstRun.title` (`{name} Support is on this computer`), `notify.firstRun.body` (`Open it from the tray when you need help.`). Clicking it shows the main window on Welcome.
- The first-run notice is raised once per OS account: a marker file `first-run-notice` in the per-user app data directory. It is raised only when `first_run_notice` is true in `helper_config.yaml`.
- Web: the `First-run notice` switch, default off.
- Names (#11718): every string a person can read says "Breeze Assist". `productName`, the install directory, the MSI display name and the process name do not change (`apps/helper/src/i18n/installIdentityPin.test.ts:24` pins them).

- [ ] **Red:**
  - Rust: `first_run_notice_fires_once_per_account`; `first_run_notice_is_silent_when_the_setting_is_off`; `notice_text_comes_from_the_catalog_with_the_partner_name`.
  - Assist: `no locale file contains the word Helper` (all eight).
  - Web: `saves firstRunNotice into inline settings`.
- [ ] **Run** → FAIL. **Green** → **Run** → PASS; `installIdentityPin.test.ts` → PASS unchanged.
- [ ] **Lab:** the notice appears once on Windows, macOS and Linux, and never opens the window by itself.
- [ ] **Commit:** `feat(helper): first-run notice; user-visible names read Breeze Assist (W03)`. PR body: the §8 row. #11718 and #9849 stay open until the feature closes.

---

## Wave W04: Identity

This wave builds Tasks 3–5 of the Wisp-on-device plan with one change: ownership is a durable account key (§4). Names that plan uses are kept (`helper_principal_tokens`, `brz_p_`, `helperPrincipal`, `mintPrincipalToken`, `revokePrincipalTokens`, `lookupLivePrincipalToken`, `helper_principal_token`).

### Task 16: Credential table, service and rollout flag

**Files:**
- Create: `apps/api/migrations/<next>-helper-principal-tokens.sql`, `apps/api/src/db/schema/helperPrincipalTokens.ts`, `apps/api/src/services/helperPrincipalTokens.ts` (+ `.test.ts`), `apps/api/src/services/assistRollout.ts` (+ `.test.ts`), `apps/api/src/__tests__/integration/helperPrincipalTokens.integration.test.ts`
- Modify: the schema barrel; `apps/api/src/db/schema/devices.ts` (two columns); `apps/api/src/services/tenantCascade.ts:262`; `apps/api/src/services/orgMergeRegistry.ts:861`; `apps/api/src/services/tenantExportPolicyRegistry.ts:51,514`; `apps/api/src/services/deviceCascadeTables.ts:138`; `apps/api/src/routes/devices/core.ts:432` (`CORE_DEVICE_ORG_MOVE_DELETE_TABLES`); the install-boundary classification (`apps/api/src/__tests__/integration/installBoundaryContract.integration.test.ts:77`); `apps/api/src/config/validate.ts`; `.env.example`

**Interfaces:**
- **Table `helper_principal_tokens`** (device-scoped, denormalized `org_id`, forced RLS):
  - `id`, `org_id`, `device_id` (composite FK to `devices(id, org_id)`)
  - `agent_id varchar(64) not null` and `ownership_epoch int not null`, copied from the device at mint. Together they are the **install binding**: `devices.agent_id` changes on re-enrolment and on reattachment, and `devices.ownership_epoch` changes when the device changes hands.
  - `principal_key varchar(200) not null`, `principal_kind varchar(20) not null` CHECK in `windows_sid | macos_guid | linux_uid`
  - `display_username varchar(256)`, `win_session_id int`
  - `token_hash char(64) unique not null`, `issued_at`, `expires_at`, `revoked_at`, `revoke_reason varchar(40)`
  - Partial unique index on `(device_id, principal_key)` where `revoked_at IS NULL`.
- **Owner key format:** `win:<SID>`; `mac:<GeneratedUID>`; `lin:<uid>:<account epoch>` (Task 18 defines the epoch).
- **`devices` columns:** `assist_principal_protocol_version smallint not null default 0`; `assist_identity_enforced_at timestamptz`. Both are `included` in the export policy.
- **Dispositions:** rows are deleted on a device org move and on device delete; org merge `repoint`; export `excludedSensitive` for `token_hash`.
- **Service:**
  - `PRINCIPAL_TOKEN_TTL_MS = 60 * 60 * 1000`
  - `mintPrincipalToken(input: { deviceId: string; orgId: string; agentId: string; ownershipEpoch: number; principalKey: string; principalKind: 'windows_sid' | 'macos_guid' | 'linux_uid'; displayUsername: string | null; winSessionId: number | null }): Promise<{ id: string; token: string; expiresAt: Date }>`. It revokes the earlier live row for the key in the same transaction.
  - `revokePrincipalTokens(deviceId: string, opts: { issuanceId?: string; principalKey?: string; reason: 'session_ended' | 'device_moved' | 'reenrolled' | 'assist_disabled' | 'rotated' }): Promise<number>`. With `issuanceId` it revokes that row only, so a late logoff cannot revoke the credential that replaced it.
  - `lookupLivePrincipalToken(tokenHash: string): Promise<HelperPrincipalRow | null>`. Null when the row is revoked or expired, or when its `agent_id`, `ownership_epoch` or `org_id` differs from the device's current values.
- **Rollout** (`assistRollout.ts`, modelled on `apps/api/src/services/backupIndexDeltaFlag.ts`):
  - env `ASSIST_IDENTITY_ROLLOUT` and `ASSIST_REQUESTS_ROLLOUT` (`off | canary | on`, default `off`), with `ASSIST_IDENTITY_PARTNER_IDS` and `ASSIST_REQUESTS_PARTNER_IDS` (CSV of uuids).
  - `assistIdentityStage(partnerId: string | null): boolean`; `assistRequestsStage(partnerId: string | null): boolean`. `canary` is true only for a listed partner. Requests are never on where identity is off.
  - `deviceMayMint(device: { assistPrincipalProtocolVersion: number; assistIdentityEnforcedAt: Date | null }, partnerId: string | null): boolean` is `protocol >= 1 && (enforced || assistIdentityStage(partnerId))`.
  - `shouldEnforceAssistIdentity(device, partnerId): boolean` is `enforced == null && protocol >= 1 && assistIdentityStage(partnerId)`. Task 17 stamps `assist_identity_enforced_at` on the first heartbeat where it is true. The stamp is never cleared: not by a rollout rollback, an agent downgrade or a restart (§4).

- [ ] **Red:**
  - Unit: `mint returns a brz_p_ token and stores only its sha256`; `mint revokes the earlier live token for the same key`; `revoke by issuance id leaves the replacement live`; `lookup returns null after expiry, revoke, a new agent id, a new ownership epoch or an org change`; `canary is on only for a listed partner`; `requests are off wherever identity is off`; `an enforced device may mint with the rollout off`; `a device at protocol 0 may not mint even when enforced`; `validate rejects ASSIST_IDENTITY_ROLLOUT=maybe at boot`.
  - Integration: `one live token per device and owner (unique index)`; `RLS hides another org's tokens`; `device org move deletes the tokens`; `device delete removes the tokens`.
- [ ] **Run** → FAIL.
- [ ] **Green:** migration, schema, service, flag and the registrations.
- [ ] **Run** → PASS; `tenantCascade`, `orgMergeRegistry`, `tenant-export-policy`, `tenantExportErasureRoundtrip` and `installBoundaryContract` integration suites → PASS; `cascadeDelete.test.ts` and `moveOrg.coverage.test.ts` → PASS; `pnpm db:check-drift` → clean.
- [ ] **Commit:** `feat(helper): per-person Assist credentials, table and service (W04)`.

### Task 17: The agent's mint and revoke routes, and enforcement

**Files:**
- Create: `apps/api/src/routes/agents/assistCredentials.ts` (+ `.test.ts`)
- Modify: `apps/api/src/routes/agents/index.ts:109` (mount), `apps/api/src/routes/agents/heartbeat.ts:1240-1275` (capability claim and the enforcement stamp), `:3413-3432` (response), `apps/api/src/routes/agents/enrollmentDeviceWrite.ts:130` (revoke on re-enrolment), `apps/api/src/services/deviceReattach/confirm.ts:363` (revoke on reattachment), `apps/api/src/services/helperSettings.ts:281` (revoke when Assist is turned off)

**Interfaces:**
- Consumes: Task 16.
- `POST /agents/:id/assist-credentials`, body `{ principalKey: string; principalKind: 'windows_sid' | 'macos_guid' | 'linux_uid'; displayUsername?: string; winSessionId?: number }` → `201 { issuanceId: string; token: string; expiresAt: string }`.
  - It accepts only the agent's **current** credential, compared under the device row lock the way the rotate-token route does (`apps/api/src/routes/agents/token.ts:143,244`). A previous or pending-rotation credential is refused.
  - `403 { code: 'assist_identity_off' }` when `deviceMayMint` is false, or Assist is disabled for the device.
  - `400` when the key does not match its kind (`win:` with `windows_sid`, and so on).
  - Rate limit `assist_mint:<deviceId>`, 60 per hour (`rateLimiter`, `apps/api/src/services/rate-limit.ts:114`).
- `POST /agents/:id/assist-credentials/revoke`, body `{ issuanceId: string; reason: 'session_ended' }` → `204`.
- The heartbeat:
  - stores `securityCapabilities.assistPrincipalProtocolVersion` (0 or 1) into `devices.assist_principal_protocol_version`;
  - stamps `devices.assist_identity_enforced_at = now()` when `shouldEnforceAssistIdentity` is true. From that heartbeat on, a per-device credential is refused on personal routes (Task 20), whether or not a credential has been minted yet;
  - returns `assistIdentity?: { mint: boolean }` (`deviceMayMint`), only to a device that reports version 1.
- *Plan call: mint and revoke are HTTPS routes, not the WebSocket frames the Wisp-on-device plan sketched. A credential never travels over the agent socket today; request and response with retry is what the rotate-token route does.*

- [ ] **Red:**
  - `mints only for the device the agent credential belongs to` (another device's id in the path → 404).
  - `refuses a previous or pending-rotation agent credential`.
  - `refuses with assist_identity_off when the partner is not in the rollout and the device is not enforced`.
  - `refuses a principalKey that does not match its kind`.
  - `the 61st mint in an hour is rate limited`.
  - `revoke by issuance id leaves a newer credential for the same owner live`.
  - `re-enrolment, reattachment and turning Assist off each revoke every token for the device`.
  - `the first capable heartbeat in a rollout partner stamps enforcement, and a later rollback does not clear it`.
  - `a version-0 agent is never enforced and gets no assistIdentity block`.
- [ ] **Run:** `cd apps/api && npx vitest run src/routes/agents/assistCredentials.test.ts src/routes/agents/heartbeat` → FAIL.
- [ ] **Green** → **Run** → PASS; typecheck → exit 0.
- [ ] **Commit:** `feat(agents): mint and revoke Assist credentials for an attested account (W04)`.

### Task 18: The agent mints for verified sessions

**Files:**
- Create: `agent/internal/heartbeat/principal_tokens.go` (+ `_test.go`), `agent/internal/sessionbroker/owner_key.go`, `owner_key_windows.go`, `owner_key_darwin.go`, `owner_key_linux.go` (+ tests)
- Modify: `agent/internal/ipc/message.go` (new type), `agent/internal/heartbeat/heartbeat.go:300-365` (`AssistPrincipalProtocolVersion`), `:390` (`HeartbeatResponse.AssistIdentity`), `:1616-1617` (hooks), `:7796-7811` (beside `pushHelperToken`), `:9607` (advertise 1), `agent/internal/sessionbroker/broker.go:4023` (`shouldForwardUnsolicitedHelperMessage`, no change expected), `agent/internal/sessionbroker/session.go:35`

**Interfaces:**
- IPC agent → Assist: `ipc.TypeHelperPrincipalToken = "helper_principal_token"`, payload `HelperPrincipalToken { Token string; ExpiresAt string; DisplayName string }`. An empty `Token` means "you have no credential now".
- `ipc.AuthRequest` gains `PrincipalTokenProtocolVersion int` (JSON `principalTokenProtocolVersion`), stored on the session. Task 19 makes Assist send 1.
- `func (b *Broker) OwnerKeyForSession(s *Session) (key string, kind string, display string, ok bool)`:
  - Windows: `ok` only when `s.WinSessionVerified` and `SessionInConsoleSession(s)`. Key `win:` + `s.IdentityKey` (the SID). Display from the agent's own SID lookup, never `AuthRequest.Username`.
  - macOS: key `mac:` + the account's `GeneratedUID` (`dscl . -read /Users/<name> GeneratedUID`, with the name resolved from the kernel-reported uid).
  - Linux: key `lin:<uid>:<epoch>`. The epoch is a random UUID the agent stores in `<data dir>/assist-accounts.json` (mode 0600) against `(uid, username, home directory inode)`. A change to any of the three gets a new epoch. A lost file gives every account a new epoch, which hides old data and never exposes it.
- The agent mints when all hold: the session has the `assist` scope and advertised `principalTokenProtocolVersion >= 1`, `OwnerKeyForSession` is ok, and the last heartbeat said `assistIdentity.mint`. An older Assist build is never minted for, so it never causes enforcement (Task 16). It refreshes at 80 % of the TTL, and calls revoke from the session-closed handler.
- The agent reports `assistPrincipalProtocolVersion: 1` only when the installed Assist build is at or above the first build that contains Task 19. It already tracks the installed build to drive upgrades (`agent/internal/helper/`, `pendingHelperVersion`); confirm the exact source at wave start. This keeps a device with an older Assist from being enforced before it can receive a credential.
- It keeps the `issuanceId` of each session's credential and sends it on revoke.
- When a mint or refresh fails, the agent pushes an empty `Token` once the current one has expired and retries with backoff (10 s, doubling to 5 min).
- *Plan call on Linux:* an account recreated with the same uid, name and home directory keeps its key. That account already inherits every file in the home directory, so Breeze does not claim a stronger boundary than the OS gives. The independent review argued for stronger evidence or no history on Linux; the W04 security review re-examines this.

- [ ] **Red:**
  - `TestOwnerKey_Windows_RejectsUnverifiedSession`; `TestOwnerKey_Windows_RejectsNonConsoleSession`; `TestOwnerKey_Windows_UsesSIDNotClientUsername`.
  - `TestOwnerKey_Darwin_UsesGeneratedUID` (fixture `dscl` output); `TestOwnerKey_Linux_NewEpochWhenUsernameChangesForSameUID`; `TestOwnerKey_Linux_NewEpochWhenHomeInodeChanges`; `TestOwnerKey_Linux_SameEpochAcrossRestarts`.
  - `TestCapabilities_ClaimsAssistPrincipalOnlyWithACapableAssistBuild`; `TestPrincipalTokens_RevokeSendsTheIssuanceID`.
  - `TestPrincipalTokens_MintsOnlyWhenHeartbeatAllows`; `TestPrincipalTokens_NeverMintsForASessionThatDidNotAdvertise`; `TestPrincipalTokens_RefreshAt80PercentTTL`; `TestPrincipalTokens_RevokeOnSessionClose`; `TestPrincipalTokens_PushedOnlyToOwningSession` (two sessions, two owners).
  - `TestPrincipalTokens_PushesEmptyTokenAfterExpiryWhenMintFails`.
- [ ] **Run:** `cd agent && go test -race ./internal/sessionbroker/... ./internal/heartbeat/... -run 'OwnerKey|PrincipalToken'` → FAIL.
- [ ] **Green** → **Run** → PASS; `go vet ./...` clean.
- [ ] **Commit:** `feat(agent): attested per-person Assist credentials (W04)`.

### Task 19: Assist holds the credential and picks it per route

**Files:**
- Modify: `apps/helper/src-tauri/src/ipc/client.rs:89,177,538-796` (advertise and handle), `apps/helper/src-tauri/src/ipc/token.rs`, `apps/helper/src-tauri/src/lib.rs:516,1477-1576` (`helper_fetch`), `:1960-1991`

**Interfaces:**
- The Rust `AuthRequest` (`client.rs:89`) sends `principalTokenProtocolVersion: 1` (the Go field is Task 18's).
- `pub struct PrincipalToken` in `ipc/token.rs`, in memory only: `set(token, expires_at, display_name)`, `clear()`, `get() -> Option<String>` (None once expired).
- `pub enum CredentialKind { Device, Principal }` and `pub fn credential_for_path(path: &str) -> CredentialKind`. `Principal` for a path that starts with `/api/v1/helper/chat/`, `/api/v1/helper/screenshots` or `/api/v1/helper/requests`; everything else is `Device`.
- `helper_fetch` on a `Principal` path:
  - with a credential → sends it;
  - without one, when the agent has ever delivered one in this run → returns `Err("principal_unavailable")` and sends nothing;
  - without one, on an agent that never delivered one → sends the device credential, as today.
- New command `principal_state(window) -> PrincipalState { status: 'ready' | 'unavailable' | 'not_supported', display_name: Option<String> }`, and the event `principal-updated`.

- [ ] **Red:**
  - `credential_for_path_table` (the three prefixes → Principal; `/api/v1/helper/config`, `/api/v1/helper/device-info`, `/api/v1/workspace/helper/search` → Device).
  - `personal_route_without_principal_token_sends_no_request` (a fake server asserts zero requests).
  - `principal_token_is_never_written_to_disk` (source scan of `token.rs` for file APIs).
  - `empty_token_frame_clears_the_credential`.
  - `expired_principal_token_is_not_sent`.
- [ ] **Run:** `cd apps/helper/src-tauri && cargo test --lib principal` → FAIL.
- [ ] **Green** → **Run** → PASS.
- [ ] **Commit:** `feat(helper): hold the per-person credential and select it per route (W04)`.

### Task 20: The API binds personal routes to the owner

**Files:**
- Create: `apps/api/src/middleware/helperPrincipalAuth.ts` (+ `.test.ts`), `apps/api/src/routes/helper/principalBinding.test.ts`, `apps/api/src/__tests__/integration/assistOwnerScope.integration.test.ts`
- Modify: `apps/api/src/middleware/helperAuth.ts:59-234`, `apps/api/src/routes/helper/index.ts:105-112,136-148,272,361,586,758,833,877,912,942`

**Interfaces:**
- Consumes: `lookupLivePrincipalToken` (Task 16).
- Context variable `helperPrincipal: { id: string; principalKey: string; principalKind: string; displayUsername: string | null } | null`.
- `helperAuth` accepts a `brz_p_` token: it finds the row, loads the device from it, then runs the same lifecycle, parked and enabled gates in the same order. A `brz_` device token sets `helperPrincipal = null`.
- `requireAssistPrincipal: MiddlewareHandler`, applied to every route under `/chat` and to `/screenshots`:
  - a principal → continue;
  - no principal and `device.assistIdentityEnforcedAt` set → `401 { code: 'principal_required' }`;
  - no principal on a device that is not enforced → continue (unchanged).
- With a principal, sessions store `contextSnapshot.principalKey`, and `helperOwnedSessionConditions(principalKey?: string)` adds equality on it. `helperUser` from the client is stored as display text and never filters (`:835-841` loses its filter when a principal is present).
- Sessions with no `principalKey` are not returned to a principal (§4: earlier conversations stop appearing).
- The Workspace extension's routes are untouched (`apps/api/src/extensions/gateway.ts:103-131`).

- [ ] **Red:**
  - `owner B sees none of owner A's assistant data`: `GET /chat/sessions`, `GET /chat/sessions/:id/messages`, `POST /chat/sessions/:id/messages`, `POST /chat/sessions/:id/tool-results`, `POST /screenshots`, `DELETE /chat/sessions/:id` and `POST /chat/sessions/:id/flag` each return 404 or an empty list.
  - `a device credential on an enforced device gets principal_required on every personal route`.
  - `a device credential on a device that is not enforced behaves as before` (the existing suite, unchanged).
  - `a typed helperUser never changes what a principal sees`.
  - `a session created before enforcement is not listed to any principal`.
  - `a credential minted before re-enrolment is refused` and `a credential minted before reattachment or an ownership change is refused` (integration).
  - `an enforced device refuses the device credential on personal routes before any credential has been minted`.
  - `a revoked credential is refused at tool-results mid-conversation`.
  - `a brz_p_ token passes the same parked and disabled gates as a device token`.
- [ ] **Run:** `cd apps/api && npx vitest run src/routes/helper src/middleware/helperPrincipalAuth.test.ts`; integration file → FAIL.
- [ ] **Green** → **Run** → PASS; `helperAuthLifecycle` and `helperSessionOwnerScope` integration suites stay green.
- [ ] **Commit:** `feat(helper): bind assistant routes to the attested account (W04)`.

### Task 21: Reconnecting states, plan amendment and release note

**Files:**
- Create: `apps/helper/src/shell/usePrincipal.ts` (+ test), `apps/helper/src/shell/Reconnecting.tsx`
- Modify: `apps/helper/src/assistant/AssistantTab.tsx`, `apps/helper/src/stores/chatStore.ts` (handle `principal_unavailable` and `401 principal_required`), locale files (8), `docs/superpowers/plans/ai-mcp/2026-11-07-wisp-on-device.md` (the pointer note), `docs/release-notes/next-release-draft.md`

**Interfaces:**
- `usePrincipal(): { status: 'ready' | 'unavailable' | 'not_supported'; displayName: string | null }` from `principal_state` and `principal-updated`.
- English copy: `Reconnecting to {partnerName}…` and `This will be back in a moment. You can still call {phone}.` (the second line only when a phone number is known).

- [ ] **Red:** `personal tabs show reconnecting when the credential is missing`; `Home and This computer render while the credential is missing`; `the assistant retries by itself when principal-updated says ready`; `not_supported keeps today's assistant behaviour`.
- [ ] **Run:** `cd apps/helper && npx vitest run src/shell src/assistant` → FAIL.
- [ ] **Green** → **Run** → PASS.
- [ ] **Check the Wisp-on-device plan pointer.** Its Tasks 3–5 already point here (amended with this plan). Update the note there with any name that changed during this wave, and confirm what that plan still owns: `portal_user_id`, `portal_auth_epoch`, `requireHelperPrincipalWhenWisp`, `revalidateDeviceDoorAuthority`.
- [ ] **Release note:** under its own heading, one line: `Breeze Assist ties assistant conversations to the signed-in account. Conversations from earlier versions no longer appear.`
- [ ] **Security review:** an independent review of Tasks 16–20 (minting, binding, the other-account check) before the wave merges. Findings stay out of the public PR.
- [ ] **Lab:** two accounts on one Windows PC, one Mac and one Linux desktop: each sees only its own conversations; stopping the agent shows Reconnecting within one TTL.
- [ ] **Commit:** `feat(helper): reconnecting states for personal tabs (W04)`.

---

## Wave W05: Requests

### Task 22: The `assist` ticket source

**Files:**
- Create: `apps/api/migrations/<next>-ticket-source-assist.sql`
- Modify:
  - `apps/api/src/db/schema/portal.ts:12`, `packages/shared/src/validators/tickets.ts:8`, `packages/shared/src/validators/ticketRouting.ts:52` (`max(6)` → `max(7)`)
  - `apps/api/src/routes/partnerApi/schemas.ts:719`, `apps/api/src/services/ticketRouting/match.ts:11`, `apps/api/src/services/aiToolSchemas.ts:161,2208`, `apps/api/src/services/aiAgentSdkTools.ts:6296`, `apps/api/src/services/aiToolsTicketRouting.ts:25`
  - `apps/api/src/services/ticketService.ts:130` (`TicketSystemSource` gains `'assist'`)
  - `packages/shared/src/types/ticketLinkProvenance.ts:11-24` (`DEVICE_LINK_SOURCES` and the self-trusted list gain `'assist'`), and its SQL CHECK
  - `apps/web/src/components/settings/ticketRoutingModel.ts:18`, `apps/web/src/locales/<8>/settings.json` (`ticketRouting.sources.assist`)
  - `apps/web/src/components/tickets/TicketDetailsSections.tsx:154`, `apps/web/src/locales/<8>/tickets.json`
  - the test mocks that hard-code the enum (`ticketService.test.ts:301`, `ticketEvents.test.ts:19`, `ticketEventsContract.test.ts:157`, `ticketType.test.ts:5`, `jobs/ticketNotifyWorker*.test.ts`)
  - `apps/docs/src/content/docs/features/webhooks.mdx:155`, `apps/docs/src/content/docs/reference/api.mdx:259-275`, `docs/release-notes/next-release-draft.md`
- Create: `apps/web/src/components/tickets/ticketSourceLabel.ts` (+ test)

**Interfaces:**
- Migration: `ALTER TYPE ticket_source ADD VALUE IF NOT EXISTS 'assist';` alone in its file (precedent `2027-02-06-110000-monitor-kind-disk-runway.sql`).
- A second file extends the provenance CHECK **and** its trigger (`apps/api/migrations/2027-02-08-100300-ticket-link-provenance.sql:82,187`). When a technician replaces the ticket's device, the trigger clears `assist` trust the same way it clears `technician` and `alert` trust.
- AI work admission (`apps/api/src/services/ticketWorkAdmission.ts:140`) is unchanged: a trusted device does not by itself admit AI work, because the requester is unverified. Import sources (`importedTicket.ts:28`) and Partner API writes (stamped `api`) are unchanged; only the Partner read enum grows.
- `ticketSourceLabel(source: string, t): string` maps the seven values to locale keys `tickets:source.<value>`; English for `assist` is `Breeze Assist`. An unknown value shows as-is.
- Routing rules can match the new source through the existing `matchSources`. "Stopping you from working" is not a routing fact in this feature; it already sets the priority, which rules can match.
- A device linked by an Assist request is trusted without a technician's confirmation, because the agent-issued credential proves which computer sent it. The requester stays `requesterVerification: 'none'`.

- [ ] **Red:** `ticketEnums.test.ts:24` (the validator equals the DB enum) fails until both sides have `assist`; `routing accepts seven match sources`; `ticketSourceLabel('assist')` → `'Breeze Assist'`; `Partner API ticket schema accepts source assist`; `isTrustedDeviceLink is true for source assist`; `replacing the device on an Assist ticket clears the assist trust` (integration); `AI work admission for an Assist ticket is the same as for an unverified requester`.
- [ ] **Run** → FAIL. **Green** → **Run** → PASS; the whole API unit suite → PASS (registry contract tests); `pnpm db:check-drift` → clean.
- [ ] **Commit:** `feat(tickets): assist ticket source (W05)`.

### Task 23: The request table

**Files:**
- Create: `apps/api/migrations/<next>-assist-requests.sql`, `apps/api/src/db/schema/assistRequests.ts`, `apps/api/src/__tests__/integration/assistRequestsTenancy.integration.test.ts`
- Modify:
  - the schema barrel; `apps/api/src/services/tenantCascade.ts:262`; `apps/api/src/services/orgMergeRegistry.ts:861` (`REPOINT_TABLES`); `apps/api/src/services/tenantExportPolicyRegistry.ts:51`
  - `apps/api/src/services/ticketOrgMoveLockOrder.ts:61,189` and its fixture (`ticketOrgMoveLockOrder.test.ts:161`); `apps/api/src/routes/devices/core.ts:487` (`CUSTOM_ORG_REWRITE_TABLES`); `apps/api/src/services/orgMoveParity.ts:99`
  - `apps/api/src/services/ticketChildWriters.ts:48` (`TICKET_CHILD_TABLES`, and every writer in `TICKET_CHILD_WRITERS` with the Drizzle name the scanner at `ticketChildWriters.contract.test.ts:33,279` looks for)
  - `apps/api/src/services/deviceOrgMove/moveDeviceOrgInTransaction.ts:222` (name the new FK in `SET CONSTRAINTS`), `:1137-1270` (the ticket-joined `UPDATE`); `apps/api/src/services/ticketService.ts:4294` (`moveTicketOrg` names the FK too)
  - the install-boundary classification (`installBoundaryContract.integration.test.ts:77`)
  - `apps/api/src/services/ticketMerge/eligibility.ts:51,100,147`, `errors.ts:79`, `execute.ts:239-247`, `repoint.ts:27,83`
- Test: `apps/api/src/services/ticketMerge/eligibility.test.ts`

**Interfaces:**
- **Table `assist_requests`** (a ticket child with a denormalized `org_id`; forced RLS):
  - `id`, `org_id`, `ticket_id uuid not null unique` (composite FK `(ticket_id, org_id)` → `tickets(id, org_id)`, `ON DELETE CASCADE`, `DEFERRABLE INITIALLY IMMEDIATE`, with a fixed constraint name both movers defer)
  - `origin_device_id uuid` (FK `devices(id) ON DELETE SET NULL`), `origin_agent_id varchar(64) not null`, `origin_ownership_epoch integer not null` (the device ownership epoch when sent)
  - `owner_key varchar(200) not null`, `owner_kind varchar(20) not null`, `owner_display_name varchar(256)`
  - `entry_point varchar(10) not null` CHECK in `form | chat`, `ai_session_id uuid` (FK `ai_sessions(id) ON DELETE SET NULL`)
  - `wants_person boolean not null default false`, `blocking boolean not null default false`, `contact_hint varchar(200)`
  - `client_nonce uuid not null`, unique on `(origin_agent_id, origin_ownership_epoch, owner_key, client_nonce)`
  - `folded_into_request_id uuid` (self FK, `ON DELETE SET NULL`)
  - `staff_activity_seq bigint not null default 0`, `read_seq bigint not null default 0`
  - `created_at timestamptz not null default now()`
  - Index on `(origin_device_id, origin_agent_id, origin_ownership_epoch, owner_key)`. Sequence `assist_request_activity_seq`.
- *Plan call: the column is `origin_device_id`, not `device_id`.* It records where the request was sent from and never changes. The row's org follows its ticket, so the table is a ticket child (`TICKET_ORG_DENORMALIZED_TABLES`, `TICKET_CHILD_ORG_REWRITE_LOCK_ORDER` and `CUSTOM_ORG_REWRITE_TABLES`, same relative order, **before** `ticket_attachments`, which Task 28 points at it). The device-delete coverage test scans column names, so `ON DELETE SET NULL` is what detaches the row.
- *Plan call: requests bind to the agent id and ownership epoch at creation.* Device moves, ticket moves and org merges update only the request’s `org_id`.
- **Dispositions:** org cascade delete; org merge `repoint` (a `follows-parent` row would keep the old `org_id` and fail its composite FK); export `included` for the scalar columns and `excludedSensitive` for `owner_key`, `client_nonce` and `contact_hint`; a device org move rewrites `org_id` through `ticket_id IN (SELECT id FROM tickets WHERE device_id = …)`; a ticket org move rewrites it in the ticket-child loop; device delete nulls `origin_device_id` and keeps the row.
- **Ticket merge.** `ticket_id` is unique, so the row is not repointed. When ticket S merges into D:
  - `MergeRefusalCode` gains `'MERGE_ASSIST_OWNER_MISMATCH'`. `evaluateMergeEligibility` refuses unless neither ticket has a request row, or both have one with equal, non-null `origin_device_id`, equal `origin_agent_id`, equal `origin_ownership_epoch` and equal `owner_key`. `execute.ts` re-checks it under both ticket locks.
  - S's row gets `folded_into_request_id = D's row`, and every row already folded into S is re-pointed to D, so a chain is never more than one step. `MERGED_TABLES` gains the table with that statement.
  - Folding and the refusal ship together in this task.

- [ ] **Red:**
  - Unit: `merge is refused when one ticket is an Assist request and the other is not`; `merge is refused for two requests of different owners, installs or devices, or with a null origin device`; `merge is allowed for two requests of one owner on one install`.
  - Integration: `RLS hides another org's requests`; `device org move takes the request row with its ticket`; `a ticket moved to another org takes its request row` (`moveTicketOrg`); `an org merge repoints the request row with its ticket`; `permanent device delete keeps the request and nulls origin_device_id`; `deleting the ticket deletes the request`; `a second row with the same install, owner and nonce violates the unique index`; `merging two requests of one owner folds the source row into the target and flattens an existing chain`.
- [ ] **Run** → FAIL. **Green** → **Run** → PASS; `ticketOrgMoveLockOrder.test.ts`, `moveOrg.coverage.test.ts`, `cascadeDelete.test.ts`, `ticketChildWriters.contract.test.ts`, `orgMerge.test.ts`, `installBoundaryContract` and the four tenancy integration suites → PASS; `pnpm db:check-drift` → clean.
- [ ] **Commit:** `feat(tickets): assist_requests table with forced RLS (W05)`.

### Task 24: Create and list

**Files:**
- Create: `packages/shared/src/validators/assistRequests.ts` (+ test), `packages/shared/src/utils/assistRequestSubject.ts` (+ test), `apps/api/src/services/assistRequests/{availability,create,list,access}.ts` (+ tests), `apps/api/src/routes/helper/requests.ts` (+ `.test.ts`)
- Modify: `apps/api/src/routes/helper/index.ts` (mount `/requests`; `/config`), `packages/shared/src/index.ts`, `apps/helper/tsconfig.json:23` and `apps/helper/promptCatalogAlias.ts` (an alias `@breeze-assist-subject`, declared the way `@breeze-brand-contrast` is; `src/prompt/catalogAlias.test.ts` pins the whitelist)

**Interfaces:**
- Consumes: `helperPrincipal` (Task 20), `assistRequestsStage` (Task 16), `createTicket` (`apps/api/src/services/ticketService.ts:1228`).
- Validators:
  ```ts
  export const assistRequestCreateSchema = z.object({
    entryPoint: z.enum(['form', 'chat']),
    text: z.string().trim().min(1).max(10_000),
    subject: z.string().trim().min(1).max(120).optional(),   // chat only
    blocking: z.boolean().default(false),
    wantsPerson: z.boolean().default(false),
    contactHint: z.string().trim().max(200).optional(),
    sessionId: z.string().uuid().optional(),                 // chat only
    clientNonce: z.string().uuid(),
  });
  export type AssistRequestState = 'open' | 'waiting' | 'done';
  export interface AssistRequestSummary {
    id: string; number: string; subject: string; state: AssistRequestState;
    createdAt: string; lastActivityAt: string; unread: boolean;
    // Author and time of the latest public, undeleted provider comment.
    lastReplyBy: string | null; lastReplyAt: string | null;
  }
  ```
- `subjectFromText(text: string): string` (shared, so Assist's Task 31 uses the same rule): the first non-empty line; when it is longer than 80 code points, cut at the last space at or before 80 and append `…`.
- `assistRequestsAvailability(device, partnerId, settings, principal): 'on' | 'off'` is `on` only when all hold: a principal is present, `assistRequestsStage(partnerId)`, `settings.showRequestSupport`, and service management is not off for the partner (`assertTicketCreationAllowed`, `apps/api/src/services/serviceManagement.ts:82`). `/helper/config` reports it in `requests.state`.
- `ownedRequestConditions(device, principal)`: `origin_device_id = device.id AND origin_agent_id = device.agentId AND origin_ownership_epoch = device.ownershipEpoch AND org_id = device.orgId AND owner_key = principal.principalKey`. Every read and write in Tasks 24–36 goes through it.
- **Database context.** Reads run in the helper's own context, with RLS as the floor. Writes (the ticket, the request row, replies, the reopen) run in one short system-context transaction, entered with `runOutsideDbContext`, after the owner check and re-checking it under the row lock. The `ticket_comments` INSERT policy admits a comment with no user only in system scope (`apps/api/migrations/2026-06-13-b-fk-child-rls-backstop.sql:233`), which is how the inbound-email writer already works.
- `POST /helper/requests` → `201 AssistRequestSummary` (or `200` with the first request on a repeated nonce).
  - Ticket: `createTicket({ source: 'assist', orgId, deviceId, subject, description: text, priority: blocking ? 'high' : 'normal', submitterName: assistDisplayName(principal.displayUsername), deviceLinkSource: 'assist' }, { kind: 'system', source: 'assist', name: assistDisplayName(principal.displayUsername) ?? 'Breeze Assist' })`. `requesterContactId`, `submittedBy` and `submitterEmail` stay unset.
  - `entryPoint: 'chat'` requires `sessionId` to be a session this owner owns (Task 20's conditions); otherwise 404.
  - Limits: 5 per 10 minutes per owner (`assist_req_create:<deviceId>:<ownerKey>`) and 20 per hour per device.
  - Unavailable → `403 { code: 'requests_unavailable' }`. Service management off → `409 { code: 'service_management_off' }`.
- `GET /helper/requests` → `{ requests: AssistRequestSummary[] }`, rows with `folded_into_request_id IS NULL`, newest activity first, at most 50.

- [ ] **Red:**
  - `subjectFromText`: `'Printer is offline\nIt started this morning'` → `'Printer is offline'`; a 100-character single line → 80 or fewer characters ending in `…` and cut at a space; `'\n\n  Hi  \n'` → `'Hi'`.
  - `a repeated create with the same nonce returns the first request` (one ticket in the DB).
  - `blocking true creates a high-priority ticket; false creates normal`.
  - `the ticket has source assist, the device, the agent-resolved name and no requester contact`.
  - `create is refused when requests are unavailable` (each of the four reasons).
  - `a chat create with another owner's sessionId returns 404`.
  - `the sixth create in ten minutes is rate limited`.
  - `list returns only this owner's requests on this install in the device's org`.
  - `a body field named ownerKey or deviceId is ignored`.
- [ ] **Run:** `cd apps/api && npx vitest run src/routes/helper/requests.test.ts src/services/assistRequests`; `cd packages/shared && npx vitest run src/validators/assistRequests.test.ts src/utils/assistRequestSubject.test.ts` → FAIL.
- [ ] **Green:** the insert of the request row and the ticket share one transaction; a unique violation on the nonce returns the existing row.
- [ ] **Run** → PASS; typecheck → exit 0.
- [ ] **Commit:** `feat(helper): create and list requests from Assist (W05)`.

### Task 25: Thread, reply, activity and read cursor

**Files:**
- Create: `apps/api/migrations/<next>-ticket-comments-client-nonce.sql`, `apps/api/src/services/assistRequests/{thread,reply,activity}.ts` (+ tests), `apps/api/src/__tests__/integration/assistRequestThread.integration.test.ts`
- Modify:
  - `apps/api/src/routes/helper/requests.ts`, `packages/shared/src/validators/assistRequests.ts`
  - `apps/api/src/db/schema/portal.ts:448-549` (`ticket_comments.client_nonce`), export policy contract test beside `apps/api/src/services/tenantExportPolicyRegistry.ts`
  - `apps/api/src/services/ticketService.ts:2824-2919` (`addTicketComment`), `:1763` (`changeTicketStatus`), `:4713`; `apps/api/src/services/inboundEmail/emailComments.ts:30`; `apps/api/src/services/ticketMerge/execute.ts:353`; `apps/api/src/services/ticketChildWriters.ts`
  - requester classification: `apps/web/src/components/tickets/TicketFeed.tsx:29`, `apps/portal/src/components/portal/TicketDetails.tsx:431`, `apps/api/src/services/aiAgents/runnerPrompt.ts:1986`, `apps/api/src/services/ticketService.ts:4713`

**Interfaces:**
- ```ts
  export interface AssistThreadMessage {
    id: string; from: 'you' | 'staff'; authorName: string | null; body: string; createdAt: string;
    attachments: Array<{ id: string; filename: string; contentType: string; byteSize: number }>;
  }
  export interface AssistRequestThread {
    request: AssistRequestSummary & { activitySeq: string };
    messages: AssistThreadMessage[];
    live: { name: string } | null;   // always null until Task 36
    cursor: string;
    truncated: boolean;
  }
  export const assistReplySchema = z.object({
    body: z.string().trim().max(10_000).default(''),
    attachmentIds: z.array(z.string().uuid()).max(5).default([]),
    clientNonce: z.string().uuid(),
  }).refine((v) => v.body.length > 0 || v.attachmentIds.length > 0);
  ```
- `GET /helper/requests/:id?since=<cursor>`:
  - A folded id opens the family thread and returns the head's request summary. The first message is the ticket description, `from: 'you'`.
  - Then comments where `is_public = true`, `deleted_at IS NULL` and `comment_type = 'comment'`, from this ticket and from the tickets of rows folded into this request, oldest first.
  - `from` is `'you'` for `author_type = 'assist'`, else `'staff'`. `authorName` for staff is the technician's display name.
  - Reading a folded ID returns the owned head in `request` and the family's public messages (§5.2).
  - The response window holds up to 500 messages, including the opening description and the newest 499 other visible messages in chronological order. `truncated` is true when older messages fall outside that window. A matching `since` cursor returns the following messages. A cursor outside the current window returns the window.
  - The list, thread and attachment download GETs share a limit of 120 views per minute per device and owner.
- `POST /helper/requests/:id/replies` uses the system-context transaction of Task 24. Verify the current device binding under `FOR SHARE`, then lock the ticket and its owned request row in that order.
  - Verify the current device binding under `FOR SHARE` before taking the ticket lock, then re-check the request ownership under lock. This order matches the device move.
  - Insert the comment with `authorType: 'assist'`, `isPublic: true`, `authorName: assistDisplayName(principal.displayUsername)`, `originPrincipalKind: 'user'` and `client_nonce`. The outbox row (`writeTicketCommentedOutbox`, `apps/api/src/services/ticketService.ts:461`) is written in the same transaction; the queue event follows the commit, as `announceCustomerComment` does (`:492`). It never calls `addTicketComment`, so it never stamps first response.
  - `ticket_comments.client_nonce uuid`, with a partial unique index on `(ticket_id, client_nonce) WHERE client_nonce IS NOT NULL`. A repeated nonce returns the first comment. Tenant export omits `ticket_comments` as a whole, including `client_nonce`.
  - On a `resolved` ticket: add the comment, then `changeTicketStatus(id, { status: 'open' }, {}, actor)`, as `reopenResolvedTicket` does (`apps/api/src/services/inboundEmail/inboundEmailService.ts:1145`).
  - On a `closed` ticket: create a new ticket (`source: 'assist'`, `continuationOfTicketId`, the body as its description) and a new request row with the same owner and origin, whose `client_nonce` is the reply's nonce. Set the old row's `folded_into_request_id` to the new row. The service-management check precedes ticket-number allocation. Publish the creation audit after commit and deliver the creation event from the committed outbox. When the reply carries attachments, add one requester comment with an empty body to the new ticket to hold them. Respond `201 { request: <new summary> }`.
  - For a folded request, follow the bounded chain through owned rows to the head. A chain outside the ownership predicate returns the standard 404. A replay of an accepted nonce returns the original comment or continuation. A fresh nonce returns `409 { code: 'request_moved', request: headSummary }` for the current owned head. This applies to closed continuations and merged source tickets.
  - On any other status the reply follows the inbound email path for that status.
  - Limit: 30 per 10 minutes per owner.
- **Staff activity.** `noteAssistStaffActivity(tx, ticketId): Promise<void>` in `activity.ts`:
  - With the writer's ticket row lock held, set `staff_activity_seq = nextval('assist_request_activity_seq')` on that ticket's unfolded request. An ordinary ticket matches zero rows. The ticket lock serializes activity on each request. Distinct requests can commit in either order, including within the same owner.
  - It is called in the writing transaction, never from an event subscriber, by exactly these writers:

    | Writer | Calls it when |
    |---|---|
    | `addTicketComment` | the comment is public, including comments from AI agents. On a folded request, the public comment appears in the head’s thread and preserves both the folded sequence and the head’s unread state |
    | `insertEmailAuthoredComment` | always (on an Assist ticket an emailed comment is someone else's, including a technician replying from Outlook) |
    | `changeTicketStatus` | the core status changes through a live writer, including system, automation and AI actors. The Assist requester's own reopen preserves the read state |
    | `mergeTickets` | public comments were moved into the destination ticket |
    | the Assist reply, the portal comment route, imports | never |

  - A relabel within the same core status preserves the sequence.
  - Each `ticket_comments` writer in `TICKET_CHILD_WRITERS` gains `assistActivity: 'bump' | 'none'`, and the contract test fails on a writer with no classification.
- `POST /helper/requests/:id/read`, body `{ throughSeq: string }`, sets `read_seq = GREATEST(read_seq, LEAST(throughSeq, staff_activity_seq))`. Assist sends the `activitySeq` of the thread it displayed. The write verifies the current device binding and updates the owned, unfolded request row. A folded id returns the same `409 request_moved` response as a reply. The read endpoint has a separate limit of 60 per minute per device and owner.
- `unread` in `AssistRequestSummary` is `staff_activity_seq > read_seq`.
- `author_type = 'assist'` is requester-side at the four sites listed under Files. `author_type` is a varchar with no CHECK.

- [ ] **Red:**
  - `owner B cannot read, reply to or download from owner A's request` (404 on each).
  - `an internal note, a deleted comment and a status-change entry never appear in the thread`.
  - `the thread starts with the description as a message from you`.
  - `a requester reply does not set first_response_at` (integration).
  - `a requester reply raises the same customer-comment event an email reply does` (compare with `portalReplyEvent.integration.test.ts`).
  - `a reply on a resolved request reopens the ticket and does not mark the request unread`.
  - `a reply on a closed request creates a linked request and the thread shows both as one conversation`; `the same closed-request reply sent twice creates one new ticket`.
  - `a fresh reply on a folded continuation or merged request returns the owned head`.
  - `two concurrent replies with different nonces to a closed request create one continuation and redirect the other reply`.
  - `a repeated reply with the same nonce adds one comment` (integration, against the unique index).
  - `an empty reply with no attachment is refused`.
  - `a public technician comment, an emailed comment and a technician status change each mark the request unread; an internal note and the requester's own reply do not`.
  - `a bulk status change and a public comment on its second ticket both commit` (integration, independent connections).
  - `two technicians commit replies to separate requests of one owner in reverse sequence order and both requests remain unread` (integration, independent connections with a read between commits).
  - `a relabel within one core status leaves staff activity unchanged`.
  - `read moves the cursor only as far as the sequence the client displayed`.
  - `every ticket_comments writer is classified for Assist activity` (contract).
  - Web: `the feed shows an assist comment on the requester side`. Portal: `an assist comment is shown as the requester's`.
- [ ] **Run** → FAIL. **Green** → **Run** → PASS; `ticketChildWriters.contract.test.ts` → PASS; typecheck → exit 0; `pnpm db:check-drift` → clean.
- [ ] **Commit:** `feat(helper): request thread, replies and unread state (W05)`.

### Task 26: Requests in Assist

**Files:**
- Create: `apps/helper/src/requests/{requestsStore.ts,RequestsTab.tsx,RequestList.tsx,RequestThread.tsx,SendRequestForm.tsx,stateLabel.ts}` and tests beside each
- Modify: `apps/helper/src/shell/tabs.ts`, `apps/helper/src/home/HomeTab.tsx`, `apps/helper/src/welcome/Welcome.tsx`, `apps/helper/src/components/shell/AppShell.tsx:536-549` (the request-support hash), `apps/helper/src-tauri/src/lib.rs:1110-1129,2125` (`send_request`, `open_request_support`), locale files (8)

**Interfaces:**
- Consumes: Tasks 24 and 25 over `helperRequest` (`apps/helper/src/lib/helperFetch.ts:75`).
- `useRequestsStore`: `{ requests, thread, draft, load(), open(id), send(input), reply(id, body), markRead(id, throughSeq) }`. `draft: { text: string; blocking: boolean | null; contactHint: string; clientNonce: string }` is kept in `sessionStorage['breeze-assist-request-draft']` until a send succeeds.
- Form copy (English, exact): `What do you need help with?`; `Is this stopping you from working?` with `Yes` / `No`; `Best way to reach you (optional)`; the sent-with strip `{computer} · {account} · {system}`; buttons `Send to {partnerName}` and `Cancel`.
- If a reply returns `409 request_moved`, keep the draft and resend the same body and nonce to the returned head. If marking a displayed request read returns `request_moved`, fetch and display the head before acknowledging the sequence shown there.
- State labels: `Open`, `Waiting on you`, `Done`.
- Thread lines: `You sent this request · {time} · {number}`; the reply box placeholder `Reply to {partnerName}…`.
- The tray's `send_request` and the remote-session pill's `report_problem` open the form (pre-filled with `chromeString('chrome.remoteReportDraft', …)` for the pill) when requests are `on`, and keep today's assistant behaviour when `off` (§3.3).

- [ ] **Red:**
  - `the form sends text, blocking and contact hint with a nonce and lands in the new thread`.
  - `Send is disabled until there is text and a Yes or No`.
  - `a failed send keeps the draft and the nonce` (reject once, then succeed: one `POST` body pair with equal nonces).
  - `the list shows Open, Waiting on you and Done from the server state`.
  - `the thread renders staff replies through the safe markdown path and never as HTML`.
  - `opening a thread marks it read through the sequence it displayed`.
  - `a folded reply preserves the draft and retries the same body and nonce on the head`.
  - `a folded read displays the head before marking its returned activity sequence read`.
  - `the Requests tab badge counts requests with unread replies`.
  - `Home shows the request tiles and My requests with the latest line when requests are on`.
  - `the request-support hash opens the form when requests are on and the assistant when off`.
  - Rust: `send_request_menu_emits_show_send_request`.
- [ ] **Run:** `cd apps/helper && npx vitest run src/requests src/home src/components/shell`; `cargo test --lib send_request` → FAIL.
- [ ] **Green** → **Run** → PASS.
- [ ] **Commit:** `feat(helper): Send a request and the Requests tab (W05)`.

### Task 27: The technician's view

**Files:**
- Modify: `apps/api/src/routes/tickets/tickets.ts:389-432,552-639` (list projection and detail decoration), `apps/web/src/components/tickets/ticketConfig.ts:5,83`, `apps/web/src/components/tickets/TicketRequesterBlock.tsx`, `apps/web/src/components/tickets/MergeTicketDialog.tsx`, web locale files (8)
- Test: `apps/api/src/routes/tickets/tickets.test.ts`, `TicketRequesterBlock.test.tsx`, `MergeTicketDialog.test.tsx`

**Interfaces:**
- List and detail gain `assist: { entryPoint: 'form' | 'chat'; wantsPerson: boolean; blocking: boolean; ownerDisplayName: string | null; deviceHostname: string | null; contactHint: string | null; hasConversation: boolean } | null`.
- On the old ticket of a continued or merged request, the technician view shows where the conversation continues so technicians can reply on the live ticket.
- Requester block line (English): `OS account {ownerDisplayName} on {deviceHostname}, confirmed by the Breeze agent. Not linked to a contact.` Below it, when present: `Best way to reach them: {contactHint}`. The contact picker stays, so a technician sets the contact by hand.
- The merge dialog explains the `MERGE_ASSIST_OWNER_MISMATCH` refusal from Task 23 (English): `A request sent from Breeze Assist can only be merged with another request from the same person on the same computer.`

- [ ] **Red:**
  - `ticket detail returns the assist block only for a ticket with a request row`.
  - Web: `the requester block shows the account line and the contact hint`; `the merge dialog explains MERGE_ASSIST_OWNER_MISMATCH`.
- [ ] **Run** → FAIL. **Green** → **Run** → PASS; typecheck → exit 0.
- [ ] **Lab:** with `ASSIST_REQUESTS_ROLLOUT=canary` for our tenant: send a request on Windows, macOS and Linux; reply as a technician; reply back; resolve; reply again; close; reply again. Record each step.
- [ ] **Commit:** `feat(tickets): show Assist requests to technicians and restrict merges (W05)`.

---

## Wave W06: Screenshots

### Task 28: Requester attachments in the API

**Files:**
- Create: `apps/api/migrations/<next>-ticket-attachments-assist-request.sql`, `apps/api/src/services/assistRequests/attachments.ts` (+ test)
- Modify: `apps/api/src/db/schema/ticketAttachments.ts:17`, `apps/api/src/routes/helper/requests.ts`, `apps/api/src/services/assistRequests/reply.ts`, `apps/api/src/services/tenantExportPolicyRegistry.ts` (the new column), `apps/api/src/routes/tickets/attachments.ts:403` (staff download unchanged; confirm)

**Interfaces:**
- `ticket_attachments.assist_request_id uuid` (FK `assist_requests(id) ON DELETE SET NULL`), with a partial index on `(assist_request_id, created_at) WHERE comment_id IS NULL`. `uploaded_by_user_id` is already nullable and stays null for these rows; `ticket_attachments_import_shape_chk` constrains only imported rows and is not changed. The job that reaps pending uploads after 24 hours must reap these too.
- `POST /helper/requests/:id/attachments` accepts raw bytes. `sniffAttachmentMime` identifies JPEG, PNG or WebP. The file may be at most 10 MiB, 16,384 pixels on each side and 100 megapixels. Store through `putBytes` with `assist_request_id` set and `comment_id` null. Each successful upload creates an attachment and returns `201 { id, filename, contentType, byteSize }`.
- Upload errors carry human-readable `error` text and a machine-readable `code`. Return `413 too_large` for byte size, `413 dimensions_too_large` for dimensions, `415 unsupported_type` for unsupported bytes or an unreadable image header, `429 rate_limited` for exhausted allowance and `503 storage_unavailable` when the allowance or object store is unavailable. Send `Retry-After` on 429 and `Retry-After: 30` when the allowance store is unavailable.
- Allow 30 upload attempts per minute per person on a device. Admit each upload against both rolling-hour allowances atomically. Each person on a device has 20 files and 50 MiB. The device shares 60 files and 150 MiB across its owners.
- In the reply transaction, claim every named attachment in one statement matching its ID, source request, source ticket, organization and pending state. A partial match rolls back the reply. An attachment-only reply creates a public comment with empty text. A closed-request reply returns `201 { request }` with the new head and attaches the images to its ticket. Download through the new request ID.
- A replay of an accepted reply nonce returns the accepted reply and preserves the original attachment set. To attach another pending image, send a new reply with a fresh nonce.
- The new column has tenant export classification `included`.
- `GET /helper/requests/:id/attachments/:attachmentId` serves the head’s own pending uploads and attachments on visible public comments of the head or its folded members. The member’s ticket must be visible. Downloads share the 120-per-minute view budget with list and thread reads. The thread lists attachments only on public replies.

- [ ] **Red:** `a PDF is refused even with an image content type`; `an 11 MiB upload is refused`; `a reply cannot claim another request's pending attachment`; `a reply naming one missing attachment is refused and claims none`; `a closed-request reply with a screenshot attaches it to the new ticket`; `an attachment on an internal note is never served to the requester`; `owner B cannot download owner A's attachment`; `the 21st upload in an hour is rate limited`; `a technician sees the requester's image in the ticket feed`; `a pending requester upload older than 24 hours is reaped`.
- [ ] **Run** → FAIL. **Green** → **Run** → PASS; export-policy integration suite → PASS; `pnpm db:check-drift` → clean.
- [ ] **Commit:** `feat(helper): requester screenshots on requests, API (W06)`.

### Task 29: Capture, paste, drop and preview in Assist

**Files:**
- Create: `apps/helper/src-tauri/src/capture.rs` (inline tests), `apps/helper/src/requests/{ScreenshotPicker.tsx,imagePrep.ts}` (+ tests)
- Modify: `apps/helper/src-tauri/Cargo.toml` (`xcap`, pinned), `apps/helper/src-tauri/src/lib.rs` (`HelperFetchRequest` gains `body_base64: Option<String>`; handler list), `apps/helper/src/requests/SendRequestForm.tsx`, `apps/helper/src/requests/RequestThread.tsx`, locale files (8)

**Interfaces:**
- `#[tauri::command] async fn capture_screen(app, window) -> Result<CapturedImage, String>` with `CapturedImage { png_base64: String, width: u32, height: u32 }`. It hides the main window, waits 300 ms, captures the display under the pointer, and shows the window again, even on failure.
- `#[tauri::command] fn capture_available(window) -> bool`. On macOS it is `CGPreflightScreenCaptureAccess()`; Assist never asks for the permission. On Linux under Wayland it is false.
- `prepareImage(file: Blob): Promise<{ blob: Blob; contentType: 'image/png' | 'image/jpeg'; width: number; height: number }>` scales the long side down to 2560 px and re-encodes as JPEG at quality 0.85 when the result would exceed 4 MiB.
- The picker shows the image for approval with `Attach` and `Remove` before anything is uploaded. Paste and drop work wherever the picker is shown.
- Create the request once, upload the approved image, then send the reply. If the upload or reply fails, open the thread with `Your request was sent. The screenshot was not.` and a `Try again` button. Assist keeps pending attachment IDs between upload and reply. The thread lists attachments on public replies only. An attachment-only reply creates a public comment with empty text.
- Each upload creates a new ID. Once Assist has that ID, `Try again` sends only the reply with the same ID and nonce. A replay returns the accepted reply with its original attachments. A subsequent reply that must attach a pending image uses a new nonce.
- On a closed request, `201 { request }` identifies the new head. Show that thread and use its request ID to download attachments from the new ticket. Downloads share the list and thread budget of 120 views per minute.
- Assist switches on the upload response’s `code`. Handle `413 too_large`, `413 dimensions_too_large`, `415 unsupported_type`, `429 rate_limited` and `503 storage_unavailable`. Honor `Retry-After` on 429 and the 30-second retry delay for allowance-store outages. The API identifies PNG, JPEG and WebP from their bytes and accepts up to 10 MiB, 16,384 pixels per side and 100 megapixels. The rolling-hour allowances are 20 files and 50 MiB per person on a device and 60 files and 150 MiB for everyone on the device.

- [ ] **Spike first (half a day):** confirm `xcap` passes the supply-chain review and captures on Windows 11, macOS with and without the permission, and X11. If it fails either check, ship this task with paste and drop only, drop `capture.rs`, and open a follow-up for capture through the agent's user helper.
- [ ] **Red:**
  - Rust: `capture_shows_the_window_again_after_a_failed_capture`; `capture_screen_is_denied_to_message_windows`; `helper_fetch_decodes_body_base64_to_bytes`.
  - Assist: `nothing is uploaded until Attach is pressed`; `pasting an image opens the preview`; `dropping a text file is ignored`; `prepareImage downsizes a 6000x4000 image to 2560 on the long side`; `the capture button is hidden when capture is unavailable and paste still works`; `a failed screenshot upload still opens the sent request with the retry line`.
- [ ] **Run** → FAIL.
- [ ] **Green** → **Run** → PASS. **Lab:** the three OSes; the Assist window is not in the picture.
- [ ] **Commit:** `feat(helper): attach a screenshot to a request (W06)`.

---

## Wave W07: Hand-off

### Task 30: The assistant proposes a request

**Files:**
- Create: `apps/api/src/services/assistRequests/proposeTool.ts` (+ test), `apps/helper/src/assistant/RequestProposalCard.tsx` (+ test)
- Modify: `apps/api/src/services/helperToolFilter.ts`, `apps/api/src/routes/helper/index.ts:100-121` (the helper MCP server factory), `apps/api/src/services/helperAiAgent.ts` (system prompt), `apps/api/src/services/llm/toolCapture/{surfaces.ts,promptFixtures.ts}`, `apps/helper/src/stores/chatStore.ts:361` (`processSSELines`), `apps/helper/src/components/shell/ChatView.tsx`, locale files (8)

**Interfaces:**
- Tool `propose_request { subject: string (max 120); summary: string (max 2,000); wantsPerson?: boolean }`. It writes nothing. It emits the stream event `request_proposal { proposalId, subject, summary, wantsPerson }` and returns `Shown to the person. It is not sent until they press Send. Do not say it was sent.`
- The tool is offered only when `assistRequestsAvailability` is `on` for the session's device and owner, at every permission level.
- System prompt additions: the partner name (`resolvePromptIdentity(orgId)`, `apps/api/src/services/promptIdentity.ts:97`), and one paragraph: propose a request when the problem is not solved after a real attempt or the person asks for a person; never claim a request exists.
- Card: the subject, the summary, the line `Included: this computer's name, your account name and this summary.`, and `Send`, `Edit`, `Not now`. `Send` calls `POST /helper/requests` with `entryPoint: 'chat'`, the session id and a fresh nonce, then opens the thread.
- The create route has no caller on the model's side: no tool calls it (§10).

- [ ] **Red:**
  - API: `propose_request writes no ticket and no request row`; `propose_request is absent when requests are unavailable`; `the helper prompt names the partner and forbids claiming a request was sent`; `no helper tool handler imports the create service` (source scan).
  - Assist: `a request_proposal event renders the card`; `Send posts entryPoint chat with the session id and opens the thread`; `Edit lets the person change subject and summary before sending`; `Not now dismisses the card and files nothing`.
- [ ] **Run** → FAIL. **Green** → **Run** → PASS; the tool-capture surface tests → PASS; typecheck → exit 0.
- [ ] **Commit:** `feat(helper): the assistant can propose a request (W07)`.

### Task 31: Talk to a person, badge and filter

**Files:**
- Modify: `apps/helper/src/assistant/AssistantTab.tsx`, `apps/helper/src/assistant/RequestProposalCard.tsx`, `packages/shared/src/validators/tickets.ts:280` (`listTicketsQuerySchema`), `apps/api/src/routes/tickets/tickets.ts:301-459`, `apps/web/src/components/tickets/TicketQueueList.tsx:67-98`, `apps/web/src/components/tickets/TicketQueueFilters.tsx:12`, `apps/web/src/components/tickets/TicketsPage.tsx:258-275`, `apps/web/src/components/tickets/TicketFocusHeader.tsx`, locale files (8 + 8)
- Create: `apps/helper/src/assistant/draftFromChat.ts` (+ test), `apps/web/src/components/tickets/TicketQueueFilters.test.tsx`

**Interfaces:**
- `draftFromChat(messages): { subject: string; summary: string }`: the subject is `subjectFromText` (Task 24, shared) of the first message the person wrote; the summary is their last three messages joined by blank lines, cut at 2,000 characters. No model call.
- `Talk to a person` sits in the assistant header when requests are `on`. With messages, it shows the proposal card from `draftFromChat` with `wantsPerson: true`. With an empty chat, it opens the Send a request form with `wantsPerson: true`.
- `listTicketsQuerySchema` gains `wantsPerson` with the shape of `imported` (`z.enum(['true','false']).transform(...)`).
- Web: a chip `Wants a person` on the queue row and in the focus header, and a filter of the same name.

- [ ] **Red:**
  - Assist: `draftFromChat uses the first message for the subject and the last three for the summary`; `Talk to a person works with the assistant paused` (no model call is made); `Talk to a person on an empty chat opens the form with wantsPerson`.
  - API: `wantsPerson=true lists only tickets whose request wants a person`.
  - Web: `the queue row shows the Wants a person chip`; `the filter adds wantsPerson=true to the query`.
- [ ] **Run** → FAIL. **Green** → **Run** → PASS.
- [ ] **Commit:** `feat(helper): talk to a person (W07)`.

### Task 32: The technician opens the assistant conversation

**Files:**
- Create: `apps/api/src/routes/tickets/assistConversation.ts` (+ test), `apps/web/src/components/tickets/TicketAssistConversation.tsx` (+ test)
- Modify: the tickets route index, `apps/web/src/components/tickets/TicketRequesterBlock.tsx`, web locale files (8)

**Interfaces:**
- `GET /tickets/:id/assist-conversation` → `{ messages: Array<{ role: 'user' | 'assistant'; text: string; createdAt: string }> }`. Access is the ticket's (`getScopedTicketOr404`, `apps/api/src/routes/tickets/tickets.ts:138`). It serves only the session in `assist_requests.ai_session_id` for that ticket; tool calls and tool results are left out. `404` when the ticket has no linked session.
- Web: `View the assistant conversation` in the requester block opens a read-only drawer. The text is shown as plain text, labelled `Written by the end user and the assistant on the device.`

- [ ] **Red:** `returns the linked session's user and assistant text only`; `a technician without access to the ticket gets 404`; `a ticket with no linked session returns 404`; `the session id cannot be chosen by the caller`; web: `the drawer renders messages as plain text`.
- [ ] **Run** → FAIL. **Green** → **Run** → PASS; typecheck → exit 0.
- [ ] **Commit:** `feat(tickets): open the assistant conversation behind an Assist request (W07)`.

---

## Wave W08: Live and hearing back

### Task 33: Unread endpoint and the check-in revision

**Files:**
- Create: `apps/api/src/services/assistRequests/{unread,revisions}.ts` (+ tests)
- Modify: `apps/api/src/routes/helper/requests.ts`, `apps/api/src/routes/agents/heartbeat.ts:3413-3432`

**Interfaces:**
- Consumes: `staff_activity_seq` and `read_seq`, kept by Task 25.
- `GET /helper/requests/unread` returns `{ count: number; open: number; revision?: string; unread: Array<{ id: string; activitySeq: string }> }` over principal-authenticated HTTPS. For an owner with rows, `revision` is the same digest used for check-in. `count` includes every visible, unfolded request with `staff_activity_seq > read_seq`. `unread` contains the newest 200 of those requests, ordered by activity sequence descending, with IDs and decimal sequence strings. `open` counts visible, unfolded requests whose state is Open or Waiting on you.
- The unread endpoint shares the list and thread budget of 120 views per device and owner per minute. When the device's Assist policy turns requests off, the endpoint returns `403 requests_unavailable`.
- `deviceAssistRevisions(device)` groups requests by owner for the current device ID, agent ID, org ID and ownership epoch. Include folded rows and rows whose sequence is zero. For each owner compute the lowercase hex revision with `md5(string_agg(staff_activity_seq::text || ':' || (folded_into_request_id IS NOT NULL)::int::text, ',' ORDER BY staff_activity_seq, id))`. A group disappears when its last request is removed. Return up to 64 owners by `max(staff_activity_seq) DESC, owner_key`.
- Run the grouped query for an enforced device in a partner where requests are on when the agent advertises `securityCapabilities.assistRevisionsProtocolVersion: 1`, independent of the device's Assist policy. The heartbeat carries `assistRevisions?: Array<{ ownerKey: string; revision: string }>` when the query returns owners. Request IDs, ticket IDs and ticket content stay on the authenticated request path (§5.5).
- Compare revisions by equality. Each committed bump adds or replaces a sequence with a globally fresh value. If sequence 11 commits before sequence 10 on a different request, a check-in between the commits and another after them observe two changes. Folding changes the digest even when no public comment moved.
- A ticket soft-delete or a `read_seq` change from another Assist window leaves the digest unchanged. Assist refreshes its list on focus to pick up both changes.

- [ ] **Red:**
  - `unread returns the unread request IDs and sequences, and the count of requests that are still open`.
  - `check-ins between and after reverse-order commits each observe a new revision`.
  - `folding a source changes the revision with or without a public comment moving`.
  - `a closed continuation changes the revision and preserves requester read state`.
  - `the heartbeat includes only owners in this device, install, org and epoch`.
  - `the response omits assistRevisions when the current scope has no requests or the device is unenforced`.
- [ ] **Run** → FAIL. **Green** → **Run** → PASS; typecheck → exit 0.
- [ ] **Commit:** `feat(helper): unread count and the check-in revision for requests (W08)`.

### Task 34: The agent forwards a changed revision

**Files:**
- Create: `agent/internal/heartbeat/assist_revisions.go` (+ `_test.go`)
- Modify: `agent/internal/heartbeat/heartbeat.go:390` (`HeartbeatResponse.AssistRevisions`), `:6313` (`processHeartbeatResponse`), `agent/internal/ipc/message.go`

**Interfaces:**
- Consumes: the session-to-owner map Task 18 keeps.
- The agent advertises `securityCapabilities.assistRevisionsProtocolVersion: 1` under the same condition as `assistPrincipalProtocolVersion` and omits both claims otherwise. A check-in without `assistRevisions` means “no news”. The agent retains its per-session state and forwards nothing.
- IPC agent → Assist: `ipc.TypeAssistRequestsChanged = "assist_requests_changed"`, payload `{ Revision string }`. Sent only to sessions whose owner key matches, only when the revision differs from the last one forwarded to that session, and only to a session that advertised `principalTokenProtocolVersion >= 1`.
- A new session gets the current revision once, after its credential is delivered.
- Agent logs keep owner keys and revisions private by omitting both fields.

- [ ] **Red:** `TestAssistRevisions_ForwardsOnlyOnChange`; `TestAssistRevisions_TargetsOnlyTheOwningSession`; `TestAssistRevisions_NothingForOwnersWithoutASession`; `TestAssistRevisions_NewSessionGetsCurrentRevisionOnce`.
- [ ] **Run:** `cd agent && go test -race ./internal/heartbeat/... -run AssistRevisions` → FAIL.
- [ ] **Green** → **Run** → PASS.
- [ ] **Commit:** `feat(agent): forward request revisions to the owning Assist session (W08)`.

### Task 35: Badge, tray count and the reply notification

**Files:**
- Create: `apps/helper/src-tauri/src/requests_unread.rs` (inline tests)
- Modify: `apps/helper/src-tauri/src/ipc/client.rs:538-796` (new arm), `apps/helper/src-tauri/src/tray_icon.rs` (badge), `apps/helper/src-tauri/src/notify.rs`, `apps/helper/src-tauri/src/lib.rs:1756-1902` (`my_requests`), `common.json` and the agent copy, `apps/helper/src/requests/requestsStore.ts`

**Interfaces:**
- On `assist_requests_changed`, on credential arrival and on window show, **Rust** calls `GET /helper/requests/unread` with the credential. Window-show refreshes are debounced and fetch the revision even for owners outside the check-in's 64-owner limit. Rust can refresh while the window is closed.
- The full `count` drives the badge. The `unread` list contains up to 200 requests with the newest activity. The endpoint shares 120 views per minute with the list and thread. On `429`, keep the last badge and retry on the next trigger. On `403 requests_unavailable`, clear the badge, hide “My requests” and end the refresh without retrying.
- `pub fn badge_rgba(rgba: &mut [u8], width: u32, height: u32)` draws a filled dot in the top-right quarter. `apply_tray_icon` composes it when the unread count is above zero.
- The tray's `my_requests` item shows `My requests ({open})` when `open` is above zero (§7) and opens the Requests tab.
- Parse the decimal `activitySeq` as a 64-bit integer, including values above 2^53. Raise `show_notice(Notice::RequestReply, partner)` when the sequence exceeds the last notified sequence for that request ID. Persist the per-request high-water marks in the per-user app data directory (`requests-notified`), scoped to the owner and install. The notice uses `notify.requestReply.title` = `{name} replied to your request.` A click opens the Requests tab. Assist keeps owner keys and revisions out of logs.
- Rust emits `requests-unread-updated { count }`; `requestsStore` reloads the list when the window is open.

- [ ] **Red:**
  - `badge_rgba_marks_only_the_top_right_quarter` (a 64×64 transparent buffer: every changed pixel has x ≥ 32 and y < 32).
  - `reply_notice_fires_once_per_request_sequence` (repeating the same request ID and sequence across a restart emits one notice).
  - `a later commit with a lower sequence on a different request still raises a notice`.
  - `reply_notice_text_has_no_request_content` (the builder takes only the partner name).
  - `unread_fetch_uses_the_principal_credential_and_skips_without_one`.
  - `my_requests_item_is_hidden_when_no_request_is_open`.
  - Shared: catalog parity with the new key.
- [ ] **Run:** `cargo test --lib requests_unread`; `cargo test --lib tray_icon`; shared catalog tests → FAIL.
- [ ] **Green** → **Run** → PASS. **Lab:** with the window closed, a technician reply shows the badge and one notification within a check-in, on the three OSes; the lock screen shows no request text.
- [ ] **Commit:** `feat(helper): hear back when Assist is closed (W08)`.

### Task 36: Join live

**Files:**
- Create: `apps/api/src/services/assistRequests/presence.ts` (+ test), `apps/api/src/routes/tickets/assistPresence.ts` (+ test), `apps/web/src/components/tickets/useAssistLive.ts` (+ test)
- Modify: `apps/api/src/services/assistRequests/thread.ts`, `apps/web/src/components/tickets/TicketWorkbench.tsx:162`, `apps/web/src/components/tickets/TicketComposerZone.tsx`, `apps/helper/src/requests/RequestThread.tsx`, `apps/helper/src/requests/requestsStore.ts`, locale files (8 + 8)

**Interfaces:**
- Presence is a Redis key, as `tunnelViewerPresenceKey` is (`apps/api/src/routes/tunnelHttp.ts:187-211`): `assist:presence:<ticketId>` = `{ userId, name }`, `EX 45`.
- `PUT /tickets/:id/assist-presence` (ticket write access; the ticket must have a request row) sets it; `DELETE` clears it. The console sends `PUT` every 20 s while joined.
- The thread's `live` is `{ name }` while the key exists.
- Both sides poll while live: Assist calls `GET /helper/requests/:id?since=<cursor>` every 3 s while `live` is set and the thread is open, and every 20 s otherwise. The console reloads the feed every 3 s while joined.
- Console: a `Join live` button in the composer zone of an Assist ticket, turning into `Leave`. Assist: `● {name} is here now. Replies are live.` and, once the key has gone, `{name} has left. This request is still open.`
- Messages are ordinary public comments (Task 25), so nothing is lost if either side drops.
- The ad-hoc technician chat (`apps/helper/src/components/EndpointChat.tsx`, `apps/api/src/routes/endpointMessages/conversations.ts`) is not touched (§5.4).

- [ ] **Red:**
  - API: `presence can be set only on a ticket with a request row`; `presence expires by itself after 45 seconds` (fake clock on the Redis mock); `the thread reports live while present and null after leave`; `a technician without write access cannot join`.
  - Web: `Join live appears only on Assist tickets`; `joined sends presence every 20 seconds and reloads the feed every 3`; `leaving or unmounting clears presence`.
  - Assist: `the thread polls every 3 seconds while live and every 20 otherwise`; `the left line appears when live goes from set to null`.
- [ ] **Run** → FAIL. **Green** → **Run** → PASS; typecheck → exit 0.
- [ ] **Commit:** `feat(helper): technicians can join a request live (W08)`.

---

## Wave W09: Docs and rollout

### Task 37: Docs, lab legs and rollout

**Files:**
- Modify: `apps/docs/src/content/docs/agents/helper.mdx`, `apps/docs/src/content/docs/features/end-user-experience.mdx`, `apps/docs/src/content/docs/reference/api.mdx`, `apps/docs/src/content/docs/deploy/upgrades.mdx`, `docs/release-notes/next-release-draft.md`, `.env.example`, `apps/api/src/services/assistRollout.ts` (defaults), `apps/helper/src/welcome/Welcome.tsx` and locale files (the privacy line)

- [ ] **Docs:** an end-user page ("Your IT team's app": what it is, sending a request, hearing back), and MSP pages for the Assist policy tab, the support contact, the tray icon and links, requests on tickets, and Join live. The Partner API page lists `assist` as an additive ticket source.
- [ ] **Privacy line:** get Todd's wording, confirm it is true at every assistant permission level, and add it under `Get started` in eight locales.
- [ ] **Lab legs**, each recorded in a dated doc, Windows first, then macOS, then Linux:
  - first open and Welcome;
  - offline Home;
  - the tray icon, links and first-run notice;
  - two accounts on one computer;
  - a request from the form with a screenshot;
  - a hand-off from the assistant;
  - a technician reply with Assist closed;
  - Join live;
  - a device re-enrolment;
  - a device moved to another customer.
- [ ] **Rollout:** `canary` for our own tenant on US, identity first, then requests a release later. After one clean release each, set the default of `ASSIST_IDENTITY_ROLLOUT` and then `ASSIST_REQUESTS_ROLLOUT` to `on`, one per commit.
- [ ] **Close out:** comment on #13120, #9849, #4104, #3871 and #11718 with what shipped and what did not (per-link icons, diagnostic snapshots and the desktop-shortcut question are not in this feature).
- [ ] **Commit:** `docs(helper): Breeze Assist first-class docs and rollout (W09)`.

---

## Wave order and dependencies

| Wave | Depends on | Notes |
|---|---|---|
| W01 | nothing | 1 → 2 → 3 → 4 → 5; 6 after 3; 7 last |
| W02 | W01 | 8 first. 9 and 10 are independent; 11 → 12; 12 needs 9 and 10 |
| W03 | W02 (Tasks 9, 10) | 13 and 14 are independent; 15 after 14 |
| W04 | W01 | Independent of W02 and W03. 16 → 17 → 18 → 19 → 20 → 21 |
| W05 | W04; W03 Task 14 for the tray item | 22 and 23 are independent; 24 → 25 → 26; 27 after 23 |
| W06 | W05 | 28 → 29 |
| W07 | W05 | 30 → 31; 32 is independent |
| W08 | W05; W03 Task 15 for notifications | 33 → 34 → 35; 36 is independent of 34 and 35 |
| W09 | all | — |

## Execution split and parallelism

Added 2026-12-06, at dispatch. W02 and W04 are split on the API / agent / Assist seam so that the API and agent work runs alongside W01. Every part branches from `main` and targets `main` (never stacked). The Interfaces blocks above are the contract between parts: a part builds against a sibling's interface with fixtures and does not wait for, or copy, the sibling's code.

| Part | Sub-issue | Tasks | Surface | Starts |
|---|---|---|---|---|
| W01 | #13241 | 1–7 | `apps/helper` | now |
| W02a | #13397 | 8, 9, 10: API, shared, agent and the Company-tab contact fields | `apps/api`, `packages/shared`, `agent`, `apps/web` | now |
| W02b | #13242 | 11, 12; the Assist side of 9 and 10; the console controls for the new Assist policy fields | `apps/helper`, `apps/web` | after W01 and W02a |
| W04a | #13398 | 16, 17, 20 | `apps/api` | now |
| W04b | #13399 | 18 | `agent` | now |
| W04c | #13244 | 19, 21 | `apps/helper` | after W01 |

Rules for the split (advisor quorum: Codex, gpt-6.2-astra, high, read-only, 2026-12-06 — adopt with changes, all adopted):

- **Task 8 still lands first** inside W02a. If its first failing hop is the Assist reload, the fix ships in W02a, confined to that function.
- **Console controls ship with the Assist build that honours them.** W02a ships validators, resolution, the AI-tool description and the agent's field mapping; the `HelperTab.tsx` controls for the new fields move to W02b.
- **W02a keeps the existing shared branding fixtures byte-identical**; the new fixture lives under `v2/`.
- **W04a lands dark.** The rollout stage defaults to `off`; a device that is not enforced behaves as before; a version-0 agent is never enforced and gets no `assistIdentity` block.
- **The agent's capability claim stays 0 until a capable Assist build is installed** (W04b). The minimum capable Assist version is one named constant that W04c sets. The claim reads the installed version, never a pending upgrade target.
- **`assistantEnabled` off (W02a) is not "Assist is turned off" (Task 17).** Turning the assistant feature off never revokes a credential.
- **One review of Tasks 16–20 together before the first W04 merge** (Task 21's security review). Then W04a → W04b → W04c, rollout `off`. Canary only after the mixed-version and two-account lab checks.
- **Shared files in the first batch**, each a local edit and a mechanical rebase: `apps/api/src/routes/agents/heartbeat.ts` and `apps/api/src/services/helperSettings.ts` (W02a, W04a); `agent/internal/heartbeat/heartbeat.go` (W02a, W04b). One heartbeat response must be able to carry both the identity block and `assistIdentity`.
- **In-wave fan-out.** W01: Tasks 1 and 2 run together, then 3 → 4 → 5 → 6 → 7. W02a: Task 8, then 9 and 10 together. W04a and W04b run their tasks in order. Sonnet subagents take the locale fan-out only; everything else stays on Opus.
- **Migration slots.** W04a: `2027-02-11-100900-helper-principal-tokens.sql` and `2027-02-11-101000-helper-principal-token-retention.sql`, re-checked against `origin/main` before every push.

### Plan calls made during W02a, W04a and W04b review (2026-12-06)

These replace the text of the tasks named. Each came from the wave's independent review round.

1. **Support data is an additive capability, not a version bump (Task 10).** On the agent → API heartbeat the agent keeps `promptIdentityProtocolVersion: 1` and adds `promptIdentitySupportVersion: 1`. The API sends `support` only when both are present. An API older than this change still returns the partner name and logo to the new agent. The Assist ↔ agent IPC claim is a separate hop: W02b's Assist sends `promptIdentityProtocolVersion: 2` in its `AuthRequest` to receive `support`.
2. **Support hours are complete or absent (Task 10).** Back-to-back and overlapping windows on a day are merged. If more than 14 windows remain, the device gets the contact with no `hours` key.
3. **The portal inherits only an explicit support contact (Task 10).** Devices fall back from the support phone and email to the company phone and email, as §8 says. The public portal branding response falls back to the partner's support phone and email only. *Open for Todd: whether the portal should also fall back to the company contact.*
4. **One credential per account per device (Tasks 17, 18).** All Assist sessions of one account share one issuance and one refresh; the agent revokes it when the last session closes.
5. **Mint limits (Tasks 17, 18).** Server: 6 per hour per account, in front of the 60 per hour per device the plan states. Agent: at least 10 seconds between attempts per account, 48 attempts per rolling hour per device, new issuances stop at 24 so refreshes always have room. *Open for Todd: a shared computer with more than about 24 people starting Assist in one hour, or about 48 signed in at once, reaches these limits.*
6. **Credential retention (Task 16).** A daily job deletes rows seven days after they expire or are revoked (`2027-02-11-101000-helper-principal-token-retention.sql`).
7. **Capability claim source (Task 18).** The agent claims the capability only from a protected record of an Assist build it installed itself, with a matching executable digest, on every OS.
8. **Credential lifetime uses server time (Task 18).** Lifetime is `expiresAt` minus the response `Date`, capped at the TTL; refresh at 80 % on the local monotonic clock.
9. **Linux account epoch (Task 18, plan call 7).** The stored facts gain the home directory's birth time where the filesystem reports it, so a re-created home gets a new epoch even when its inode number is reused. An account re-created onto the same home directory keeps its key, as before.

### Plan calls made during W05a (2026-12-06)

1. Each request stores the ownership epoch it was sent under (Task 23). The epoch is part of nonce uniqueness and ticket merge eligibility. A merge across ownership epochs returns `MERGE_ASSIST_OWNER_MISMATCH`. Task 24’s `ownedRequestConditions` requires `origin_ownership_epoch = device.ownershipEpoch`.

*Open for Todd:* Should a person’s request list carry across a device org move or an org merge? Today a new ownership epoch starts a new list. The tickets move with the device and stay visible to technicians.

### Plan calls made during W06 (2026-12-07)

1. **Upload responses (Tasks 28, 29).** Assist switches on `code`. Size and dimension refusals return `413 too_large` and `413 dimensions_too_large`. Unsupported bytes and unreadable headers return `415 unsupported_type`. An exhausted allowance returns `429 rate_limited`. An unavailable allowance or object store returns `503 storage_unavailable`. Each carries human-readable `error` text.
2. **Rolling upload allowances (Tasks 28, 29).** A person on a device may upload 20 files and 50 MiB per hour. Everyone on that device shares 60 files and 150 MiB per hour. Each 429 carries `Retry-After`.
3. **Upload retries (Task 29).** Each successful upload creates an attachment ID. Once Assist has that ID, it retries only the reply.
4. **Reply retries (Task 29).** Replaying an accepted nonce returns the accepted reply with its original attachment set. Use a fresh nonce for a new reply that must attach a pending image.
5. **Closed requests (Task 29).** A reply on a closed request returns `201 { request }` with the new head. Attachments belong to the new ticket and download through the new request ID.
6. **Pending images (Task 29).** The thread lists attachments on public replies only. Assist keeps its own pending IDs between upload and reply.
7. **Download budget (Task 29).** Downloads share the 120-per-minute view budget with the request list and thread.
8. **Image limits (Tasks 28, 29).** Identify PNG, JPEG and WebP from the bytes. Accept up to 10 MiB, 16,384 pixels on each side and 100 megapixels.
9. **Attachment-only replies (Tasks 28, 29).** Store a public comment with empty text when a reply carries only attachments.

## Plan calls (differences from the spec, for review)

1. **Support contact lives on the Company tab**, beside the partner contact that already exists, not under Branding (Task 10).
2. **Derive revisions from request rows.** Staff activity advances under the existing ticket lock. The heartbeat compares opaque digests over the owner's request rows, including folded rows, in the current install, epoch and org (Tasks 25 and 33).
3. **`origin_device_id`, not `device_id`**, on the request row, so the row is a ticket child for org moves (Task 23).
4. **The install marker is the agent id plus the ownership epoch**, not `install_enrolled_at` (Tasks 16 and 23).
5. **Mint and revoke are HTTPS routes**, not WebSocket frames (Task 17).
6. **The approval popup is removed, not repaired**: the API removed its route on purpose (Task 6).
7. **Linux owner key** uses an agent-kept account epoch; macOS uses the account's GeneratedUID (Task 18). See the review record for the open point on Linux.
8. **Screenshot capture is in Assist** (`xcap`), with paste and drop as the fallback if the spike fails (Task 29).
9. **A device linked by an Assist request counts as trusted** for the ticket's device link; the requester stays unverified and AI work admission does not change (Task 22).
10. **The technician's viewer for the assistant conversation is new work** (Task 32): the console has no way to open an Assist conversation today.
11. **Requester writes run in a system-context transaction** after the owner check, because the comment INSERT policy admits a comment with no user only there (Task 24).

## Review record

**Advisor quorum (Codex, gpt-6.2-astra, xhigh, read-only, 2026-12-04)** on the plan's data and protocol contracts. Adopted:

- Enforcement is stamped at the first capable heartbeat in a rollout partner, not at the first mint (Task 17).
- Credentials and requests bind to the agent id and the ownership epoch (Tasks 16, 23).
- Mint needs the agent's current credential; revoke names the exact issuance (Task 17).
- Advance the activity sequence in the writer's transaction (Task 25). The ticket lock orders updates to the request, and the check-in revision records changes across requests.
- No Redis cache for the check-in revision (Task 33).
- Org merge `repoint`; the FK named in both movers; the writer, parity, install-boundary and lock-order registrations (Task 23).
- Merge refusal ships with folding and is re-checked under the locks (Task 23).
- Reply idempotency in the database; atomic attachment claim; an attachment comment on a closed-ticket continuation (Tasks 25, 28).
- The provenance trigger clears `assist` trust on device replacement (Task 22).

Not adopted: stronger continuity evidence, or no history, for Linux accounts. Reason and follow-up are in Task 18.

### Plan calls made during W05b (2026-12-06)

1. Task 24 projects the attested display name through `assistDisplayName` for ticket, comment and actor attribution. It trims whitespace, returns null for an absent or empty name, and keeps the first 255 Unicode code points. The request row retains the attested display name, up to 256 characters. An unnamed requester leaves the display columns empty and the system actor uses its pipeline name, Breeze Assist.
2. Task 25 keeps `ticket_comments` outside tenant export because it is a ticket child with no `org_id`. The whole-table omission covers `client_nonce` and the export-policy contract pins that boundary.
3. Each activity bump uses the ticket's existing row lock. One request belongs to each ticket, so its row lock orders updates to that request while other tickets can commit independently. Task 33 compares the ordered digest over request sequences and fold flags by equality. Task 35 persists the last notified sequence for each request ID.
4. Task 25 resolves a folded reply's accepted nonce before directing fresh replies to the current owned head with `409 request_moved`. Task 26 preserves the body and nonce across this retry. A folded read uses the same redirect and Assist acknowledges the head after displaying it.
5. Each thread view retains its opening description and the newest other 499 visible messages. List and thread reads share 120 views per minute per device and owner. Read acknowledgements use their own 60 per minute allowance.

### Plan calls made during W08 (2026-12-07)

1. The API sends `assistRevisions` only to an agent advertising `securityCapabilities.assistRevisionsProtocolVersion: 1`. The agent advertises it alongside `assistPrincipalProtocolVersion` under the same condition and omits it otherwise (Tasks 33 and 34).
2. A check-in without the block means “no news”. The agent keeps each session's state and forwards nothing (Task 34).
3. Each check-in carries up to 64 owners, ordered by their latest staff activity sequence descending and then by owner key. Other owners pick up their revision from `GET /helper/requests/unread` when Assist is shown (Tasks 33 and 35).
4. The unread list contains up to 200 requests with the newest staff activity. The count covers all unread requests (Tasks 33 and 35).
5. An enforced device in a partner where requests are on receives revisions independently of its Assist policy. When that policy turns requests off, `/unread` returns `403 requests_unavailable`. Assist clears its badge, hides “My requests” and ends the refresh without retrying (Tasks 33 and 35).
6. The unread endpoint shares the list and thread budget of 120 views per minute per device and owner. Assist debounces window-show refreshes. On `429` it keeps the last badge and retries on the next trigger (Tasks 33 and 35).
7. Each `activitySeq` is a decimal string that can exceed 2^53. Assist compares these sequences as 64-bit integers (Task 35).
8. The agent and Assist keep owner keys and revisions out of logs (Tasks 34 and 35).
