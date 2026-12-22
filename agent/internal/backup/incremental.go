package backup

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/manifestsource"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// referenceDecision classifies one walked file against the previous
// manifest's index — see decideFile.
type referenceDecision int

const (
	// decideUpload means the file must be uploaded (new, changed, or no
	// usable previous manifest).
	decideUpload referenceDecision = iota
	// decideReference means the file is unchanged since the previous
	// snapshot: its bytes already live under an older snapshot's prefix and
	// this run just carries that entry forward rather than re-uploading it.
	decideReference
)

// previousManifest fetches the newest completed snapshot's manifest that
// belongs to THIS run's backup identity — see ListSnapshots, which only
// returns snapshots that actually have an uploaded manifest.json (a
// partial/aborted prefix without one is not a completed snapshot) — for
// reference-decision comparisons.
//
// identity is this run's BackupIdentity (see BackupManager.runBackupIdentity
// / Snapshot.BackupIdentity's doc comment). A bucket can hold snapshots from
// MULTIPLE devices and run kinds with no key prefix between them (D6), so
// "the newest snapshot in the bucket" is a different question from "the
// newest snapshot for THIS device/run". previousManifest answers the
// second one: it scans ListSnapshots' results (ascending by Timestamp) from
// the newest backward and returns the first candidate whose BackupIdentity
// equals identity exactly. A candidate with any other identity — including
// a legacy manifest with no BackupIdentity at all, which never equals
// anything, empty string included — is skipped. If identity itself is
// empty (this run has no known identity — see BackupConfig.AgentID), no
// candidate can be proven to be "this run's own" snapshot, so this returns
// immediately without even listing.
//
// Returns (nil, reason) when no previous manifest is usable: no snapshot
// exists yet for this destination, every candidate belongs to a different
// identity, this run itself has no identity, or fetching/parsing failed.
// reason is always non-empty in that case so callers can log it directly.
// Dedupe is strictly an optimization — it must never fail or block a run —
// so this function never returns an error; every failure mode collapses to
// "run full" via a nil *Snapshot.
func previousManifest(ctx context.Context, provider providers.BackupProvider, identity string) (*Snapshot, string) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, fmt.Sprintf("context already done: %v", err)
	}
	if identity == "" {
		return nil, "this run has no known backup identity, nothing to safely match a previous snapshot against"
	}
	snapshots, err := listSnapshots(provider, backupScratch(ctx))
	if err != nil {
		// ANY fetch/parse problem — including one corrupt manifest among
		// several otherwise-valid ones (ListSnapshots joins per-item errors)
		// — fails open to a full run rather than risk building a reference
		// index off a partially-trusted snapshot list.
		return nil, fmt.Sprintf("failed to list previous snapshots: %v", err)
	}
	if len(snapshots) == 0 {
		return nil, "no previous snapshot for this destination"
	}
	// ListSnapshots sorts ascending by Timestamp; scan from the newest
	// backward for the first candidate that actually belongs to this run's
	// identity — see the doc comment above for why "newest overall" is the
	// wrong question in a bucket shared by multiple devices/run-kinds.
	skippedForeign := 0
	for i := len(snapshots) - 1; i >= 0; i-- {
		candidate := snapshots[i]
		if candidate.BackupIdentity != identity {
			skippedForeign++
			continue
		}
		log.Info("using previous manifest for incremental reference dedupe",
			"baseSnapshotId", candidate.ID,
			"baseTimestamp", candidate.Timestamp,
			"candidates", len(snapshots),
			"skippedForeign", skippedForeign,
		)
		return &candidate, ""
	}
	return nil, fmt.Sprintf(
		"no matching previous snapshot for this backup identity (%d of %d candidate(s) belonged to a different device/run/destination)",
		skippedForeign, len(snapshots))
}

