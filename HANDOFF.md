# Handoff, round 2: "Open Web UI" only for found web pages (#15481)

- PR: #15521, https://github.com/LanternOps/breeze/pull/15521, branch `feat/15481-web-offer`. `main` merged in; no rebase, no force-push.

## Points

1. Certificate text: "could not be verified for this address", eight locales and step 3 of `remote-access.mdx`.
2. Each press on a row reads the asset again. No page: the "no page" message. A failed read: an error message.
3. The box stays unticked by default; test and docs kept.
4. `discovery.mdx` corrected; `snmp.mdx`, `printer-supplies.mdx` and step 2 of `remote-access.mdx` said the same and are corrected too.
5. An open panel stays through a refresh in `OpenPortsSection.tsx` and on list rows. Focus on close: its button; if that is gone, the first button of the ports card, then "Other port"; on a row, the row menu.
6. The certificate box is cleared on close, on another verdict and on another asset.
7. `normalizeOpenPorts` leaves unreadable values out.
8. The test now uses the header panel, which receives pages. It failed when the protection was taken out.

## Checks

- Seen red first: 21 tests.
- Web suites (guards, locales, i18n, network device, discovery, monitoring): 229 files, 3640 passed, 1 todo. Web lint: clean.
- `pnpm pre-pr`: 61 of 62 passed, with the web, shared and docs typechecks.
- **The API typecheck died for lack of memory**, with the memory setting of CI (14336) and with a smaller one (11500). No verdict; left to CI.
- Not run again: shared, API and integration suites of round 1 (no change there), and all checks after a last merge of `main` that brought one image version bump.

## Not verified

- No running browser; no scan with real `web` answers; no native review of the translations.

## Decisions for the owner

1. **Pages of a row that change while its panel is closed.** Nothing is read at that moment. Nothing is kept from an earlier read either, so the next press always reads. A read that is under way starts over. This avoids a request per row each time a list refreshes.
2. **An open panel keeps its page but takes a new certificate verdict** from a refresh, so the tick is never given on an older one.
3. **Another asset closes the panel**, which also clears the box.
4. **The label "Allow self-signed certificate" is unchanged**, as are the texts of the remote session page. They name the choice, not the reason; the docs say that it also covers a certificate that names a host.
5. If the person moves on while a row is being read, no panel opens; the next press reads again.

## Refused calls

None.

## Release note

Unchanged from round 1 (`handoff/cloud-15481-web-offer`).
