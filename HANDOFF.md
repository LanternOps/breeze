# Handoff: Network Proxy says what the device did (API + web)

PR: #15520, https://github.com/LanternOps/breeze/pull/15520 (`Refs #15481`, base `main`, tip `110e81d4ab`). Not merged, issue not closed.

## Answers the brief asks for

**What else reads `error_message` of a tunnel session**
- The tenant export includes the column as it is. It already held codes such as `agent_moved`; nothing to change.
- `ProxyTunnelPage` hides codes and shows the texts for them.
- Session history uses `remote_sessions`, not tunnels. Tunnel audit entries and the organization's Remote Access list do not show the column.
- A code can stay on a row after the session is closed. No page shows it to a person.

**Later fact about `target_unreachable`** (switched off, or no route): the page in 8 locales, the server's message and the docs table name both causes. Failures of the bridge computer itself (no free socket, no free address, no buffer space) stay `agent_error`; 4 test rows hold that.

**`tunnels.ts` and `tunnelWs.ts`**: not edited. No migration.

## Review summary

In-session reviewer subagent, one round, source reading only: 7 findings, 5 fixed, 1 softened in wording (older agents' timeouts), 1 left for the owner (nested frames, below). Details are in the PR comment. The edits made after the review were not reviewed again.

## Checks

| Check | Result | On which tree |
|---|---|---|
| API tunnel tests | 15 files, 966 passed | final |
| Web `src/lib/__tests__ src/locales src/lib/i18n src/components/remote` | 168 files, 3172 passed, 1 todo | final |
| Web lint | clean | final |
| API contract tests with the tunnel tests | 305 files, 10556 passed, 3 skipped | before the last merge of `main` |
| Integration files that mention `tunnel_sessions` | 10 files, 171 passed | before the last merge of `main` |
| `pnpm pre-pr` | 59 passed, 2 failed: API and web typecheck, both killed for lack of memory | before both merges of `main` |
| Web typecheck on its own | 0 errors | before the last merge of `main` |
| API typecheck, source half | clean | before the last merge of `main` |
| API typecheck, the 5 API test files of this PR | clean | before the last merge of `main` |
| Chromium, small local page | 1 frame load in path mode, 2 in host mode, 5 runs each; no CSP error, style shown | before the review fixes |

**Seen red first:** the classifier tests (module missing), 11 server tests, 23 page tests, 12 tests for the review fixes, 1 for naming both causes. The 4 rows for the bridge computer's own failures passed at once: they hold behaviour that was already right.

**Refused calls:** none for the PR, its comments or the pushes.

## Not verified

- API typecheck of all test files (out of memory): left to CI. CI results were not looked at.
- Full API unit suite and full web suite: left to CI.
- No real agent and no real device; no run together with the agent part.
- Docs site not built (its typecheck passed). Translations not read by native speakers.

## Decisions for the owner

1. **Frames inside the device's own page (most important).** The brief counts `iframe` and `frame` as main pages. If a device's web interface has a frame that fails, Breeze shows the error in place of a page that otherwise works, and Try again can repeat it. "Open in new tab" still works. Built as briefed. Recommendation: tell the first page from an inner one before release if devices with framed interfaces matter.
2. **Try port 80 / 443** uses `POST /tunnels` as briefed, which needs an allowlist rule for the other port. The Connect popover allows only the single address and port it opens, so the button will often answer "Target not permitted by allowlist". The person sees that message. Keep, hide without a rule, or use the popover's way?
3. The other port is not offered for `target_response_timeout`: the device was reached on this port.
4. The old session is not closed when a person switches port.
5. Small additions beyond the brief: a new ticket clears the old code; certificate texts that begin with `tls: failed to verify certificate:` count as `tls_cert_untrusted`; the frame reloads when another tab opened the page; a request the browser gave up stores nothing.
6. The small static page is used for every failed main page, also for agent, certificate, closed and moved failures. It is English only.
7. A code is shown after the frame has loaded, or after 40 seconds at most.
8. Older agents: a bare "context deadline exceeded" with the request in front becomes `target_timeout`, though the device may have been reached. The agent codes solve this.

## Private notes

None.

## Release note

Network Proxy: when a device's page does not open, Breeze now says why (no answer, connection refused, switched off or no route, no secure connection, not a web page, too slow, connection closed) and offers Try again and, where it helps, port 80 or 443.