// Fallback reason codes fetchServerOwnedBase returns (as the first token of
// its reason) when the dispatched base is not reused because it cannot be
// matched to the server's attestation of it. RunBackupContext surfaces them
// as a result warning.
const (
	// BaseFallbackAttestationAbsent: a base was dispatched without the
	// server's attestation of its manifest.
	BaseFallbackAttestationAbsent = "base_attestation_absent"
	// BaseFallbackAttestationMismatch: the downloaded manifest's size or
	// SHA-256 differs from the attestation.
	BaseFallbackAttestationMismatch = "base_attestation_mismatch"
	// BaseFallbackKeyMismatch: the attestation names another object key.
	BaseFallbackKeyMismatch = "base_key_mismatch"
)

// isBaseAttestationFallback reports whether reason is one of the
// attestation fallbacks above.
func isBaseAttestationFallback(reason string) bool {
	for _, code := range []string{BaseFallbackAttestationAbsent, BaseFallbackAttestationMismatch, BaseFallbackKeyMismatch} {
		if strings.HasPrefix(reason, code) {
			return true
		}
	}
	return false
}

// fetchServerOwnedBase downloads and validates the manifest for
// baseSnapshotID as this run's incremental-dedupe base, per the D18
// server-owned-base protocol (§3.1). Unlike previousManifest (legacy
// bucket-listing mode), the server has already chosen the base id — this
// function only fetches and validates it; it never lists the bucket.
//
// The downloaded bytes must match att, the server's attestation of that
// manifest (key, size and SHA-256), before they are even decoded; then the
// manifest must belong to this device/destination/run-kind (the same D6
// identity guard as previousManifest). Returns (nil, reason) on ANY failure
// — empty id, no or mismatching attestation, download error, decode error,
// or identity mismatch — collapsing to a full run, exactly like
// previousManifest's fail-open contract. reason is always non-empty in that
// case so callers can log it directly; attestation failures start with one
// of the BaseFallback codes.
func fetchServerOwnedBase(ctx context.Context, provider providers.BackupProvider, baseSnapshotID, identity string, att *BaseAttestation) (*Snapshot, string) {
	return (*autoSelection)(nil).fetchServerOwnedBase(ctx, provider, baseSnapshotID, identity, att)
}

func (a *autoSelection) fetchServerOwnedBase(ctx context.Context, provider providers.BackupProvider, baseSnapshotID, identity string, att *BaseAttestation) (*Snapshot, string) {
	candidate, reason, _ := readServerOwnedBase(ctx, provider, baseSnapshotID, identity, att, false, a, func(src *manifestsource.ManifestSource) (*Snapshot, error) {
		var candidate Snapshot
		err := manifestsource.Decode(src, &candidate, &candidate.Files)
		return &candidate, err
	})
	return candidate, reason
}

