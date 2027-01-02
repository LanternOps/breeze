# Patch advisory feed publisher

`publish.mjs` builds the signed patch advisory feed (#14129, spec §10.1, plan contract C8) from
the approved-advisory exports of the hosted regions. It runs inside the manual
`patch-advisory-feed.yml` workflow in the `signing-production` environment. It is not part of
the API image.

The script has **no network access of its own**. The workflow downloads the exports and the
current feed assets, runs the script, and uploads what it writes. Node standard library only;
there is nothing to install.

```
node scripts/patch-advisory-feed/publish.mjs \
  --exports <dir>      # one export JSON file per region (GET /internal/patch-advisories/export)
  --previous <dir>     # the current feed: manifest.json, manifest.json.ed25519 and its pages
  --out <dir>          # must not exist or be empty
  [--first-publish]    # only for the very first publication (no previous feed exists)
  [--now <iso>]        # defaults to the current time
```

## Environment (names only)

| Variable | Required | Meaning |
|---|---|---|
| `PATCH_ADVISORY_FEED_ED25519_PRIVATE_KEY` | yes | The feed's own Ed25519 signing key, PEM (`BEGIN PRIVATE KEY`) or base64 PKCS8 DER. It is never a release-signing key, and the script reads no other key variable. |
| `PATCH_ADVISORY_FEED_PUBLIC_KEYS` | no (the workflow requires it) | Comma-separated public keys that consumers trust, in the format of the API's `PATCH_ADVISORY_FEED_PUBLIC_KEYS`. When set, the new signature must verify under one of them, and the previous manifest may be signed by any of them. |

`check-secrets.sh` is the workflow's pre-flight. It checks that the key, the export URLs, the
export token and the public key list are set, and that every export URL line is https. It
prints names and line numbers only, never a value.

## What it does

1. Checks the signing key first, before reading any input. A key that is not Ed25519, or that
   does not match `PATCH_ADVISORY_FEED_PUBLIC_KEYS`, is refused.
2. Reads the previous feed. It verifies the manifest signature, the size and sha256 of every
   page, every entry, and that sequences are contiguous. If there is no previous manifest, the
   run requires `--first-publish`. If there is one, `--first-publish` is refused, because
   starting over would reset sequence numbers and every consumer would reject the feed.
3. Validates every export strictly. An unknown key, a malformed package id or version, a
   uuid-shaped value, more than 10 `affectedFromVersions`, or a duplicate entry fails the run.
   Nothing is passed through. If there are no export files, the run fails.
4. Merges the regions by (source, package id, version), ignoring case:
   - `active` beats `withdrawn`;
   - among the drafts in the winning state, `removes_app` beats `fails_to_install`, the latest
     expiry and the earliest issue time win, and the failure class comes from the draft that
     expires last;
   - `affectedFromVersions` is the union of all drafts, at most 10.
5. Assigns `id`: the first 32 hex characters of sha256("source|packageId|version") on the
   lower-cased values. An entry whose content changed gets `revision + 1` and the next `seq`.
   An unchanged entry is not emitted again. An entry that no export lists any more (approval
   revoked) is emitted once as `withdrawn`. A withdrawal for an entry that was never published
   is not emitted.
6. Drops expired entries from the low end and raises `baseSeq`. Every sequence from `baseSeq`
   to `headSeq` stays present, because consumers reject gaps.
7. Writes content-addressed pages of at most 200 entries (fixed sequence buckets). It writes
   `manifest.json`, signs its exact bytes, and verifies the signature before writing anything.
   `--out` holds the whole feed: every referenced page, the manifest and
   `manifest.json.ed25519`.

**Deterministic.** If nothing changed, the run keeps the previous `generatedAt`. The manifest
bytes and the Ed25519 signature are then identical, and consumers see `up_to_date`.

## Operating notes

- **Key rotation:** list the old and the new public key in `PATCH_ADVISORY_FEED_PUBLIC_KEYS`.
  Consumers need the new key before the first run that signs with it. The run that rotates
  accepts a previous manifest signed by the old key.
- **An interrupted upload.** A replaced asset is deleted and then uploaded, so the workflow
  puts the previous `manifest.json` and signature back if either upload fails. A release that
  has entry pages but no manifest refuses `first_publish` until a person restores the last
  manifest and signature.
- **Old pages are not deleted.** A page that the new manifest no longer references stays where
  it is. A consumer that is part-way through a fetch with the old manifest can still finish it.
- **Revisions after compaction.** When an id's earlier entries have left the feed and it comes
  back, its revision is set to its new sequence number. That number is always higher than any
  revision the id had before.

## Tests

```
node --test scripts/patch-advisory-feed/publish.test.mjs
```

Every key pair in the tests is generated in memory for that run.
