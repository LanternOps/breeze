# Handoff, second round: settings and integrations

- **Pull request:** #15014, https://github.com/LanternOps/breeze/pull/15014, branch `fix/settings-no-silent-loss` at `4dd7d9a913`, main merged.
- **Held parts:** none. No file on the held list is changed. No migration.
- private notes: yes

## What the four points do now

1. **Stored secrets:** the Microsoft 365 and Google routes keep a blank secret only for an unchanged connection, else 400 on the field. The forms ask for it as soon as an identity field is edited.
2. **Organization settings:** `PATCH /orgs/organizations/:id/settings/:section` merges changed fields under a row lock and refuses unknown sections. The security, notifications, defaults, AI approvals, AI features and retired branding values save through it, and only edited fields are sent.
3. **Billing profile archive:** the question counts every organization of the profile, names those the caller sees, and says how many are not named. The integration test uses the real access of a partner user.
4. **Drafts and dialogs:** edits typed during a save stay unsaved; Create role starts empty during a slow Edit or Clone; "one organization" without an organization is an error and sends nothing.

## Review

Review run: in-session reviewer subagent, one round, seven findings, all in the web part. Fixed with tests: unset fields shown as the server applies them; only the edited field of a block is sent; the certificate policy has its own unsaved marker; a change taken back no longer sticks as unsaved on the portal card; Support hours after a save; a retyped Slack URL; a test that proved too little. Left: the SMTP password (below), and a section card whose value is changed and changed back stays unsaved until it is saved.

## Checks

| Check | Result |
|---|---|
| Web settings | 3,804 passed (249 files) |
| Web integrations, billing, PSA | 1,161 passed (66 files) |
| Web guards, i18n, locales | 1,763 passed, 1 todo (97 files), again after the last merge |
| API contract tests | 9,464 passed, 3 skipped (284 files) |
| API suites named in the brief, with organizations | 2,255 passed (37 files) |
| Integration on real Postgres | 44 passed (3 files), with two writers of one section |
| `pnpm pre-pr` | 59 passed, 1 failed: the API typecheck of all tests ran out of memory, left to CI |
| API typecheck, partial | source half passed; the 10 changed test files have no type errors |

Seen red first: API 5, real Postgres 6, web 4 (integration forms), 23 (organization cards), 7 (billing, roles, expired keys), 9 (review findings). Removing the row lock also fails the two-writer test.

## Not verified

- No page was looked at in a browser, and no real vendor account was used.
- Except for the web guards and `pre-pr`, the suites ran before the last merge of main.
- The whole API unit suite, the whole web suite and the full API typecheck are left to CI, which had not finished when this was written.
- The translations are machine-drafted.
- Refused calls: none. The posting tool may add its footer to the Strix comment.

## Decisions for the owner

- **SMTP password** on the organization notifications card: the form never sends it, as before this work. Make it save, or remove the field?
- **Cards with a route of their own** (log forwarding, certificate policy, ticketing) still send their one unit whole.
- From the first round, settled now: a changed Microsoft 365 client needs its secret again, and organization saves use the section route. The other decisions of the first handoff stand.