// readServerOwnedBase keeps attestation, identity checks and sanitized
// fallback reasons identical across decoders. The underlying error is for
// local disk exhaustion detection only. Never log a provider error.
// checkClose also fails the read on a manifest close error (the base spool
// needs it to detect a full disk); fetchServerOwnedBase ignores it.
//
// Backup runs use private scratch for path-based staging. Moving the base
// spool's staging into its run workspace needs a writer-based provider
// download (DownloadTo(ctx, key, io.Writer) into a file created through the
// run root), not a pathname.
func readServerOwnedBase(ctx context.Context, provider providers.BackupProvider, baseSnapshotID, identity string, att *BaseAttestation, checkClose bool, auto *autoSelection, decode func(*manifestsource.ManifestSource) (*Snapshot, error)) (*Snapshot, string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if baseSnapshotID == "" {
		return nil, "server selected no base for this run (full run)", nil
	}
	if err := ctx.Err(); err != nil {
		return nil, fmt.Sprintf("context already done: %v", err), nil
	}
	if identity == "" {
		return nil, "this run has no known backup identity, cannot safely validate the server-selected base", nil
	}

	manifestKey := path.Join(snapshotRootDir, baseSnapshotID, snapshotManifestKey)
	if att == nil {
		return nil, fmt.Sprintf("%s: the server sent no attestation for base %s", BaseFallbackAttestationAbsent, baseSnapshotID), nil
	}
	if att.ManifestKey != manifestKey {
		return nil, fmt.Sprintf("%s: the base attestation names %q, not %q", BaseFallbackKeyMismatch, att.ManifestKey, manifestKey), nil
	}
	// Compared before decoding: nothing in bytes the server did not attest
	// is interpreted.
	src, err := manifestsource.OpenManifest(provider, baseSnapshotID, runManifestOptions(backupScratch(ctx), manifestKey, &providers.UploadDigest{Size: att.ManifestSize, SHA256: att.ManifestSHA256}))
	if err != nil {
		if errors.Is(err, manifestsource.ErrRootMismatch) {
			return nil, fmt.Sprintf("%s: base %v", BaseFallbackAttestationMismatch, err), nil
		}
		if errors.Is(err, manifestsource.ErrInvalid) {
			return nil, fmt.Sprintf("failed to decode base manifest %s: manifest_v4_invalid (%s)", manifestKey, manifestsource.Kind(err)), err
		}
		// Deliberately do NOT format the provider error's message (%v/
		// .Error()) into this reason: it is logged verbatim by the caller
		// (backup.go), and a storage-provider error can echo back request/
		// signing details from a credentialed client (S3Provider holds the
		// account's secret access key) — CodeQL's go/clear-text-logging
		// flags exactly this shape. errors.Is(err, providers.ErrObjectNotFound)
		// still distinguishes the common "never published" case; anything
		// else is reported by error TYPE only, which carries no request or
		// credential content.
		if errors.Is(err, providers.ErrObjectNotFound) {
			return nil, fmt.Sprintf("server-selected base manifest %s not found", manifestKey), err
		}
		return nil, fmt.Sprintf("failed to download server-selected base manifest %s (%T)", manifestKey, err), err
	}
	candidate, err := decode(src)
	if closeErr := src.CloseChecked(); err == nil && closeErr != nil && checkClose {
		return nil, fmt.Sprintf("failed to close base manifest %s (%T)", manifestKey, closeErr), closeErr
	}
	if err != nil {
		if errors.Is(err, manifestsource.ErrInvalid) {
			return nil, fmt.Sprintf("failed to decode base manifest %s: manifest_v4_invalid (%s)", manifestKey, manifestsource.Kind(err)), err
		}
		if src.Format == "v4" {
			// Segment transport failures can include signed URLs. Log only the kind.
			kind := manifestsource.Kind(err)
			if kind == "" {
				kind = "decode"
			}
			return nil, fmt.Sprintf("failed to decode base manifest %s: %s", manifestKey, kind), err
		}
		return nil, fmt.Sprintf("failed to decode base manifest %s: %v", manifestKey, err), err
	}
	if auto != nil && ctx.Err() != nil {
		return nil, ctx.Err().Error(), ctx.Err()
	}
	if auto != nil && auto.retry && candidate.CoverageKind != "" && candidate.CoverageKind != selectionComplete {
		return nil, "The previous backup is incomplete. Breeze will make a full backup.", nil
	}
	if candidate.ID != baseSnapshotID {
		return nil, fmt.Sprintf("base manifest %s names snapshot %q", manifestKey, candidate.ID), nil
	}
	if candidate.BackupIdentity != identity && !auto.matches(candidate) {
		return nil, fmt.Sprintf(
			"server-selected base %s has BackupIdentity %q, this run's identity is %q — refusing to use a foreign snapshot as a dedupe base (D6)",
			baseSnapshotID, candidate.BackupIdentity, identity), nil
	}
	return candidate, "", nil
}

// Only an attested complete base of an automatic comparison may differ
// in its configured paths. The provider identity can itself contain pipes.
// Match its entire value and the device/run suffix, leaving precisely one
// field for the old Windows paths. Never parse the comma-separated paths
// individually (a comma is legal in a folder name).
type autoSelection struct {
	providerPrefix, runSuffix string
	windowsRoots              []string
	ctx                       context.Context
	retry                     bool
	stat                      func(string) (os.FileInfo, error)
	volumeName                func(string) string
	rel                       func(string, string) (string, error)
	aliases                   map[string]map[string]rootMatch
	unanswered                bool // at least one lookup gave no answer
}

