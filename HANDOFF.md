# Handoff, round 6: agent web check (#15481)

PR: #15508, head `916206be71`, `main` merged. Not merged, issue not closed. Earlier rounds: `HANDOFF.md` on `handoff/cloud-15481-agent-r5` and `-r2`.

- Changed: no HTTP status from either scheme and silence from at least one gives no `web`. `null` is left for "answered with something else" or "closed" in both tries.
- Added to the brief: silence over an established TLS connection counts as silence. Otherwise a device that closes plain HTTP and is slow with its page over TLS would still be `null`.
- Effect: a port that is always silent never gets `null`, so the server keeps it as "not checked".
- Checks: `go vet`, `go test -race` (discovery, tunnel), Windows and macOS build and vet, `pnpm pre-pr` 58 of 58. Five cases of the table test seen red first; the "closed" and "not HTTP" cases already gave `null`.
- Left: CI on this head was not watched. Nothing was run on macOS or real devices.