func (a *autoSelection) matches(base *Snapshot) bool {
	if a == nil || a.providerPrefix == "" || base.CoverageKind != "" && base.CoverageKind != selectionComplete {
		return false
	}
	old, ok := strings.CutPrefix(base.BackupIdentity, a.providerPrefix)
	if !ok {
		return false
	}
	old, ok = strings.CutSuffix(old, a.runSuffix)
	return ok && old != "" && !strings.Contains(old, "|")
}

// The ordinary retry can use the same complete base only when both
// dispatch records identify the same attested manifest.
func (m *BackupManager) retrySelection(ctx context.Context) *autoSelection {
	cfg := m.config.Seed
	if cfg == nil || cfg.Block == nil || !cfg.Block.AutoSlice {
		return nil
	}
	b, att := cfg.Block, m.config.BaseAttestation
	if b.BaseSnapshotID == nil || m.config.BaseSnapshotID == nil || *b.BaseSnapshotID != *m.config.BaseSnapshotID ||
		att == nil || b.BaseManifestSHA256 == nil || *b.BaseManifestSHA256 != att.ManifestSHA256 {
		return nil
	}
	a := m.autoSelection(ctx)
	a.retry = true
	return a
}

func (m *BackupManager) autoSelection(ctx context.Context) *autoSelection {
	a := m.selectionNames(ctx)
	a.providerPrefix, a.runSuffix = backupIdentity(m.config.Provider, nil), m.runIdentitySuffix()
	return a
}

// A continuation uses the same comparison keys but must match the
// complete backup identity. Only autoSelection supplies the two fields
// that permit a change of folders.
func (m *BackupManager) selectionNames(ctx context.Context) *autoSelection {
	a := &autoSelection{ctx: ctx}
	if selectionVolume != nil {
		a.setWindowsRoots(m.config.Paths, selectionVolume)
	}
	return a
}

// Folder names are compared by these rules on Windows only. Tests supply
// them elsewhere, so that whole runs are covered on every platform.
var selectionVolume = func() func(string) string {
	if runtime.GOOS == "windows" {
		return filepath.VolumeName
	}
	return nil
}()

func (a *autoSelection) setWindowsRoots(paths []string, volumeName func(string) string) {
	a.volumeName = volumeName
	for _, root := range paths {
		a.windowsRoots = append(a.windowsRoots, a.driveKey(filepath.Clean(root)))
	}
	slices.SortStableFunc(a.windowsRoots, func(x, y string) int { return len(y) - len(x) })
}

// Only comparison keys use a canonical drive letter. UNC shares and
// device names are not drive letters, even in the extended namespace.
func (a *autoSelection) driveKey(name string) string {
	if a == nil || a.volumeName == nil {
		return name
	}
	vol := a.volumeName(name)
	i := 0
	if len(vol) == 6 && strings.HasPrefix(vol, `\\?\`) {
		i = 4
	}
	if len(vol) != i+2 || vol[i+1] != ':' || vol[i] < 'a' || vol[i] > 'z' {
		return name
	}
	return name[:i] + foldVolumeKey(vol[i:]) + name[i+2:]
}

// A bare drive without a separator selects the whole drive when it is read
// through a shadow copy, but Windows path functions (which clean it to
// `C:.`) read it as the current folder of that drive. In the extended
// namespace (`\\?\C:`) they already treat it as the whole drive.
func (a *autoSelection) bareDrive(root string) (string, bool) {
	if a == nil || a.volumeName == nil {
		return "", false
	}
	vol := a.volumeName(root)
	return vol, len(vol) == 2 && vol[1] == ':' && (root == vol || root == vol+".")
}

func (a *autoSelection) relative(root, key string) (string, error) {
	if a == nil || len(a.windowsRoots) == 0 {
		return filepath.Rel(root, key)
	}
	root = a.driveKey(filepath.Clean(root))
	// Windows Rel ignores case even inside a case-sensitive directory.
	// A failed lookup still permits a gap to protect the last known copy.
	if len(key) >= len(root) && a.aliases[root][key[:len(root)]] == distinctRoot {
		return "", os.ErrNotExist
	}
	// Without a shadow copy the walk names files relative to the current
	// folder. Leave those names to the bare drive as it is.
	if drive, ok := a.bareDrive(root); ok && len(key) > len(drive) && os.IsPathSeparator(key[len(drive)]) {
		root = drive + string(os.PathSeparator)
	}
	if a.rel != nil {
		return a.rel(root, key)
	}
	return filepath.Rel(root, key)
}

func (a *autoSelection) entryKey(f SnapshotFile) string {
	return a.liveKey(journalEntryKey(f))
}

// Match only the root, before the external sort. The relative name remains
// byte-exact so case twins below the root still have separate join keys.
// A Windows directory can be case-sensitive. Confirm each alternate spelling
// against the selected root. Bound both positive and negative answers per
// root. Without an answer the spelling stays distinct, so nothing is reused
// from it, but matchUnanswered keeps its entries from counting as deleted.
func (a *autoSelection) liveKey(key string) string {
	if a == nil || len(a.windowsRoots) == 0 || key == "" {
		return key
	}
	key = a.driveKey(filepath.Clean(key))
	for _, root := range a.windowsRoots {
		if !startsAtRoot(key, root) {
			continue
		}
		old := key[:len(root)]
		if old == root {
			return key
		}
		if strings.EqualFold(root, old) && a.sameRoot(root, old) {
			return root + key[len(old):]
		}
	}
	return key
}

func startsAtRoot(key, root string) bool {
	return len(key) == len(root) || len(key) > len(root) && (os.IsPathSeparator(root[len(root)-1]) || os.IsPathSeparator(key[len(root)]))
}

// unansweredRoots returns the selected folders that a key would belong to if
// its spelling, for which there is no answer, names the same folder. Each
// has the length of that spelling, the longest comes first. A key with the
// exact spelling of an equally long folder needs no answer.
func (a *autoSelection) unansweredRoots(key string) []string {
	if a == nil || !a.unanswered {
		return nil
	}
	var found []string
	for _, root := range a.windowsRoots {
		if !startsAtRoot(key, root) {
			continue
		}
		old := key[:len(root)]
		if old == root {
			if len(found) > 0 && len(found[0]) > len(root) {
				break
			}
			return nil
		}
		if strings.EqualFold(root, old) && a.aliases[root][old] == unverifiedRoot {
			found = append(found, root)
		}
	}
	return found
}

type rootMatch byte

const (
	unverifiedRoot rootMatch = iota
	distinctRoot
	identicalRoot
)

func (a *autoSelection) sameRoot(root, old string) bool {
	const maxSpellings = 16
	seen := a.aliases[root]
	if same, ok := seen[old]; ok {
		return same == identicalRoot
	}
	if len(seen) >= maxSpellings || a.ctx != nil && a.ctx.Err() != nil {
		a.unanswered = true
		return false
	}
	if seen == nil {
		if a.aliases == nil {
			a.aliases = make(map[string]map[string]rootMatch)
		}
		seen = make(map[string]rootMatch)
		a.aliases[root] = seen
	}
	stat := a.stat
	if stat == nil {
		stat = os.Stat
	}
	current, err := stat(root)
	if errors.Is(err, os.ErrNotExist) {
		// A link whose target is gone can still be compared itself.
		stat = os.Lstat
		current, err = stat(root)
	}
	result := unverifiedRoot
	if err == nil && (a.ctx == nil || a.ctx.Err() == nil) {
		prior, err := stat(old)
		if err == nil {
			result = distinctRoot
			if os.SameFile(current, prior) {
				result = identicalRoot
			}
		}
	}
	if result == unverifiedRoot {
		a.unanswered = true
	}
	seen[strings.Clone(old)] = result
	return result == identicalRoot
}

// buildPreviousIndex converts a previous snapshot's file list into the
// lookup map decideFile compares walked files against, keyed by
// journalEntryKey — the SAME originalPath-else-sourcePath rule the
// checkpoint journal uses (see journalEntryKey/journalLookupKey) — so a
// stable logical file matches its prior entry regardless of whether VSS
// rewrote SourcePath in either run. Returns nil for a nil prev (no usable
// previous manifest), which decideFile treats identically to a miss on
// every lookup (always decideUpload).
func buildPreviousIndex(prev *Snapshot) map[string]SnapshotFile {
	return (*autoSelection)(nil).buildPreviousIndex(prev)
}

func (a *autoSelection) buildPreviousIndex(prev *Snapshot) map[string]SnapshotFile {
	if prev == nil {
		return nil
	}
	// #5582: a previous manifest written before case-twin keys existed can
	// record two entries whose objects fold onto each other. On a
	// case-insensitive store that is ONE object holding the last writer's
	// bytes, so referencing either would carry the corruption forward
	// forever (an unchanged file never re-uploads). Leave them out of the
	// index: both re-upload this run, under distinct keys, and the chain
	// heals. On a case-sensitive store this costs one extra upload per twin.
	tainted := foldCollidingBackupPaths(prev.Files)
	idx := make(map[string]SnapshotFile, len(prev.Files))
	for _, f := range prev.Files {
		if a != nil && a.ctx != nil && a.ctx.Err() != nil {
			return nil
		}
		if tainted[f.BackupPath] {
			continue
		}
		idx[a.entryKey(f)] = f
	}
	return idx
}

// decideFile classifies a walked file f against the previous manifest's
// index prev (nil = no usable previous manifest → always decideUpload),
// implementing the design's decision table:
//
//   - no entry for f's key → decideUpload (new file).
//   - entry found but Size differs → decideUpload ("anything else" in the
//     design table — a size change is never a reference even if some other
//     signal matched).
//   - entry found, Size equal, ModTime equal → decideReference (the common
//     fast path — no hashing needed).
//   - entry found, Size equal, ModTime differs → sha256 the file: equal to
//     entry.Checksum → decideReference (with the refreshed ModTime); a hash
//     error OR a mismatch → decideUpload (fail closed — never reference a
//     file whose current bytes couldn't be verified against the old
//     checksum).
//
// A decideReference result's SnapshotFile carries the OLD entry's
// BackupPath + Checksum (the bytes already live under an older snapshot's
// prefix — BackupPath is absolute, so restore/verify need zero changes) and
// the CURRENT stat fields (Size/ModTime/Mode/SourcePath/OriginalPath) so
// the new manifest reflects this run's own view of the file. A decideUpload
// result's SnapshotFile is the zero value — the caller builds the real
// entry itself after the upload actually completes, exactly as before
// incremental backups existed.
func decideFile(f backupFile, prev map[string]SnapshotFile) (referenceDecision, SnapshotFile) {
	decision, entry, _ := decideFileHashed(f, prev)
	return decision, entry
}

// decideFileHashed is decideFile, also reporting whether the decision read
// and hashed the file (the size-equal, ModTime-differs row) — false when that
// read failed. The snapshot loop counts those reads as verified progress
// (#11014).
func decideFileHashed(f backupFile, prev map[string]SnapshotFile) (referenceDecision, SnapshotFile, bool) {
	return (*autoSelection)(nil).decideFileHashed(f, prev)
}

func (a *autoSelection) decideFileHashed(f backupFile, prev map[string]SnapshotFile) (referenceDecision, SnapshotFile, bool) {
	if f.kind != "" {
		// Content-less entries (symlinks/directories) are rebuilt from the
		// live filesystem on every run — see contentlessEntry (snapshot.go).
		// They never carry uploaded content, so "reference the old bytes"
		// is meaningless for them regardless of what the previous manifest
		// says about this key.
		return decideUpload, SnapshotFile{}, false
	}
	entry, ok := prev[a.liveKey(journalLookupKey(f))]
	if !ok {
		return decideUpload, SnapshotFile{}, false
	}
	return decideMatchedFile(f, entry)
}

// decideMatchedFile is the regular-file row shared by indexed and
// streaming lookups. Both have already matched the exact join key.
func decideMatchedFile(f backupFile, entry SnapshotFile) (referenceDecision, SnapshotFile, bool) {
	if entry.Size != f.size {
		return decideUpload, SnapshotFile{}, false
	}
	if entry.ModTime.Equal(f.modTime) {
		return decideReference, referenceEntry(f, entry), false
	}
	sum, err := sha256File(f.sourcePath)
	if err != nil {
		return decideUpload, SnapshotFile{}, false
	}
	if sum != entry.Checksum {
		return decideUpload, SnapshotFile{}, true
	}
	return decideReference, referenceEntry(f, entry), true
}

// referenceEntry builds the manifest entry for a file decideFile decided to
// reference: see decideFile's doc comment for exactly which fields come
// from the old entry vs. the current stat.
func referenceEntry(f backupFile, prevEntry SnapshotFile) SnapshotFile {
	return SnapshotFile{
		SourcePath:   f.sourcePath,
		OriginalPath: f.originalPath,
		BackupPath:   prevEntry.BackupPath,
		Size:         f.size,
		ModTime:      f.modTime,
		Checksum:     prevEntry.Checksum,
		Mode:         uint32(f.mode.Perm()),
		ModeBits:     f.modeBits,
		Owner:        f.owner,
		WinAttrs:     f.winAttrs,
	}
}

// isReferenceEntry reports whether entry's bytes live under an OLDER
// snapshot's prefix rather than snapshotID's own — the design's "no isRef
// flag" signal: a BackupPath outside the owning snapshot's own prefix IS
// the reference marker, since restore/verify already resolve BackupPath as
// an absolute key regardless of which snapshot's prefix it falls under.
// RunBackupContext uses this to derive BackupJob.ReferencedFiles/
// ReferencedBytes purely by inspecting the finished manifest, so Snapshot
// itself never needs extra reference-count fields (the manifest stays
// clean — see the design's manifest-v2 section).
func isReferenceEntry(entry SnapshotFile, snapshotID string) bool {
	if entry.BackupPath == "" {
		// A content-less entry (symlink/directory — see SnapshotFile.Kind)
		// has no uploaded object at all, so it can never "belong to" any
		// snapshot's prefix, older or otherwise: it is rebuilt fresh from
		// the live filesystem on every run (decideFile always returns
		// decideUpload for one). An empty BackupPath trivially fails the
		// HasPrefix check below against ANY non-empty ownPrefix, which
		// would otherwise misclassify it as a reference into some other
		// snapshot — including on the very first run, which has no
		// previous snapshot to reference at all (review finding, PR #5520).
		return false
	}
	ownPrefix := path.Join(snapshotRootDir, snapshotID) + "/"
	return !strings.HasPrefix(entry.BackupPath, ownPrefix)
}

// NOTE: this package used to also carry isUnderDir/markSystemStateFiles/
// systemStateArtifactsMissing, a detector for the #3026 failure signature (a
// manifest recording system-state artifacts that the file walk never actually
// saw). That whole mechanism assumed system-state artifacts were walked as
// ordinary files (appended into backupPaths) alongside everything else.
// Wave 1 of the D15 bare-metal-recovery contract (see
// docs/superpowers/plans/backup/2026-09-09-bmr-system-state-contract.md)
// moved system-state artifacts to their own remote prefix, published
// directly from the manifest by publishSystemState (snapshot.go) rather than
// discovered via the file walk — so a walked `files` slice never contains
// staging-dir entries at all anymore, and the old detector would misfire on
// EVERY run that collects any system state (markedFiles would always be 0).
// publishSystemState's own per-artifact stat/upload is a strictly stronger
// replacement: it fails loudly if an artifact the manifest describes isn't
// actually on disk, rather than inferring the mismatch indirectly from the
// file walk. Removed rather than left inert.
