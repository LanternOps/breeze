package backup

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/layout"
	"github.com/breeze-rmm/agent/internal/backup/literalpath"
	"github.com/breeze-rmm/agent/internal/backup/manifestsource"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/systemstate"
)

// SHA256File streams a file through SHA-256 and returns the lowercase-hex
// digest. Streaming keeps memory flat for large files. Exported so other
// packages needing the same "hash this restored file and compare" check
// (the rebuild engine's validate phase) never drift from this package's own
// checksum logic — see sha256File, the unexported alias every call site in
// this package already uses.
func SHA256File(path string) (string, error) {
	return sha256WithOpener(path, openSourceFile)
}

func openSourceFile(path string) (io.ReadCloser, error) { return literalpath.Open(path) }

func sha256WithOpener(path string, open func(string) (io.ReadCloser, error)) (string, error) {
	f, err := open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// sha256File is an unexported alias for SHA256File — kept so every existing
// call site in this package (written before SHA256File was exported) needs
// no change.
func sha256File(path string) (string, error) { return SHA256File(path) }

// plannedDecision is a dedupe decision made while planning uploads.
type plannedDecision struct {
	decided  bool
	decision referenceDecision
	ref      SnapshotFile
}

// plannedOrDecide returns the planned decision for files[i], or decides now.
// hashed reports whether deciding now had to hash the file; a planned
// decision was already counted when it was planned.
func (a *autoSelection) plannedOrDecide(planned []plannedDecision, i int, file backupFile, prevIndex map[string]SnapshotFile) (decision referenceDecision, ref SnapshotFile, hashed bool) {
	if i < len(planned) && planned[i].decided {
		return planned[i].decision, planned[i].ref, false
	}
	return a.decideFileHashed(file, prevIndex)
}

const (
	snapshotRootDir     = "snapshots"
	snapshotFilesDir    = "files"
	snapshotManifestKey = "manifest.json"
	// layoutManifestKey is mirrored by apps/api's backupSnapshotStorage.ts
	// BACKUP_LAYOUT_MANIFEST_KEY — they must stay byte-identical.
	layoutManifestKey = "layout.json"

	// publishMargin is subtracted from the lease deadline at publish time
	// (D18 §3.1): the server keeps a job's base pinned for
	// lease+publishMargin precisely so a manifest PUT that STARTS inside
	// the margin has room to finish before the server's pin lapses. Must
	// match the API's BACKUP_PUBLISH_MARGIN_MS default —
	// backupAgentContract.test.ts asserts the two stay equal.
	publishMargin = 1 * time.Hour

	// systemStateDir is the remote sub-prefix, under a snapshot, where system
	// state artifacts and their own manifest live — a dedicated tree, never
	// the ordinary files/ tree. This is Option A of the D15 bare-metal-
	// recovery contract (docs/superpowers/plans/backup/
	// 2026-09-09-bmr-system-state-contract.md): the consumer (agent/internal/
	// backup/bmr/bmr.go's systemStatePath) already expects exactly this
	// layout, so the value here MUST match that constant.
	systemStateDir = "system-state"
	// systemStateManifestKey mirrors snapshotManifestKey, scoped to
	// systemStateDir. Also caught by isManifestPath (basename match), so
	// leaseGate (D18 §3.1) fences a system-state manifest publish exactly
	// like the ordinary snapshot manifest — see leaseGate's doc comment.
	systemStateManifestKey = "manifest.json"
	// systemStateManifestSchemaVersion mirrors systemstate.manifestSchemaVersion
	// (that package's own unexported constant) — see publishSystemState's
	// doc comment for why the backup package also stamps it.
	systemStateManifestSchemaVersion = 1
)

// uploadLeaseInterval is how often createSnapshotWithProgress refreshes
// snapshots/<id>/upload.lease while uploading (D18 §3.4), so a
// long-running single-object upload keeps the prefix's newest object
// fresh. MUST stay well under the API's manifest-less-prefix GC window
// (journalMaxAge + 48h grace = 9 days) — backupAgentContract.test.ts
// asserts this. A package-level var (not const) so tests can shrink it.
var uploadLeaseInterval = 15 * time.Minute

// newUploadLeaseTicker starts the clock that drives upload.lease refreshes
// and returns its tick channel and stop func. It is a package var solely so
// tests can deliver a tick at a chosen point in an upload instead of racing a
// wall-clock interval against a loaded scheduler (#8828); production code
// never reassigns it.
var newUploadLeaseTicker = func(d time.Duration) (<-chan time.Time, func()) {
	ticker := time.NewTicker(d)
	return ticker.C, ticker.Stop
}

// leaseGate wraps a BackupProvider so publishing a snapshot manifest past
// its server-granted publish lease (or, for a resumed run, past the
// checkpoint journal's max age) fails closed instead of publishing a
// manifest the server can no longer trust (D18 §3.1/§3.4). Only
// isManifestPath uploads are gated — ordinary file uploads and the
// upload.lease heartbeat object pass straight through to the wrapped
// provider.
type leaseGate struct {
	providers.BackupProvider
	// publishLeaseExpiresAt is BackupConfig.PublishLeaseExpiresAt verbatim.
	// Zero value disables the lease check (legacy server, no field sent).
	publishLeaseExpiresAt time.Time
	// journal is this run's checkpoint journal, or nil. Only a RESUMED
	// journal (journal.resumed) is checked against journalMaxAge — a fresh
	// journal's age is irrelevant here.
	journal *snapshotJournal
}

func (g *leaseGate) checkPublish(remotePath string) error {
	if !isManifestPath(remotePath) {
		return nil
	}
	if g.publishLeaseExpiresAt.IsZero() {
		// P1 fix: a zero lease reaching here means the "server-owned mode
		// implies a non-zero lease" invariant (enforced at payload
		// validation, exec_backup.go) was violated somewhere upstream.
		// Fail CLOSED — refusing to publish is always safe; treating an
		// absent lease as "no lease configured, proceed" is exactly the
		// fail-open bug this gate exists to prevent, and this gate is only
		// ever installed when server-owned mode is on (see backup.go's
		// call site), so there is no legitimate zero-lease case here.
		return ErrPublishLeaseExpired
	}
	if time.Now().Add(publishMargin).After(g.publishLeaseExpiresAt) {
		return ErrPublishLeaseExpired
	}
	if g.journal != nil && g.journal.resumed && g.journal.Age() >= journalMaxAge {
		return ErrJournalExpiredAtPublish
	}
	return nil
}

// Upload implements providers.BackupProvider.
func (g *leaseGate) Upload(localPath, remotePath string) error {
	if err := g.checkPublish(remotePath); err != nil {
		return err
	}
	return g.BackupProvider.Upload(localPath, remotePath)
}

// UploadContext implements contextUploader. Declared unconditionally (even
// when the wrapped provider doesn't support it) so uploadSnapshotFile's
// type assertion on the WRAPPER always succeeds and the lease check always
// runs; it falls back to a plain Upload when the wrapped provider lacks
// context support, exactly like uploadSnapshotFile itself does.
func (g *leaseGate) UploadContext(ctx context.Context, localPath, remotePath string) error {
	if err := g.checkPublish(remotePath); err != nil {
		return err
	}
	if u, ok := g.BackupProvider.(contextUploader); ok {
		return u.UploadContext(ctx, localPath, remotePath)
	}
	return g.BackupProvider.Upload(localPath, remotePath)
}

// UploadWithDigest implements providers.DigestUploader with the same publish
// check as UploadContext. When the wrapped provider has no digest support it
// uploads nothing and answers providers.ErrDigestUnavailable, so the caller
// stages a copy and uploads that through UploadContext (checked again).
func (g *leaseGate) UploadWithDigest(ctx context.Context, localPath, remotePath string) (providers.UploadDigest, error) {
	if err := g.checkPublish(remotePath); err != nil {
		return providers.UploadDigest{}, err
	}
	if du, ok := g.BackupProvider.(providers.DigestUploader); ok {
		return du.UploadWithDigest(ctx, localPath, remotePath)
	}
	return providers.UploadDigest{}, fmt.Errorf("%w: %T", providers.ErrDigestUnavailable, g.BackupProvider)
}

// unwrapProvider returns the provider a leaseGate wraps, or provider itself.
func unwrapProvider(provider providers.BackupProvider) providers.BackupProvider {
	if g, ok := provider.(*leaseGate); ok {
		return g.BackupProvider
	}
	return provider
}

// snapshotIDIssuerOf returns the brokered writer behind provider, if any: a
// run writing through one uses the snapshot id the control plane issued.
func snapshotIDIssuerOf(provider providers.BackupProvider) (providers.SnapshotIDIssuer, bool) {
	issuer, ok := unwrapProvider(provider).(providers.SnapshotIDIssuer)
	return issuer, ok
}

// storedObjectDigesterOf returns the provider behind provider that can read
// a stored object's digest back, if any.
func storedObjectDigesterOf(provider providers.BackupProvider) (providers.StoredObjectDigester, bool) {
	d, ok := unwrapProvider(provider).(providers.StoredObjectDigester)
	return d, ok
}

// writerFenceOf returns the brokered writer's fence behind provider, if any.
func writerFenceOf(provider providers.BackupProvider) (providers.WriterFence, bool) {
	f, ok := unwrapProvider(provider).(providers.WriterFence)
	return f, ok
}

// runSnapshotID is the id a new snapshot written through provider takes: the
// issued one for a brokered writer, otherwise a freshly minted one.
func runSnapshotID(provider providers.BackupProvider) string {
	if issuer, ok := snapshotIDIssuerOf(provider); ok {
		return issuer.SnapshotID()
	}
	return newSnapshotID()
}

// Snapshot represents a point-in-time backup.
type Snapshot struct {
	ID        string         `json:"id"`
	Timestamp time.Time      `json:"timestamp"`
	Files     []SnapshotFile `json:"files"`
	// Junctions are the NTFS directory junctions captured as links (#7325),
	// recreated on restore. Deliberately NOT entries in Files, so readers
	// that predate them ignore them — see junction.go. Omitted when the run
	// met none, keeping every other manifest byte-identical.
	Junctions []SnapshotJunction `json:"junctions,omitempty"`
	// SecurityDescriptors is the run's deduplicated table of captured NTFS
	// security descriptors (self-relative, base64), indexed 1-based by
	// SnapshotFile.SDIndex — see sdTable. Omitted when nothing was captured.
	SecurityDescriptors []string `json:"securityDescriptors,omitempty"`
	Size                int64    `json:"size"`
	// FormatVersion marks manifest v2 (reference entries + BaseSnapshotID).
	// Omitted (zero value) on a full backup that never consulted a previous
	// manifest, matching a v1 manifest byte-for-byte for that case. A v1
	// reader is never required (backups have no production users yet — see
	// the design doc) but a v1 manifest still parses fine regardless, since
	// both new fields are omitempty/zero-value-safe.
	FormatVersion int `json:"formatVersion,omitempty"`
	// BaseSnapshotID is the previous snapshot this manifest was compared
	// against, for provenance/debugging. Set only when previousManifest
	// actually found and returned a usable previous snapshot — never a
	// blind "most recent snapshot ID", since a fetch/parse failure means no
	// comparison happened at all (fail-open full run).
	BaseSnapshotID string `json:"baseSnapshotId,omitempty"`
	// BackupIdentity stamps which device + destination + run-kind produced
	// this snapshot (see BackupManager.runBackupIdentity). A bucket can hold
	// snapshots from multiple devices with no key prefix between them, so
	// "the newest snapshot in the bucket" is not the same question as "the
	// newest snapshot for THIS device" — previousManifest uses this field to
	// tell the two apart when picking an incremental-dedupe base (D6):
	// referencing another device's — or another run-kind's — object bytes as
	// though they were this device's own previous backup is a correctness
	// bug, not just a missed optimization. Omitted (empty) when this run has
	// no known identity (e.g. BackupConfig.AgentID unset) or predates this
	// field; previousManifest treats an empty BackupIdentity as matching
	// NOTHING, including another empty one, rather than guessing.
	BackupIdentity string `json:"backupIdentity,omitempty"`
	// UploadFailures records this run's per-file upload failures (skipped,
	// stalled, or retry-exhausted files) when the snapshot still partially
	// succeeded. In-memory only — `json:"-"` keeps it out of both the uploaded
	// manifest and the wire command result. RunBackupContext folds it into the
	// job's Warning/ErrorCount so a partial snapshot never presents server-side
	// as a green job with zero errors (an incomplete restore point that looks
	// complete).
	UploadFailures []error `json:"-"`
	// IncompleteFiles is how many files this run intended to back up but could
	// not upload. Unlike UploadFailures it IS serialized into the manifest,
	// because the manifest is the only thing a later reader has: a file that
	// failed to upload is simply absent from Files, so a verification that
	// walks Files alone finds every object it lists and reports `passed` with
	// zero failures on a demonstrably incomplete restore point (#6350).
	// VerifyIntegrityContext reads this to refuse `passed`.
	IncompleteFiles int `json:"incompleteFiles,omitempty"`
	// IncompleteFilePaths names the files counted by IncompleteFiles, capped
	// at maxManifestIncompletePaths — the full list can be thousands of
	// entries and the manifest is downloaded on every verify/restore.
	IncompleteFilePaths []string `json:"incompleteFilePaths,omitempty"`
	// VolatileFiles counts this run's entries recorded with Volatile: true
	// (see that field). In-memory only, like UploadFailures — RunBackupContext
	// folds it into a job Warning so a run with volatile files is visible
	// server-side instead of silently carrying entries whose mismatch checks
	// are quietly downgraded to warnings on every future restore/verify.
	VolatileFiles int `json:"-"`
	// PublishedObjects holds, per attestation role, the control objects this
	// run itself uploaded for this snapshot, with the digests of the uploaded
	// bytes (see publishControlObject). In-memory only. Empty for a snapshot
	// read back from storage.
	PublishedObjects map[string]PublishedObject `json:"-"`
	// attestationWithheld, when set, says why this run must not attest the
	// snapshot even though it published its control objects.
	attestationWithheld string
	CoverageKind        string        `json:"coverageKind,omitempty"`
	Coverage            *SeedCoverage `json:"coverage,omitempty"`

	SeedExcludeFingerprint string `json:"seedExcludeFingerprint,omitempty"`

	segmented bool // the stored manifest is a format 4 root
}

// SnapshotFile captures metadata for a backed up file.
//
// Checksum + Mode were added so integrity/test-restore can detect silent
// corruption and so restore can reapply Unix permissions. Both are
// `omitempty`: manifests written before this change carry neither, and the
// verify/restore paths treat an absent value as "not available" and fall back
// gracefully (size-only check on verify, default mode on restore).
// Entry kinds. "" (the zero value) is a regular file with uploaded content.
const (
	KindSymlink = "symlink"
	KindDir     = "dir"
)

// manifestFormatFidelity marks a manifest that carries content-less entries
// (symlinks/directories) and/or ownership — bare-metal W02. Readers older
// than W02 ignore the fields and would try to download an empty BackupPath
// for a symlink; every reader in this repo checks HasContent() first.
const manifestFormatFidelity = 3

// FileOwner is the Unix owner of an entry. Nil on Windows and in manifests
// written before W02.
type FileOwner struct {
	UID int `json:"uid"`
	GID int `json:"gid"`
}

// PathUsers names everybody besides root who can exchange the folder that holds
// a link, or what stands on the way to it. The way starts at the root folder
// and goes name by name as the path of the entry spells it. Where a name is a
// link, it goes on along that link's target.
//
//	{"uids":[]}        nobody: all folders and links on the way are root's
//	{"uids":[33,1000]} the owners of these folders and links, except root,
//	                   each once, in ascending order
//	{"unknown":true}   it could not be read, or changed meanwhile, or more can
//	                   than the owners: a folder on the way is writable for all
//	                   without the sticky bit, or (Linux) by its access list
//
// The write permission of a group does not count. Access lists of macOS and of
// network file systems are not looked at. The link itself does not count
// either: its owner is SnapshotFile.Owner.
type PathUsers struct {
	UIDs    []int `json:"uids,omitzero"` // nil only if Unknown
	Unknown bool  `json:"unknown,omitempty"`
}

type SnapshotFile struct {
	SourcePath string    `json:"sourcePath"`
	BackupPath string    `json:"backupPath"`
	Size       int64     `json:"size"`
	ModTime    time.Time `json:"modTime"`
	// Checksum is the lowercase-hex SHA-256 of the ORIGINAL (uncompressed)
	// bytes the upload read and stored — the digest of the upload itself
	// (see uploadWithDigest), never a separate read of the source. Size is
	// the length of those same bytes. Verify/restore compare it against the bytes returned by
	// provider.Download(), which yields the original source bytes for every
	// provider: the S3 provider stores the object verbatim,
	// and LocalProvider stores it gzip-compressed (the .gz suffix) but
	// decompresses on download. Do NOT assume the *stored* object equals the
	// source bytes — that holds only for the S3 provider, not LocalProvider.
	Checksum string `json:"checksum,omitempty"`
	// Mode is the file's Unix permission bits (os.FileMode.Perm(), low 9 bits
	// only — setuid/setgid/sticky are intentionally NOT captured or restored),
	// reapplied on restore. 0 means "unknown" (an older manifest) → restore
	// leaves the OS default. Caveat: a file legitimately at mode 0000 also
	// stores as 0 and is therefore treated as "unknown" (left at the OS default
	// rather than restored to 0000) — an accepted limitation.
	Mode uint32 `json:"mode,omitempty"`
	// OriginalPath is SourcePath reconstructed back through a VSS
	// shadow-copy rewrite — see backupFile.originalPath. Empty (and thus
	// omitted, keeping non-VSS manifests byte-identical to before this
	// field existed) except on Windows runs where VSS was active and this
	// file's root was actually rewritten. journalEntryKey uses this instead
	// of SourcePath when present, since SourcePath is a fresh per-run
	// shadow-copy device path under VSS and would never match across runs.
	OriginalPath string `json:"originalPath,omitempty"`
	// Kind is "" for a regular file (content uploaded at BackupPath),
	// KindSymlink or KindDir for content-less entries (BackupPath, Checksum
	// and Size are empty/zero). LinkTarget is the verbatim readlink result.
	Kind       string `json:"kind,omitempty"`
	LinkTarget string `json:"linkTarget,omitempty"`
	// ModeBits is the full Unix mode (perm + setuid/setgid/sticky), unlike
	// Mode which is perm-only for compatibility. 0 = unknown.
	ModeBits uint32 `json:"modeBits,omitempty"`
	// Owner is nil when unknown (Windows, pre-W02 manifests).
	Owner *FileOwner `json:"owner,omitempty"`
	// PathUsers tells who besides the system can exchange a KindSymlink entry
	// or a folder on the way to it. Nil when not recorded: for every other
	// entry, on Windows, and in manifests older than this field.
	PathUsers *PathUsers `json:"pathUsers,omitempty"`
	// Volatile is true when the source file kept changing while it was being
	// backed up (grew/shrank/rewritten between the pre-upload stat and the
	// re-upload retry — see reconcileAfterUpload). Size/Checksum still
	// describe exactly the bytes stored at BackupPath (the digest of the
	// upload that holds the object), but not necessarily the file's state at
	// any single instant an observer could point to. Restore/verify treat a size or checksum mismatch on a
	// Volatile entry as a warning, not a failed file (#5581) — the file is
	// inherently a moving target (a live log, the agent's own checkpoint
	// journal) and the manifest is already self-consistent with what was
	// uploaded. Omitted (false) for the overwhelming majority of files,
	// keeping ordinary manifests byte-identical to before this field existed.
	Volatile bool `json:"volatile,omitempty"`
	// Placeholder is true ONLY for a KindDir entry that the walker force-
	// recorded because the directory itself matched a user/preset exclude
	// pattern (#5493) — e.g. /proc, /tmp under the whole-machine preset.
	// Its mode/owner exist so a rebuild into an EMPTY tree still gets them,
	// but they were never a deliberate "this directory's permissions
	// matter" capture the way a genuinely empty or non-default-mode dir
	// entry's are. Restore honors that distinction: mode/owner are applied
	// only when creating the directory fresh; an ALREADY-EXISTING
	// directory is left untouched, so an ordinary backup_restore can never
	// silently revert permissions a customer tightened on an excluded
	// directory after the backup ran (review fix). Never set for a
	// genuinely empty or non-default-mode directory, nor for a file or
	// symlink. Omitted (false) for every manifest written before this field
	// existed, keeping them byte-identical.
	Placeholder bool `json:"placeholder,omitempty"`
	// WinAttrs is the file's preserved Windows file attributes (#5407) —
	// Hidden, System, ReadOnly, Temporary, NotContentIndexed and SparseFile.
	// 0 means "unknown" (a non-Windows backup, or any manifest written
	// before this field existed) → restore leaves whatever the fresh write
	// produced, so pre-existing manifests stay byte-identical and behave
	// exactly as before. Archive is deliberately not captured — see
	// securefs.PreservedWinAttrs.
	WinAttrs uint32 `json:"winAttrs,omitempty"`
	// SDIndex is the 1-based slot of this entry's NTFS security descriptor
	// in Snapshot.SecurityDescriptors — see sdTable. 0 = none captured
	// (capture off, a symlink, non-Windows, a per-entry capture failure, or
	// a manifest older than this field). -1 = permission table limit reached,
	// restore with restrictive permissions.
	SDIndex int `json:"sdIndex,omitempty"`
	// SeedRoot is the walk label, independent of the object key. A reference
	// may name an older snapshot and overlapping roots share a live path.
	CapturedLive bool   `json:"capturedLive,omitempty"`
	SeedRoot     string `json:"seedRoot,omitempty"`
}

// HasContent reports whether the entry has an uploaded object at BackupPath.
func (f SnapshotFile) HasContent() bool { return f.Kind == "" }

func (f *SnapshotFile) stripSeedMetadata() {
	f.SeedRoot, f.CapturedLive = "", false
}

// snapshotNeedsFidelityFormat reports whether files contains any
// content-less entry, ownership, or a captured security descriptor — see
// manifestFormatFidelity.
func snapshotNeedsFidelityFormat(files []SnapshotFile) bool {
	for _, f := range files {
		if f.Kind != "" || f.Owner != nil || f.SDIndex > 0 {
			return true
		}
	}
	return false
}

// contentlessEntry builds the manifest entry for a symlink or directory:
// nothing is uploaded, so BackupPath/Checksum/Size stay empty.
func contentlessEntry(f backupFile) SnapshotFile {
	return SnapshotFile{
		SourcePath:   f.sourcePath,
		OriginalPath: f.originalPath,
		ModTime:      f.modTime,
		Kind:         f.kind,
		LinkTarget:   f.linkTarget,
		ModeBits:     f.modeBits,
		Owner:        f.owner,
		PathUsers:    f.pathUsers,
		Placeholder:  f.placeholder,
		WinAttrs:     f.winAttrs,
	}
}

// journalEntryKey returns the checkpoint-journal resume key for f:
// OriginalPath when set (VSS rewrote SourcePath to a per-run-ephemeral
// shadow-copy device path), else SourcePath itself (the common, non-VSS
// case, where SourcePath is already stable across runs).
func journalEntryKey(f SnapshotFile) string {
	if f.OriginalPath != "" {
		return f.OriginalPath
	}
	return f.SourcePath
}

// journalLookupKey is journalEntryKey's backupFile-side counterpart, used
// before a file has been uploaded (and thus before a SnapshotFile exists
// for it) to look up whether a prior run's journal already has it.
func journalLookupKey(f backupFile) string {
	if f.originalPath != "" {
		return f.originalPath
	}
	return f.sourcePath
}

type contextUploader interface {
	UploadContext(ctx context.Context, localPath, remotePath string) error
}

// RunProgress is one backup_run progress report. Counters are cumulative
// for the run except the phase-local file count during scanning and checking.
type RunProgress struct {
	Phase, WriterWaitUntil                                   string
	SeedFilesCovered, SeedFilesCoveredOnly, SeedBytesCovered int64
	SeedBytesCoveredCumulative                               bool
	SliceSecondsLeft, SliceCallsLeft, SliceObjectsLeft       int64
	SliceStopReason                                          string
	SeedPhase                                                string
	SeedEntriesInventoried                                   int64
	SeedFilesInventoried, SeedBytesInventoried               int64
	SeedInventoryComplete                                    bool
	// Scanning and checking report entries visited in PhaseFiles.
	PhaseFiles int
	// During the file pass FilesDone/BytesDone are files and bytes completed so far (uploaded,
	// resumed from the checkpoint journal, or referenced from the dedupe
	// base) out of the known FilesTotal/BytesTotal. Their meaning is
	// unchanged by the Verified counters below (#5410 accounting).
	FilesDone, FilesTotal int
	BytesDone, BytesTotal int64
	// UploadedBytes excludes resumed, referenced and recovered objects. BytesDone still measures logical progress.
	UploadedBytes *int64
	// VerifiedFiles/VerifiedBytes count files, and their source sizes, that
	// the run has finished CHECKING before deciding whether to upload them:
	// the resume pass that re-reads every journaled file (and, for a
	// snapshot continued from another job, the stored object) and the
	// dedupe pre-pass that hashes a file whose modification time moved.
	// Counted whether or not the check matched. These phases can read
	// terabytes without completing a single upload, so without this counter
	// a healthy resume looked wedged to the server's no-progress reaper
	// (#11014).
	VerifiedFiles int
	VerifiedBytes int64
	// SnapshotID is the ID of the snapshot currently being written, or ""
	// for emissions that happen before a snapshot exists (the pre-scan
	// whole-run keepalive and the "scanning done" totals notice, both in
	// backup.go). It is carried on every progress emission so the SERVER
	// learns the snapshot ID while the run is still in flight, instead of
	// only from the terminal result (#3006): a dropped terminal result then
	// still leaves backup_jobs.snapshot_id pointing at the objects that were
	// actually uploaded, so the snapshot can be adopted into a restore point
	// rather than orphaned in the bucket forever.
	SnapshotID string
}

// ProgressFn reports snapshot progress (see RunProgress). Called from the
// snapshot loop, throttled (see progressThrottle) except for a final
// unconditional call after the last file.
type ProgressFn func(RunProgress)

// progressThrottle is the minimum interval between ProgressFn invocations
// from the snapshot loop (the final call after the loop always fires
// regardless of this interval).
var progressThrottle = 3 * time.Second

// setProgressThrottleForTest overrides progressThrottle so tests can observe
// a callback on every file instead of waiting out the real interval. Call
// the returned restore func (typically via defer) to put the real value
// back.
func setProgressThrottleForTest(d time.Duration) (restore func()) {
	old := progressThrottle
	progressThrottle = d
	return func() { progressThrottle = old }
}

// progressKeepaliveInterval is how often the keepalive goroutine in
// createSnapshotWithProgress re-emits the CURRENT progress counters while a
// run with a non-nil callback is in flight. The upload loop only emits after
// each COMPLETED file, so a single file whose upload (or 30s retry backoff)
// takes longer than the server's stale-progress reaper window would look
// dead server-side and get killed mid-upload — then resume from byte 0 next
// run and get killed again, never completing. The keepalive re-sends the
// counters, which keeps the job's liveness (last_keepalive_at) fresh; since
// #2798 the server advances last_progress_at only when a counter (bytes,
// files, or the #11014 verified counters) has actually grown.
var progressKeepaliveInterval = 30 * time.Second

// setProgressKeepaliveIntervalForTest overrides progressKeepaliveInterval so
// tests can observe a keepalive emission without waiting out the real 30s.
// Call the returned restore func (typically via defer) to put the real value
// back.
func setProgressKeepaliveIntervalForTest(d time.Duration) (restore func()) {
	old := progressKeepaliveInterval
	progressKeepaliveInterval = d
	return func() { progressKeepaliveInterval = old }
}

// uploadMinThroughputBps is the deadline floor: assume >=64 KiB/s or declare
// the link stalled.
const uploadMinThroughputBps = 64 * 1024

var uploadTimeoutFloor = 5 * time.Minute

// setUploadTimeoutFloorForTest overrides uploadTimeoutFloor so tests can
// exercise the per-file deadline path without waiting 5 minutes. Call the
// returned restore func (typically via defer) to put the real floor back.
func setUploadTimeoutFloorForTest(d time.Duration) (restore func()) {
	old := uploadTimeoutFloor
	uploadTimeoutFloor = d
	return func() { uploadTimeoutFloor = old }
}

// uploadTimeoutCeiling caps uploadDeadline (#7105). Before the cap the
// deadline scaled linearly with no ceiling: ~17 h for a 4 GB file and ~7 days
// for a 40 GB one, so a black-holed multipart body held the upload loop for
// days (#2798).
//
// 24 h, and not the "an hour is generous" #2798 floated, because a cap only
// helps if it never fires on an upload that is actually moving. A file that
// hits the cap is retried once and then SKIPPED, and every later run restarts
// it from zero, so a cap below a real file's transfer time drops that file
// from every backup, permanently. 24 h still carries a 40 GB file (a PST, a
// VHDX) over a ~4 Mbit/s uplink — the same 512 KiB/s floor rate the server's
// stall reaper assumes — and it equals the server's own no-transfer ceiling
// (BACKUP_NO_TRANSFER_MAX_WINDOW_MS in apps/api/src/jobs/staleCommandReaper.ts),
// so the agent never outwaits the window the server would give the same job.
//
// The cap binds from ~5.3 GiB up (24 h at uploadMinThroughputBps). The faster
// stall signal is now server-side: agents since #7097 report in-file byte
// progress, so a wedged upload stops advancing transferred_size and the
// reaper's no-transfer rule stops the job long before this deadline.
const uploadTimeoutCeiling = 24 * time.Hour

// uploadDeadline returns the per-file upload deadline for a file of the given
// size, scaled to size at uploadMinThroughputBps and clamped to
// [uploadTimeoutFloor, uploadTimeoutCeiling]. A stalled per-file upload is
// treated as a per-file failure (skip and continue), not a job abort — see
// CreateSnapshotContext.
func uploadDeadline(size int64) time.Duration {
	secs := size / uploadMinThroughputBps
	// Compare in seconds before converting: a Duration is int64 nanoseconds,
	// so scaling an absurd size would overflow before any clamp could see it.
	if secs >= int64(uploadTimeoutCeiling/time.Second) {
		return uploadTimeoutCeiling
	}
	d := time.Duration(secs) * time.Second
	if d < uploadTimeoutFloor {
		return uploadTimeoutFloor
	}
	return d
}

// uploadRetryDelay is the backoff wait before the single per-file upload
// retry (see the retry loop in createSnapshotWithProgress). It is
// interruptible by job-context cancellation.
var uploadRetryDelay = 30 * time.Second

// setUploadRetryDelayForTest overrides uploadRetryDelay so tests can exercise
// the per-file retry path without waiting out the real backoff. Call the
// returned restore func (typically via defer) to put the real delay back.
func setUploadRetryDelayForTest(d time.Duration) (restore func()) {
	old := uploadRetryDelay
	uploadRetryDelay = d
	return func() { uploadRetryDelay = old }
}

// shortUploadRetryDelay is the backoff for a source-permission denial
// (retryAfterShortDelay — see classifyUploadFailure). An NTFS ACL never clears,
// so the wait exists purely to ride out an AV/indexer/filter-driver hold.
//
// One second is an operational tradeoff, not a guarantee: Windows promises
// nothing about how quickly such a hold clears, so this does narrow the
// recovery window compared with the 30s backoff. It is still the right call —
// the retry itself (the thing that actually recovers a transient hold) is
// preserved, and the 27-29s per denied file it removes is what let a run
// outlive its own shadow copy and lose EVERY file (#3259 -> #3260).
var shortUploadRetryDelay = 1 * time.Second

// setShortUploadRetryDelayForTest overrides shortUploadRetryDelay. Call the
// returned restore func (typically via defer) to put the real delay back.
func setShortUploadRetryDelayForTest(d time.Duration) (restore func()) {
	old := shortUploadRetryDelay
	shortUploadRetryDelay = d
	return func() { shortUploadRetryDelay = old }
}

// SetUploadRetryDelaysForTest sets both per-file retry backoffs to d and
// returns a restore func. Exported (test-only by convention, never called from
// non-test code, like SetVolumeNameForTest) so the helper's end-to-end tests
// in cmd/breeze-backup can run a whole backup against a failing store
// without waiting out the real 30s backoff per file.
func SetUploadRetryDelaysForTest(d time.Duration) (restore func()) {
	restoreDefault := setUploadRetryDelayForTest(d)
	restoreShort := setShortUploadRetryDelayForTest(d)
	return func() {
		restoreShort()
		restoreDefault()
	}
}

// retryDelayFor maps a retry policy to the wall-clock the upload loop spends
// before its single retry.
func retryDelayFor(policy uploadRetryPolicy) time.Duration {
	if policy == retryAfterShortDelay {
		return shortUploadRetryDelay
	}
	return uploadRetryDelay
}

// CreateSnapshot creates a new snapshot and uploads files via the provider.
func CreateSnapshot(provider providers.BackupProvider, files []backupFile) (*Snapshot, error) {
	return CreateSnapshotContext(context.Background(), provider, files)
}

// CreateSnapshotContext creates a new snapshot using the provided context.
// It does not report progress, does not checkpoint to a journal (no
// manager/destination-identity context to key one by), and does not
// dedupe against a previous manifest (always a full backup); see
// createSnapshotWithProgress for all three.
func CreateSnapshotContext(ctx context.Context, provider providers.BackupProvider, files []backupFile) (*Snapshot, error) {
	return createSnapshotWithProgress(ctx, provider, files, nil, nil, nil, nil)
}

// createSnapshotOption customizes a single createSnapshotWithProgress call.
// Functional options rather than more positional parameters: each option is
// needed by only a handful of call sites, out of dozens across this
// package's tests, and a positional parameter would force every other call
// site to pass an explicit zero value.
type createSnapshotOption func(*createSnapshotOptions)

// Count each worker result once, including successful uploads drained after
// a stop. A recovered object was already present before this run.
func (out fileUploadOutcome) uploadedSize() int64 {
	if !out.committed() || out.stored.recoveredBy != "" {
		return 0
	}
	return out.stored.Size
}

func (o *createSnapshotOptions) countUpload(out fileUploadOutcome) {
	if o.uploadedBytes != nil {
		*o.uploadedBytes += out.uploadedSize()
	}
}

type createSnapshotOptions struct {
	names                 *autoSelection
	uploadedBytes         *int64
	phases                *runPhases
	runIdentity           string
	uploadStagingDir      string
	systemStateStagingDir string
	systemStateManifest   *systemstate.SystemStateManifest
	layoutManifest        *layout.Manifest
	junctions             []SnapshotJunction
	onWarning             func(string)
	limits                manifestLimits
}

// withRunWarning receives non-fatal run warnings raised mid-pass (the window
// forecast, #11014), called from the caller's goroutine. RunBackupContext
// folds them into the job's Warning; they are delivered as they happen, so
// a run that later fails still carries them.
func withRunWarning(fn func(string)) createSnapshotOption {
	return func(o *createSnapshotOptions) { o.onWarning = fn }
}

// withRunIdentity stamps identity onto the new snapshot's BackupIdentity —
// see createSnapshotWithProgress's doc comment.
func withRunIdentity(identity string) createSnapshotOption {
	return func(o *createSnapshotOptions) { o.runIdentity = identity }
}

// withUploadStagingDir sets where uploadWithDigest stages an immutable copy
// of a file for a provider that cannot report upload digests itself ("" =
// the OS temp dir).
func withUploadStagingDir(dir string) createSnapshotOption {
	return func(o *createSnapshotOptions) { o.uploadStagingDir = dir }
}

// withSystemState arranges for the system state already collected into
// stagingDir (described by manifest) to be published under the SAME
// snapshot ID as the ordinary files this createSnapshotWithProgress call is
// snapshotting — and published BEFORE that call's own ordinary
// manifest.json. Ordering matters: the ordinary manifest.json is the
// "commit point" a concurrent GC sweep uses to decide a snapshot-id group is
// "manifest-bearing" (markLiveBackupObjects, apps/api/src/jobs/
// backupRetention.ts) and therefore eligible for the per-object grace period
// rather than the manifestless-prefix rule. Publishing it FIRST — the
// previous behavior, when backup.go called publishSystemState only after
// createSnapshotWithProgress had already returned (and therefore already
// published the ordinary manifest internally) — leaves a window where a GC
// sweep sees a manifest-bearing group whose system-state/* objects are not
// marked live yet, and can reap them.
//
// A no-op when manifest is nil or carries zero artifacts (nothing to
// publish), matching the existing gate used elsewhere in this package.
func withSystemState(stagingDir string, manifest *systemstate.SystemStateManifest) createSnapshotOption {
	return func(o *createSnapshotOptions) {
		o.systemStateStagingDir = stagingDir
		o.systemStateManifest = manifest
	}
}

// withLayout publishes the disk-layout manifest as snapshots/<id>/layout.json
// after system state and BEFORE the ordinary manifest (same GC-ordering
// argument as withSystemState). No-op when manifest is nil.
func withLayout(manifest *layout.Manifest) createSnapshotOption {
	return func(o *createSnapshotOptions) { o.layoutManifest = manifest }
}

// createSnapshotWithProgress creates a new snapshot using the provided
// context, invoking onProgress (if non-nil) as files upload. Calls are
// throttled to at most once per progressThrottle interval, except for a
// final unconditional call after the last file so the server always learns
// the true end state even if the throttle window swallowed the last delta.
//
// journal, if non-nil, is this run's checkpoint (see journal.go):
//   - Its snapshotID (fresh or resumed) becomes this snapshot's ID.
//   - Each walked file matching a journal entry on (sourcePath, size,
//     modTime) is treated as already uploaded — skipped, but still carried
//     into this run's manifest — with filesDone/bytesDone pre-seeded from
//     the matched set before the loop starts, so the first emission that
//     reports done work reflects the whole resume instead of a slow
//     trickle of skip-iterations. Building the set re-reads each match
//     (see the resume pass); emissions during it report verified progress
//     only. A source hash or stored-object check an earlier pass recorded
//     as passing, and still fresh, is not repeated, and that entry still
//     counts as verified (see journal_verification.go).
//   - Every freshly uploaded file is appended to the journal as it lands.
//   - On a full success (manifest uploaded), the journal is completed
//     (closed + removed) — the checkpoint is no longer needed. On every
//     other exit — stopped, per-file exhaustion, manifest failure — the
//     journal is merely abandoned (closed, left on disk): the partial
//     remote prefix plus the journal together ARE the resume state for the
//     next run, so cleanupSnapshotPrefix is skipped for all of them.
//
// prevSnapshot, if non-nil, is the previous run's completed snapshot (see
// previousManifest) to dedupe against: every walked file is classified by
// decideFile against an index built from prevSnapshot.Files (see
// buildPreviousIndex). A decideReference file skips upload AND journal
// Record entirely — it still counts toward filesDone/bytesDone through the
// same locked markDone path used everywhere else (keepalive/progress just
// work, same instant-jump semantics as a journal resume). nil means "no
// usable previous manifest" — every file uploads, identical to this
// function's behavior before incremental backups existed.
//
// Priority when a file matches BOTH the journal's resumedFiles set and the
// reference index: the journal wins. The journal represents an object THIS
// run itself already uploaded (during an earlier, interrupted attempt at
// the very same snapshot ID) and is authoritative for it; the reference
// index only offers to point at an OLDER snapshot's object. Checking
// resumedFiles first in the loop below implements that priority.
//
// sourceLiveness, if non-nil, reports whether the point-in-time source the
// files were read from still exists (the VSS shadow copy — see
// newShadowRootLiveness). It is consulted only after a per-file upload has
// already failed, and a positive answer aborts the whole run rather than
// letting every remaining file be recorded as individually bad (#3260). nil
// means the run reads the live filesystem and has nothing to defend.
//
// opts, if provided (variadic functional options so the ~25 existing call
// sites that don't care about either option need no change — same pattern
// as main.go's `tickets ...*backupExecutionTicket`), customize the call:
// withRunIdentity stamps the new snapshot's BackupIdentity (see that field's
// doc comment and runBackupIdentity) so a LATER run can find this one via
// previousManifest without picking up another device's or run-kind's
// snapshot instead (D6); withSystemState publishes already-collected system
// state under this call's snapshot ID BEFORE the ordinary manifest.json (see
// withSystemState's doc comment for why the order matters).
// withJunctions records the junctions the walk captured (#7325) on the
// manifest. Set by finalizeManifest, so every publication carries them,
// including a partial one. Junctions are re-collected by every scan, resumed
// or not, and never inherited from a previous manifest: a junction deleted or
// retargeted since then must not come back.
func withJunctions(junctions []SnapshotJunction) createSnapshotOption {
	return func(o *createSnapshotOptions) { o.junctions = junctions }
}

func createSnapshotWithProgress(ctx context.Context, provider providers.BackupProvider, files []backupFile, onProgress ProgressFn, journal *snapshotJournal, prevSnapshot *Snapshot, sourceLiveness sourceLivenessFn, opts ...createSnapshotOption) (*Snapshot, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if sourceLiveness == nil {
		sourceLiveness = func(string) error { return nil }
	}
	var options createSnapshotOptions
	for _, opt := range opts {
		opt(&options)
	}
	identity := options.runIdentity

	// Register the journal's fd cleanup before any other return path so
	// every exit — including the validation errors just below — closes it.
	// completed flips true only after a successful journal.Complete(); every
	// other path falls through to Abandon (close, keep the file).
	completed := false
	if journal != nil {
		defer func() {
			if !completed {
				journal.Abandon()
			}
		}()
	}

	if provider == nil {
		return nil, errors.New("backup provider is required")
	}
	if len(files) == 0 {
		return nil, errors.New("no files provided for snapshot")
	}

	snapshotID := runSnapshotID(provider)
	if journal != nil {
		if issuer, brokered := snapshotIDIssuerOf(provider); brokered && journal.snapshotID != issuer.SnapshotID() {
			// RunBackupContext binds the journal to the issued (or resumed)
			// id before anything is written; a mismatch here would write
			// objects the control plane never authorized.
			return nil, fmt.Errorf("checkpoint journal names snapshot %s but the storage session writes %s", journal.snapshotID, issuer.SnapshotID())
		}
		snapshotID = journal.snapshotID
	}
	snapshot := &Snapshot{
		ID:             snapshotID,
		Timestamp:      time.Now().UTC(),
		BackupIdentity: identity,
	}
	stagingDir := options.uploadStagingDir
	rec := newControlRecorder(journal)
	rec.limits = options.limits
	snapshot.PublishedObjects = rec.objects
	if prevSnapshot != nil {
		snapshot.FormatVersion = 2
		snapshot.BaseSnapshotID = prevSnapshot.ID
	}
	prevIndex := options.names.buildPreviousIndex(prevSnapshot)
	// sdTbl assigns this run's SDIndex slots; every entry-append site below
	// stamps from it, and finalizeManifest attaches it to the manifest.
	sdTbl := newSDTable()
	// finalizeManifest derives the manifest fields that depend on the full
	// entry list. It MUST run before EVERY publishSnapshotManifest call —
	// including abortSourceGone's mid-loop partial publish — or a published
	// manifest can carry SDIndex values with no securityDescriptors table
	// (restore would silently fall back to inherited ACLs) and miss the
	// fidelity format stamp.
	finalizeManifest := func() {
		// W02: a manifest carrying any content-less entry (symlink/dir),
		// ownership or a captured security descriptor is stamped
		// formatVersion 3 so an older reader knows to check HasContent()
		// before trusting BackupPath — see manifestFormatFidelity's doc
		// comment. Overrides the incremental format-2 stamp when both apply.
		if snapshotNeedsFidelityFormat(snapshot.Files) {
			snapshot.FormatVersion = manifestFormatFidelity
		}
		snapshot.SecurityDescriptors = sdTbl.encoded()
		snapshot.Junctions = options.junctions
	}

	prefix := path.Join(snapshotRootDir, snapshot.ID)

	// Resume-with-already-published-manifest (D18 §3.5): a prior attempt
	// may have published manifest.json and then crashed before
	// journal.Complete() removed the journal. Re-uploading now would
	// overwrite a COMPLETED, restorable manifest — treat its confirmed
	// presence as "this run already finished" and return it as-is,
	// uploading nothing. This is a SECOND check: RunBackupContext
	// (backup.go) performs the same one earlier, before source scanning,
	// so a source-gone resumed run reports success instead of hitting the
	// len(files)==0 reject above first — see this task's ordering note.
	// Kept here too so direct callers of this function (this package's own
	// unit tests) still exercise and prove the behavior without going
	// through RunBackupContext.
	if journal != nil && journal.resumed {
		existing, _, fetchErr := journal.adoptManifest(ctx, provider, journal.header.JobID, nil)
		if fetchErr != nil {
			return nil, fmt.Errorf("resume check failed, refusing to guess whether %s was already published: %w", prefix, fetchErr)
		}
		if existing != nil {
			log.Info("resume: manifest already published, skipping upload",
				"snapshotId", existing.ID,
				"files", len(existing.Files),
			)
			if err := journal.Complete(); err != nil {
				log.Warn("failed to remove completed checkpoint journal", "error", err.Error())
			}
			completed = true
			return existing, nil
		}
		// existing == nil, fetchErr == nil: confirmed absent — fall through
		// to a normal upload below.
	}

	var errs []error
	// Source paths behind errs, kept alongside it so the published manifest can
	// name what is missing (#6350) without re-parsing error strings.
	var failedSources []string
	var volatileCount int

	var bytesTotal int64
	for _, file := range files {
		bytesTotal += file.size
	}
	filesTotal := len(files)

	// filesDone/bytesDone/lastProgressAt are shared between the upload loop
	// (which mutates the counters) and the keepalive goroutine below (which
	// re-emits them) — every access goes through progressMu. onProgress itself
	// is invoked WITH the mutex held, so emissions are strictly serialized and
	// the reported counters can never appear to go backwards.
	var progressMu sync.Mutex
	var filesDone int
	var bytesDone int64
	// verifiedFiles/verifiedBytes: see RunProgress.VerifiedFiles.
	var verifiedFiles int
	var verifiedBytes int64
	lastProgressAt := time.Now()
	// inFlight adds the bytes read so far of the file being uploaded, so one
	// large file advances the bar instead of freezing it (#5417). Reported
	// bytes are floored at the last value sent: a file that fails part-way
	// keeps its already-reported bytes rather than moving the bar backwards.
	// The terminal result, not this mid-run value, sets the job's final
	// transferred size.
	inFlight := newInFlightProgress(onProgress != nil)
	var reportedBytes, completedUploads, reportedUploads int64
	emitProgress := func(force bool) {
		if onProgress == nil {
			return
		}
		progressMu.Lock()
		defer progressMu.Unlock()
		if !force && time.Since(lastProgressAt) < progressThrottle {
			return
		}
		lastProgressAt = time.Now()
		active := inFlight.load()
		reportedBytes = max(reportedBytes, bytesDone+active)
		reportedUploads = max(reportedUploads, completedUploads+active)
		onProgress(RunProgress{
			FilesDone: filesDone, FilesTotal: filesTotal,
			BytesDone: reportedBytes, BytesTotal: bytesTotal, UploadedBytes: new(reportedUploads),
			VerifiedFiles: verifiedFiles, VerifiedBytes: verifiedBytes,
			SnapshotID: snapshot.ID,
		})
	}
	markDone := func(fileCount int, byteCount int64) {
		progressMu.Lock()
		filesDone += fileCount
		bytesDone += byteCount
		progressMu.Unlock()
	}
	// markVerified counts one file the run finished checking before deciding
	// whether to upload it, and emits (throttled) so a long check pass is
	// visibly moving server-side.
	markVerified := func(byteCount int64) {
		progressMu.Lock()
		verifiedFiles++
		verifiedBytes += max(byteCount, 0)
		progressMu.Unlock()
		emitProgress(false)
	}
	// markUploaded counts one uploaded file and drops its in-flight bytes
	// under the same lock, so no emission sees the file counted twice (its
	// in-flight bytes plus its full size) or not at all.
	markUploaded := func(byteCount, uploaded int64, slot inFlightSlot) {
		progressMu.Lock()
		filesDone++
		bytesDone += byteCount
		completedUploads += uploaded
		inFlight.release(slot)
		progressMu.Unlock()
	}

	// Keepalive: while a single large upload (or the per-file retry backoff)
	// is in flight, the loop emits nothing — but the server-side stale reaper
	// treats a silent running job as dead and cancels it. Re-emit the current
	// counters every progressKeepaliveInterval so a long in-flight upload
	// keeps the job's liveness fresh. The same goroutine also emits
	// (throttled) when inFlight signals that the current file's upload has
	// read further, so provider read paths never block on onProgress. The
	// goroutine is joined on
	// every return path (defer) so no emission can fire after this function
	// returns.
	if onProgress != nil {
		keepaliveTicker := time.NewTicker(progressKeepaliveInterval)
		keepaliveStop := make(chan struct{})
		keepaliveDone := make(chan struct{})
		go func() {
			defer close(keepaliveDone)
			for {
				select {
				case <-keepaliveStop:
					return
				case <-keepaliveTicker.C:
					emitProgress(false)
				case <-inFlight.kicks():
					emitProgress(false)
				}
			}
		}()
		defer func() {
			keepaliveTicker.Stop()
			close(keepaliveStop)
			<-keepaliveDone
		}()
	}

	// upload.lease heartbeat (D18 §3.4): refresh a tiny marker object every
	// uploadLeaseInterval while uploading, so GC's manifest-less-prefix
	// window keeps extending for a legitimately slow multi-day single-file
	// upload. leaseCtx (derived from ctx) is cancelled by stopLeaseRefresh —
	// called exactly once via leaseStopOnce, on completion or ctx
	// cancellation — cancelling leaseCtx immediately signals any in-flight
	// refresh to stop and unblocks the NEXT select iteration without
	// waiting out the full 60s bound; a refresh already inside a plain
	// Upload (a provider with no UploadContext, e.g. leaseGate's fallback,
	// mirroring uploadSnapshotFile's own pre-existing trade-off) still runs
	// to completion since a plain Upload has no cancellation hook. Skipped
	// entirely by the resume-already-published shortcut above, since that
	// path returns before this point.
	leaseKey := path.Join(prefix, "upload.lease")
	leaseCtx, leaseCancel := context.WithCancel(ctx)
	leaseDone := make(chan struct{})
	var leaseStopOnce sync.Once
	stopLeaseRefresh := func() {
		leaseStopOnce.Do(func() {
			leaseCancel()
			<-leaseDone
		})
	}
	go func() {
		defer close(leaseDone)
		ticks, stopTicker := newUploadLeaseTicker(uploadLeaseInterval)
		defer stopTicker()
		for {
			select {
			case <-leaseCtx.Done():
				return
			case <-ticks:
				// Each refresh is bounded to 60s AND tied to leaseCtx, so
				// stopLeaseRefresh's leaseCancel() unblocks it immediately
				// instead of this goroutine sitting in a stalled PUT for up
				// to 60s after the caller asked it to stop.
				refreshCtx, cancel := context.WithTimeout(leaseCtx, 60*time.Second)
				refreshUploadLease(refreshCtx, provider, leaseKey)
				cancel()
			}
		}
	}()
	defer stopLeaseRefresh()

	// Resume matching: build the full matched set up front (rather than
	// deciding file-by-file inside the loop below) so filesDone/bytesDone
	// can be pre-seeded with the resumed totals and reported in one jump
	// before any real upload work happens. Building it re-reads every
	// journaled file (and, for a continued snapshot, every stored object)
	// that no earlier pass recorded as checked: on a large resume that is
	// hours of work, reported as it goes through the verified counters and
	// stoppable between files (#11014).
	var recovery recoverySummary
	if journal != nil && journal.resumed {
		recovery.id = snapshot.ID
		defer recovery.finish()
	}
	resumedFiles := make(map[string]SnapshotFile)
	// resumeChecked holds every file the resume pass examined, so a later
	// dedupe hash of the same file is not counted as verified a second time.
	resumeChecked := make(map[string]struct{})
	// keyClaims holds the folded form of every object key this snapshot has
	// assigned so far (#5582 — see objectkey_casefold.go). Resumed entries'
	// keys are claimed up front, before any new upload picks a key: their
	// objects already exist in the store, and a not-yet-uploaded twin that
	// walks earlier must not land on them.
	keyClaims := objectKeyClaims{}
	// verifier is nil without a journal.
	var verifier *resumeVerifier
	// sourceGone is set when a check of a file finds the shadow copy gone. The
	// run then ends below, before the file pass, like after a failed upload.
	var sourceGone error
	if journal != nil {
		var resumedBytes int64
		// Every check an earlier job's pass already recorded is skipped, and
		// every new result is recorded as it lands, so a pass longer than a
		// job's session still ends: the next job carries on from where this
		// one stopped (#11043, see journal_verification.go).
		verifier = newResumeVerifier(journal, provider, snapshot.ID)
		verifier.sourceLiveness = sourceLiveness
		defer verifier.summarizeUnreadable() // also when the check ends early
		verifier.prepareReadBacks(provider, files)
		for _, file := range files {
			key := journalLookupKey(file)
			entry, ok := journal.Lookup(key, file.size, file.modTime)
			if !ok {
				// New, or changed since its upload. If changed, the upload
				// ahead overwrites the object its record vouches for.
				journal.clearVerification(key)
				continue
			}
			// This pass can read every journaled source file back (and, for a
			// continued snapshot, every stored object), which for a multi-TB
			// resume takes hours before the first upload: honour a stop
			// between files, like the upload loop does. Nothing has been
			// uploaded by this run yet and the journal is kept, along with the
			// records this pass wrote, so the next job carries on from here.
			if ctx.Err() != nil {
				return nil, errBackupStopped
			}
			reuse, checked, endRun := verifier.reusable(ctx, file, entry)
			if errors.Is(endRun, errSourceSnapshotGone) {
				sourceGone = endRun
				break
			}
			if endRun != nil {
				if verifier.seed && errors.Is(endRun, errBackupStopped) {
					return nil, errBackupStopped
				}
				message := runEndMessage(endRun, verifier.seed, journal != nil)
				log.Error(message,
					"snapshotId", snapshot.ID,
					"headTimeouts", headTimeouts(provider),
					"storeCode", providers.StoreErrorCode(endRun),
					"error", endRun.Error(),
				)
				return nil, withRunEndGuidance(endRun, verifier.seed, journal != nil)
			}
			resumeChecked[key] = struct{}{}
			// A completed check counts whether or not it matched: the read is
			// the work (#11014), and an entry an earlier pass already proved
			// counts too, or a resume made of those would report no progress.
			// A failed read does not, so a broken read path cannot pass for
			// steady progress while everything is re-uploaded.
			if checked {
				markVerified(file.size)
			}
			if !reuse {
				continue
			}
			entry.stripSeedMetadata()
			resumedFiles[key] = entry
			recovery.journalFiles = len(resumedFiles)
			resumedBytes += entry.Size
			keyClaims.claim(entry.BackupPath)
		}
		verifier.summarizeUnreadable()
		if len(resumedFiles) > 0 {
			markDone(len(resumedFiles), resumedBytes)
			log.Info("resuming interrupted snapshot from checkpoint journal",
				"snapshotId", snapshot.ID,
				"resumedFiles", len(resumedFiles),
				"resumedBytes", resumedBytes,
			)
			// The forced registration emit below reports these seeded counters,
			// so no separate emission is needed here.
		}
	}

	// markDedupeHashed counts a dedupe decision that read and hashed file,
	// unless the resume pass above already counted that file.
	markDedupeHashed := func(file backupFile, hashed bool) {
		if !hashed {
			return
		}
		if _, done := resumeChecked[journalLookupKey(file)]; done {
			return
		}
		markVerified(file.size)
	}

	// Register the snapshot ID with the server BEFORE the first byte is
	// uploaded (#3006). Every later emission carries it too (the resume
	// pass's throttled verified-progress emissions included), but this
	// forced one guarantees it is sent before the first upload even when
	// nothing was emitted yet — and it is the only emission not subject to
	// the throttle window, so the server learns the ID immediately rather
	// than up to progressThrottle later.
	//
	// Placed AFTER the resume pre-seed on purpose: the done counters jump
	// straight from 0 to the resumed totals and never report a partial
	// resume. Emissions during the resume pass carry only verified progress,
	// with filesDone/bytesDone still 0 (#11014); no counter ever goes
	// backwards (see startRunKeepalive in backup.go).
	emitProgress(true)

	// A provider that authorizes uploads in batches (a brokered writer)
	// learns the uploads ahead, in order, with the keys the loop below will
	// assign. The dedupe decisions are made once, here, and reused below.
	var plannedDecisions []plannedDecision
	var recoverer recoveryPlanner
	var remaining []providers.PlannedUpload
	var granted, position, afterJournal int
	var recorded []bool
	var ahead recoveryPrefetch
	prefetch := func() {
		if ahead.scan.remaining == 0 {
			return
		}
		var candidates []recoveryCandidate
		for i, e := range remaining[:min(len(remaining), recoveryWindowSize)] {
			if recorded[position+i] || position+i >= afterJournal {
				candidates = append(candidates, recoveryCandidate{e.Key, recorded[position+i]})
			}
		}
		ahead.start(ctx, candidates)
	}
	// plannedBytes is what the file pass plans to upload, known only when the
	// decisions are made up front; it feeds the window forecast (#11014).
	var plannedBytes int64
	if planner, ok := unwrapProvider(provider).(providers.UploadPlanner); ok && sourceGone == nil {
		recoverer = recoveryFor(journal, planner)
		if len(prevIndex) > 0 {
			options.phases.start("checking")
		}
		checked := options.phases.countFiles("checking")
		plannedDecisions = make([]plannedDecision, len(files))
		claims := keyClaims.clone()
		var entries []providers.PlannedUpload
		for i, file := range files {
			if ctx.Err() != nil {
				// Stopped mid-plan (this pass can hash for hours): stop
				// planning; the file pass below sees the stop before it
				// admits anything and takes the normal stop exit.
				break
			}
			if file.kind != "" {
				continue
			}
			hadRecord := false
			if recoverer != nil {
				_, hadRecord = journal.entries[journalLookupKey(file)]
				if hadRecord {
					afterJournal = len(entries)
				}
			}
			if _, resumed := resumedFiles[journalLookupKey(file)]; resumed {
				continue
			}
			decision, refEntry, hashed := options.names.decideFileHashed(file, prevIndex)
			if prev, ok := prevIndex[options.names.liveKey(journalLookupKey(file))]; ok && comparisonFailed(file, prev, decision == decideReference, hashed) {
				if sourceGone = sourceLiveness(file.sourcePath); sourceGone != nil {
					break
				}
			}
			markDedupeHashed(file, hashed)
			if checked != nil {
				checked()
			}
			plannedDecisions[i] = plannedDecision{decided: true, decision: decision, ref: refEntry}
			if decision == decideReference {
				continue
			}
			naturalKey := ensureGzipExtension(path.Join(prefix, snapshotFilesDir, file.snapshotPath))
			if recoverer != nil {
				recorded = append(recorded, hadRecord)
			}
			entries = append(entries, providers.PlannedUpload{LocalPath: file.sourcePath, Key: claims.assign(prefix, file.snapshotPath, naturalKey)})
			plannedBytes += max(file.size, 0)
		}
		if ctx.Err() == nil && sourceGone == nil {
			if len(prevIndex) > 0 {
				options.phases.afterCheck(journal)
			}
			if recoverer != nil {
				remaining = entries
				defer func() { _ = recoverer.PrepareRecovery(ctx, nil) }()
				ahead.scan = newRecoveryScan(recoverer)
				defer ahead.stop()
				prefetch()
			} else {
				planner.PrepareUploads(entries)
			}
		}
	}
	forecast := newWindowForecast(provider, journal != nil)
	forecast.begin(plannedBytes)
	// uploadedBytes/failedBytes: source bytes of files this pass uploaded or
	// gave up on, for the forecast.
	var uploadedBytes, failedBytes int64

	// The upload pool's state (#8381; the loop below documents the split
	// between the workers and this goroutine). workerCtx is cancelled only
	// to stop the workers on an abort or return; the job's own cancel
	// reaches them through ctx as before.
	workers := max(uploadConcurrency, 1)
	window := workers * uploadWindowPerWorker
	workerCtx, cancelWorkers := context.WithCancel(withSharedWriterFence(forecast.track(ctx, provider), provider))
	uploader := &fileUploader{provider: provider, stagingDir: stagingDir, sourceLiveness: sourceLiveness, snapshotID: snapshot.ID}
	// Buffered to the worker bound so a worker never blocks handing back its
	// outcome, even while drainUploads is waiting for it.
	doneCh := make(chan uploadDone, workers)
	slots := make(map[int]*uploadSlot, window)
	uploadsInFlight := 0
	var stagedBytes int64
	next, head := 0, 0
	// runEnding is set once a worker hands back an outcome that ends the run
	// (writer still active, source gone, end-run, stopped). Nothing is
	// admitted after that: the run ends at that file whatever the files before
	// it do (or earlier, for an end-run outcome: see runEndedBy), so a new
	// upload could only run against a fence that will not open, a dead
	// snapshot or a refusing destination and be discarded. The serial loop
	// never started the file after its abort point either (#8490).
	runEnding := false
	// runEndedBy is the first endsRun outcome handed back (destination refused
	// every request, storage session gone). Unlike the other run-ending
	// outcomes it does not wait for its file to reach the head: the run ends
	// at the first head still uploading, which may otherwise sit out a
	// per-file retry backoff against the same dead destination (#11765).
	var runEndedBy error
	// drainUploads cancels every worker and waits until each has returned.
	// Every exit runs it before anything else touches the snapshot's prefix:
	// abortStopped's cleanup and abortSourceGone's partial publish call it
	// first, so no upload can land after the prefix was emptied or the
	// manifest was published, and the deferred call covers every other
	// return. Outcomes it collects are discarded, like the files a serial
	// run never reached. Idempotent.
	drainUploads := func() {
		cancelWorkers()
		for uploadsInFlight > 0 {
			options.countUpload((<-doneCh).outcome)
			uploadsInFlight--
		}
		// Nothing past this point is accounted: drop every slot's in-flight
		// bytes (release is idempotent), so no later emission counts them.
		for _, s := range slots {
			inFlight.release(s.progress)
		}
	}
	defer drainUploads()
	// receiveUpload files a worker's outcome on its slot. A finished upload
	// holds no staging space or buffers, so its charge is returned now
	// rather than when it reaches the head: a slow head file must not stop
	// the budget refilling.
	receiveUpload := func(d uploadDone) {
		uploadsInFlight--
		done := slots[d.index]
		options.countUpload(d.outcome)
		done.done, done.outcome = true, d.outcome
		stagedBytes -= done.charged
		done.charged = 0
		if o := d.outcome; o.writerStillActive != nil || o.sourceGone != nil || o.endRun != nil || o.stopped {
			runEnding = true
		}
		if d.outcome.endRun != nil && runEndedBy == nil {
			runEndedBy = d.outcome.endRun
		}
	}

	// endRunNow is the exit for an outcome that ends the run (endsRun): it is
	// returned with its cause, one error for the whole run. Like writerStillActive it
	// publishes nothing and deletes nothing: the destination can take
	// neither, and with a journal the next job resumes from what is recorded.
	endRunNow := func(cause error) (*Snapshot, error) {
		drainUploads()
		message := runEndMessage(cause, false, journal != nil)
		log.Error(message,
			"snapshotId", snapshot.ID,
			"filesUploaded", recovery.uploaded,
			"filesFailed", len(errs),
			"filesTotal", filesTotal,
			"headTimeouts", headTimeouts(provider),
			"storeCode", providers.StoreErrorCode(cause),
			"error", cause.Error(),
		)
		return nil, withRunEndGuidance(cause, false, journal != nil)
	}

	// abortStopped is the single exit point for every errBackupStopped
	// return. See the journal parameter doc above for why cleanup is
	// conditional on journal == nil.
	abortStopped := func() (*Snapshot, error) {
		drainUploads()
		if journal == nil {
			// Stop the lease-refresh ticker BEFORE cleanup, not after (via
			// the deferred stopLeaseRefresh() at the top of this function):
			// a ticker fire racing cleanupSnapshotPrefix would re-PUT
			// upload.lease into the prefix cleanup just emptied, leaving an
			// orphan object behind and defeating the point of cleaning up.
			stopLeaseRefresh()
			cleanupSnapshotPrefix(provider, snapshot.ID)
		}
		return nil, errBackupStopped
	}

	// abortSourceGone is the single exit point for the abort taken when the
	// source snapshot goes away mid-run (#3260). The run stops either way; what
	// differs is what happens to the objects already uploaded, and that turns
	// entirely on whether this run has a checkpoint journal.
	//
	//   journal != nil — the prefix plus the journal ARE the resume state, and
	//     the next attempt resumes into this very snapshot ID. No manifest:
	//     publishing one now would stake a completed-snapshot claim on an ID
	//     the next run is still filling in. Nothing is deleted.
	//
	//   journal == nil — there is no resume state, so leaving the prefix
	//     unpublished would strand the uploaded objects as unreachable orphans.
	//     Publish a PARTIAL manifest instead, making them a real restore point.
	//     This is not a "snapshot that lies": a manifest enumerates what the
	//     snapshot contains, it does not assert completeness, and the run is
	//     still reported as FAILED with the source-loss reason and the counts.
	//     Deleting them would be a regression against the pre-#3260 behaviour,
	//     where the same run finished as a flagged partial success and left a
	//     usable restore point behind.
	//
	// The error carries the counts because #3260's whole complaint is that the
	// operator-visible failure said nothing useful about what happened.
	abortSourceGone := func(cause error) (*Snapshot, error) {
		// Uploads after the abort point are cancelled and discarded: a
		// partial manifest lists only the files before it, as the serial
		// loop's did.
		drainUploads()
		detail := sourceGoneError(cause, snapshot.ID, recovery.uploaded, len(errs), filesTotal, journal != nil)
		if journal != nil {
			return nil, detail
		}
		if len(snapshot.Files) == 0 {
			// Nothing landed, so there is no restore point to preserve and the
			// prefix holds no recoverable data. Same disposal as any other
			// journal-less abort. Stop the lease ticker BEFORE cleanup for the
			// same reason as abortStopped above — a racing refresh would
			// re-create the prefix cleanup just emptied.
			stopLeaseRefresh()
			cleanupSnapshotPrefix(provider, snapshot.ID)
			return nil, detail
		}
		snapshot.UploadFailures = errs
		// The run stopped early, so the files never even ATTEMPTED are missing
		// from the manifest exactly like the ones that failed outright — count
		// them all, or the warning understates the hole by everything after the
		// abort point (500 intended, 100 stored, 5 errored would otherwise be
		// stamped "5 missing" rather than 400).
		recordIncompleteFilesOfTotal(snapshot, errs, failedSources, filesTotal)
		finalizeManifest()
		if _, pubErr := publishSnapshotManifest(ctx, provider, stagingDir, rec, snapshot); pubErr != nil {
			// Deliberately NOT followed by cleanupSnapshotPrefix. Deletion is
			// irreversible and this is a data-protection product: retained
			// orphans cost storage, deleted backups cost the customer their
			// files. Log loudly enough that an operator can find them.
			log.Error("could not publish a partial manifest for the aborted run; the uploaded objects are RETAINED but unreachable without one",
				"snapshotId", snapshot.ID,
				"prefix", prefix,
				"filesUploaded", recovery.uploaded,
				"error", pubErr.Error(),
			)
			return failedPartialManifest(snapshot, detail, pubErr)
		}
		log.Warn("published a PARTIAL manifest for the aborted run; it restores the files that landed before the source snapshot went away",
			"snapshotId", snapshot.ID,
			"filesUploaded", recovery.uploaded,
			"filesTotal", filesTotal,
		)
		stopLeaseRefresh()
		if delErr := provider.Delete(leaseKey); delErr != nil {
			log.Warn("failed to remove upload.lease after partial publish", "key", leaseKey, "error", delErr.Error())
		}
		return snapshot, detail
	}

	if sourceGone != nil {
		return abortSourceGone(sourceGone)
	}

	// The file pass (#8381). Uploads run on up to uploadConcurrency worker
	// goroutines (fileUploader.upload). EVERYTHING else runs here, on the
	// caller's goroutine, in walk order, exactly as the serial loop did it:
	// key assignment, the manifest entry and its SD slot, failure
	// accounting, progress counters, the journal append, and every abort
	// decision. A worker's outcome is acted on only when its file reaches
	// the head of the window, so the manifest, UploadFailures and the
	// journal come out in walk order whatever order the uploads finish in.
	recoveryEnd, committedUploads := -1, 0
	if recoverer == nil || len(remaining) == 0 {
		recoveryEnd = 0
	}
	for head < len(files) {
		if committedUploads == recoveryEnd && recovery.finish() {
			options.phases.start("uploading")
		}
		// Admit files in walk order while the window, the worker bound and
		// the staged-bytes budget allow.
		for next < len(files) && next-head < window && uploadsInFlight < workers && ctx.Err() == nil && !runEnding {
			i, file := next, files[next]
			s := &uploadSlot{}
			if file.kind != "" {
				s.kind = slotContentless
			} else if entry, ok := resumedFiles[journalLookupKey(file)]; ok {
				s.kind, s.entry = slotResumed, entry
			} else if decision, refEntry, hashed := options.names.plannedOrDecide(plannedDecisions, i, file, prevIndex); decision == decideReference {
				markDedupeHashed(file, hashed)
				s.kind, s.entry = slotReference, refEntry
			} else {
				charge := max(file.size, 0)
				if stagedBytes > 0 && stagedBytes+charge > uploadStagedBytesBudget {
					// Not admitted: the file is decided again on a later pass,
					// so it is counted when it is admitted, not here.
					break
				}
				if recoverer != nil {
					if granted == 0 {
						if err := ahead.wait(); err != nil {
							if ctx.Err() != nil {
								return abortStopped()
							}
							return endRunNow(err)
						}
						if recoveryEnd < 0 && ahead.scan.remaining == 0 {
							recoveryEnd = position + min(recoveryWindowSize, len(remaining))
						}
						granted = min(recoveryWindowSize, len(remaining))
						if ahead.scan.remaining == 0 {
							granted = min(uploadPlanWindowSize, len(remaining))
						}
						recoverer.PrepareUploads(remaining[:granted])
						remaining = remaining[granted:]
						position += granted
						prefetch()
					}
					if granted > 0 {
						s.hadJournalRecord = hadRecoveryRecord(recorded, position-granted)
						granted--
					}
				}
				markDedupeHashed(file, hashed)
				naturalKey := ensureGzipExtension(path.Join(prefix, snapshotFilesDir, file.snapshotPath))
				backupPath := keyClaims.assign(prefix, file.snapshotPath, naturalKey)
				if backupPath != naturalKey && !objectKeyFitsStore(naturalKey) {
					log.Info("object key exceeds a store's name limits; storing under a bounded key",
						"path", file.sourcePath,
						"naturalKeyBytes", len(naturalKey),
						"backupPath", backupPath,
						"snapshotId", snapshot.ID,
					)
				} else if backupPath != naturalKey {
					log.Info("object key folds onto a case twin's; storing under a disambiguated key",
						"path", file.sourcePath,
						"naturalKey", naturalKey,
						"backupPath", backupPath,
						"snapshotId", snapshot.ID,
					)
				}
				uploadCtx, progressSlot := inFlight.track(workerCtx, file.size)
				s.kind, s.backupPath, s.charged, s.progress = slotUpload, backupPath, charge, progressSlot
				stagedBytes += charge
				uploadsInFlight++
				go func(index int, task fileUploadTask) {
					doneCh <- uploadDone{index: index, outcome: uploader.upload(uploadCtx, task)}
				}(i, fileUploadTask{file: file, backupPath: backupPath})
			}
			slots[i] = s
			next++
		}

		s := slots[head]
		if s == nil {
			// Nothing admitted at the head: admission stops only on cancel.
			// (It also stops on runEnding, but the slot that set it was
			// admitted, so head reaches that slot, or an earlier head still
			// uploading ends the run through runEndedBy, and returns there
			// first.)
			return abortStopped()
		}
		if s.kind == slotUpload && !s.done {
			if runEndedBy != nil && ctx.Err() == nil {
				// A later file's upload already showed the run cannot go on.
				// Do not wait for the head: it may be sitting out its
				// per-file retry backoff against the same destination. A stop
				// that came in meanwhile wins: it takes the select's stop
				// exit below.
				return endRunNow(runEndedBy)
			}
			select {
			case d := <-doneCh:
				receiveUpload(d)
			case <-ctx.Done():
				// The head's own outcome may already be waiting behind the
				// cancel. Collect every outcome already handed back; if the
				// head finished, account for it below rather than dropping
				// an upload that landed (the serial loop journaled a file
				// whose upload returned before it saw the stop).
				for collected := true; collected; {
					select {
					case d := <-doneCh:
						receiveUpload(d)
					default:
						collected = false
					}
				}
				if !s.done {
					return abortStopped()
				}
			}
			continue
		}

		// The head entry is ready: account for it, in walk order. A stop
		// ends the run here, except for an upload that already succeeded:
		// like the serial loop, which checked for a stop before each file
		// and never between a returned upload and its journal append, it is
		// accounted (and journaled) first. Every other head, including an
		// upload that failed, was refused, lost its source or ended the run,
		// takes the stop exit, as the serial loop's stop did.
		succeeded := s.kind == slotUpload && s.done &&
			s.outcome.writerStillActive == nil && s.outcome.sourceGone == nil &&
			s.outcome.endRun == nil && !s.outcome.stopped && s.outcome.err == nil
		if err := ctx.Err(); err != nil && !succeeded {
			return abortStopped()
		}
		delete(slots, head)
		file := files[head]
		head++
		if s.kind == slotUpload {
			committedUploads++
		}

		switch s.kind {
		case slotContentless:
			// Content-less entry (symlink/directory): nothing to upload,
			// dedupe against, or checkpoint — see contentlessEntry's doc
			// comment. Rebuilt from the live filesystem on every run.
			e := contentlessEntry(file)
			e.SDIndex = sdTbl.index(file.sd)
			snapshot.Files = append(snapshot.Files, e)
			markDone(1, 0)
			emitProgress(false)
			continue
		case slotResumed:
			// Already uploaded in a prior (interrupted) run with identical
			// (size, modTime) — filesDone/bytesDone already reflect this
			// file via the pre-loop seed above; do not double count.
			// The journaled SDIndex names a slot in the INTERRUPTED run's
			// table, which this run does not have: re-stamp it from this
			// run's capture.
			entry := s.entry
			entry.SDIndex = sdTbl.index(file.sd)
			snapshot.Files = append(snapshot.Files, entry)
			snapshot.Size += entry.Size
			continue
		case slotReference:
			// A referenced file carries THIS run's descriptor, like the
			// other current-stat fields referenceEntry documents.
			refEntry := s.entry
			refEntry.SDIndex = sdTbl.index(file.sd)
			// Unchanged since prevSnapshot: no upload, no journal Record
			// (there is nothing new to checkpoint — the bytes already live
			// under prevSnapshot's prefix), but bytes/files still count
			// toward progress through the same locked markDone path as a
			// real upload, so the UI sees the same instant jump a journal
			// resume produces.
			snapshot.Files = append(snapshot.Files, refEntry)
			snapshot.Size += refEntry.Size
			markDone(1, refEntry.Size)
			emitProgress(false)
			continue
		}

		out := s.outcome
		if out.writerStillActive != nil || out.sourceGone != nil || out.endRun != nil || out.stopped {
			// The run ends here and this file is not counted.
			inFlight.release(s.progress)
		}
		switch {
		case out.writerStillActive != nil:
			// Not this file's fault: the snapshot cannot be written at all.
			// The deferred drainUploads stops the other workers.
			return nil, out.writerStillActive
		case out.endRun != nil:
			return endRunNow(out.endRun)
		case out.sourceGone != nil:
			return abortSourceGone(out.sourceGone)
		case out.stopped:
			return abortStopped()
		case out.err != nil:
			inFlight.release(s.progress)
			errs = append(errs, fmt.Errorf("failed to upload %s: %w", file.sourcePath, out.err))
			failedSources = append(failedSources, file.sourcePath)
			failedBytes += max(file.size, 0)
			if out.reconcileFailed {
				log.Warn("re-upload of a file that changed during its upload failed, skipping file",
					"path", file.sourcePath,
					"error", out.err.Error(),
				)
				continue
			}
			// This is skip-and-continue: the file is dropped from the backup
			// but the job carries on. Warn so it is visible without debug
			// shipping, and count it so the summary at the end is trustworthy.
			log.Warn("file upload failed, skipping file",
				"path", file.sourcePath,
				"bytes", out.uploadSize,
				"elapsedMs", out.elapsed.Milliseconds(),
				"failedSoFar", len(errs),
				"storeCode", providers.StoreErrorCode(out.err),
				"error", out.err.Error(),
			)
			continue
		}
		if out.volatile {
			volatileCount++
		}

		entry := SnapshotFile{
			SourcePath:   file.sourcePath,
			OriginalPath: file.originalPath,
			BackupPath:   s.backupPath,
			Size:         out.stored.Size,
			ModTime:      file.modTime,
			Checksum:     out.stored.SHA256,
			Mode:         uint32(file.mode.Perm()),
			ModeBits:     file.modeBits,
			Owner:        file.owner,
			Volatile:     out.volatile,
			WinAttrs:     file.winAttrs,
			SDIndex:      sdTbl.index(file.sd),
		}
		snapshot.Files = append(snapshot.Files, entry)
		snapshot.Size += entry.Size
		recovery.add(out.stored.recoveredBy, s.hadJournalRecord)
		markUploaded(file.size, s.outcome.uploadedSize(), s.progress)
		emitProgress(false)
		uploadedBytes += max(file.size, 0)
		// Bytes the other uploads in flight have already read count as moved:
		// with several workers on large files, completed files alone would
		// understate the rate.
		if warning := forecast.check(uploadedBytes+inFlight.load(), failedBytes); warning != "" {
			log.Warn("backup selection is unlikely to finish within its storage session",
				"snapshotId", snapshot.ID,
				"warning", warning,
			)
			if options.onWarning != nil {
				options.onWarning(warning)
			}
		}
		if journal != nil {
			// Record logs and swallows its own write failures — a dead
			// journal degrades resume for next time, it never fails this
			// backup, whose file upload already succeeded.
			_ = out.stored.record(journal, entry)
		}
	}
	recovery.finish()
	options.phases.start("publishing")
	// Unconditional final call: guarantees the server observes the true end
	// state even if the last file(s) landed inside the throttle window and
	// were swallowed by the `!force` check above.
	emitProgress(true)

	finalizeManifest()

	if len(snapshot.Files) == 0 {
		return nil, errors.Join(errs...)
	}
	// Partial success: some files uploaded, some failed. Carry the per-file
	// failures on the snapshot (in-memory only, see UploadFailures) so the
	// manager can surface them as a job Warning/ErrorCount instead of
	// silently dropping them here (they used to be returned only when ZERO
	// files uploaded).
	snapshot.UploadFailures = errs
	recordIncompleteFiles(snapshot, errs, failedSources)
	snapshot.VolatileFiles = volatileCount

	if err := ctx.Err(); err != nil {
		return abortStopped()
	}

	// Nothing has been published yet, and nothing is if a reused object is gone.
	if err := verifier.confirmStoredBeforePublish(provider, snapshot); err != nil {
		return nil, err
	}

	// A resumed snapshot id may already hold a layout or system-state
	// manifest from an earlier attempt. The manifest published below would
	// sit beside it unattested, so clear every control key this run is not
	// about to publish itself; if that is not possible, attest nothing.
	if journal != nil && journal.resumed {
		publishing := map[string]bool{
			AttestationRoleLayout:              options.layoutManifest != nil,
			AttestationRoleSystemStateManifest: options.systemStateManifest != nil && len(options.systemStateManifest.Artifacts) > 0,
		}
		for _, role := range []string{AttestationRoleLayout, AttestationRoleSystemStateManifest} {
			if publishing[role] {
				continue
			}
			key, _ := ControlObjectKey(snapshot.ID, role)
			if err := provider.Delete(key); err != nil && !errors.Is(err, providers.ErrObjectNotFound) {
				log.Warn("could not clear a control object left by an earlier attempt", "key", key, "error", err.Error())
				snapshot.attestationWithheld = "a control object from an earlier attempt could not be cleared: " + key
			}
		}
	}

	// System state (if any was collected for this run — see withSystemState)
	// publishes BEFORE the ordinary manifest below: see withSystemState's doc
	// comment for why the order matters to a concurrent GC sweep.
	if options.systemStateManifest != nil && len(options.systemStateManifest.Artifacts) > 0 {
		if _, err := publishSystemState(ctx, provider, stagingDir, rec, snapshot.ID, options.systemStateStagingDir, options.systemStateManifest); err != nil {
			log.Error("system state publish failed; the snapshot's ordinary files were still stored, "+
				"but the restore point is missing bare-metal recovery state",
				"snapshotId", snapshot.ID,
				"error", err.Error(),
			)
			if errors.Is(err, errBackupStopped) {
				return abortStopped()
			}
			return snapshot, fmt.Errorf("system state publish failed: %w", err)
		}
	}

	if options.layoutManifest != nil {
		if _, err := publishLayoutManifest(ctx, provider, stagingDir, rec, snapshot.ID, options.layoutManifest); err != nil {
			if errors.Is(err, errBackupStopped) {
				return abortStopped()
			}
			return snapshot, fmt.Errorf("layout manifest publish failed: %w", err)
		}
	}

	if _, err := publishSnapshotManifest(ctx, provider, stagingDir, rec, snapshot); err != nil {
		if errors.Is(err, errBackupStopped) {
			// A manifest-upload deadline expiry is fatal for the snapshot too
			// (unlike a per-file data upload): without the manifest the
			// snapshot isn't restorable, so there's nothing to keep going for.
			return abortStopped()
		}
		if manifestLimitOf(err) != nil {
			return nil, err
		}
		return snapshot, err
	}

	if journal != nil {
		if err := journal.Complete(); err != nil {
			log.Warn("failed to remove completed checkpoint journal", "error", err.Error())
		}
		completed = true
	}

	stopLeaseRefresh()
	if delErr := provider.Delete(leaseKey); delErr != nil {
		log.Warn("failed to remove upload.lease after publish", "key", leaseKey, "error", delErr.Error())
	}

	return snapshot, nil
}

// Only brokered writers can share a snapshot ID across jobs. For them,
// require a single journal update binding the job and the exact root bytes.
// A missing (including legacy or torn) record costs a retry, never a success.
// Direct destinations mint a new ID on a change of job in BindRun.
func (j *snapshotJournal) adoptManifest(ctx context.Context, p providers.BackupProvider, jobID string, stream *streamRun) (*Snapshot, providers.UploadDigest, error) {
	if j.ContinuedFromOtherJob() {
		return nil, providers.UploadDigest{}, nil
	}
	prefix := path.Join(snapshotRootDir, j.snapshotID)
	var expected *providers.UploadDigest
	if _, brokered := snapshotIDIssuerOf(p); brokered || j.VerifyStoredEntries() {
		h := j.header
		if jobID == "" || h.JobID != jobID || h.ManifestJobID != jobID {
			return nil, providers.UploadDigest{}, nil
		}
		for _, obj := range h.PublishedObjects {
			if obj.Role == AttestationRoleManifest && obj.Key == path.Join(prefix, snapshotManifestKey) {
				expected = &providers.UploadDigest{SHA256: obj.SHA256, Size: obj.Size}
				break
			}
		}
		if expected == nil {
			return nil, providers.UploadDigest{}, nil
		}
	}
	snapshot, digest, err := readPublishedManifest(ctx, p, prefix, expected, stream)
	if expected != nil && errors.Is(err, manifestsource.ErrRootMismatch) {
		// A previous root can remain until the replacement upload lands.
		log.Info("The stored manifest differs from this job's checkpoint. Breeze will not report it as completed.", "snapshotId", j.snapshotID)
		return nil, providers.UploadDigest{}, nil
	}
	return snapshot, digest, err
}

// fetchPublishedManifest checks whether prefix's manifest.json has already
// been published, distinguishing three outcomes (P1 fix — a transient
// error must NEVER be treated the same as confirmed absence):
//   - (snapshot, nil): confirmed present and decodable — the caller's
//     resume-shortcut must return this snapshot, uploading nothing.
//   - (nil, nil): CONFIRMED absent (providers.ErrObjectNotFound) — safe to
//     proceed with a normal upload.
//   - (nil, err): anything else (network error, decode error, corrupt
//     manifest, context already done) — the caller MUST fail the run
//     closed: upload nothing, delete nothing, since we genuinely don't
//     know whether a real manifest exists at this prefix.
func fetchPublishedManifest(ctx context.Context, provider providers.BackupProvider, prefix string) (*Snapshot, error) {
	snapshot, _, err := fetchPublishedManifestWithDigest(ctx, provider, prefix)
	return snapshot, err
}

// fetchPublishedManifestWithDigest is fetchPublishedManifest that also
// returns the SHA-256 and length of the manifest bytes it read.
func fetchPublishedManifestWithDigest(ctx context.Context, provider providers.BackupProvider, prefix string) (*Snapshot, providers.UploadDigest, error) {
	return readPublishedManifest(ctx, provider, prefix, nil, nil)
}

// Check the root before reading any parts or creating the streaming result
// spool. A different root must leave the workspace ready for a new scan.
func readPublishedManifest(ctx context.Context, provider providers.BackupProvider, prefix string, expected *providers.UploadDigest, stream *streamRun) (*Snapshot, providers.UploadDigest, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, providers.UploadDigest{}, err
		}
	}
	manifestKey := path.Join(prefix, snapshotManifestKey)
	src, err := manifestsource.OpenManifest(provider, path.Base(prefix), runManifestOptions(backupScratch(ctx), manifestKey, expected))
	if err != nil {
		if stream != nil {
			if diskErr := resumeStagingError(ctx, err); diskErr != nil {
				return nil, providers.UploadDigest{}, diskErr
			}
		}
		if manifestsource.Kind(err) == "not_found" {
			return nil, providers.UploadDigest{}, nil
		}
		return nil, providers.UploadDigest{}, fmt.Errorf("failed to check for an already-published manifest at %s: %w", manifestKey, err)
	}
	defer src.Close()
	if stream != nil {
		return stream.adopt(ctx, src)
	}
	var snapshot Snapshot
	if err := manifestsource.Decode(src, &snapshot, &snapshot.Files); err != nil {
		return nil, providers.UploadDigest{}, fmt.Errorf("failed to decode resume manifest %s: %w", manifestKey, err)
	}
	root, err := src.RootDigest()
	if err != nil {
		return nil, providers.UploadDigest{}, fmt.Errorf("failed to read resume manifest %s: %w", manifestKey, err)
	}
	snapshot.segmented = src.Format == "v4"
	return &snapshot, root, nil
}

// refreshUploadLease best-effort writes the current UTC time (RFC3339) to
// leaseKey. Failure is logged, never fatal — see the upload.lease doc
// comment in createSnapshotWithProgress.
func refreshUploadLease(ctx context.Context, provider providers.BackupProvider, leaseKey string) {
	tempFile, err := os.CreateTemp(backupScratch(ctx), "upload-lease-*.txt")
	if err != nil {
		log.Warn("failed to create upload lease temp file", "error", err.Error())
		return
	}
	tempPath := tempFile.Name()
	if _, err := tempFile.WriteString(time.Now().UTC().Format(time.RFC3339)); err != nil {
		_ = tempFile.Close()
		// Best-effort cleanup of a temp file we're abandoning anyway; a
		// Remove failure here is harmless temp-dir clutter.
		_ = os.Remove(tempPath)
		log.Warn("failed to write upload lease content", "error", err.Error())
		return
	}
	_ = tempFile.Close()
	// Best-effort: tempPath is a temp file already uploaded (or about to
	// fail trying) — a leftover on Remove failure is harmless temp-dir
	// clutter, not a correctness issue worth surfacing.
	defer func() { _ = os.Remove(tempPath) }()
	if err := uploadSnapshotFile(ctx, provider, tempPath, leaseKey); err != nil {
		log.Warn("failed to refresh upload lease", "key", leaseKey, "storeCode", providers.StoreErrorCode(err), "error", err.Error())
	}
}

// publishSnapshotManifest serializes snapshot's manifest and uploads it under
// prefix, making the objects already stored there a reachable restore point.
//
// Extracted so the mid-run source-loss abort can publish the partial set it
// managed to store (see abortSourceGone) using exactly the same code path as a
// normal completion — a second, subtly different manifest writer is how the two
// would drift apart. errBackupStopped is returned unwrapped so callers can tell
// a job cancel from a genuine manifest failure.
func publishSnapshotManifest(ctx context.Context, provider providers.BackupProvider, stagingDir string, rec *controlRecorder, snapshot *Snapshot, prepared ...*manifestUpload) (PublishedObject, error) {
	if (snapshot.Coverage != nil) != (snapshot.CoverageKind != "") {
		return PublishedObject{}, errors.New("incomplete manifest coverage marker")
	}
	var manifestPath string
	if len(prepared) > 0 {
		manifestPath = prepared[0].path
	} else {
		var manifestErr error
		manifestPath, manifestErr = writeSnapshotManifestIn(stagingDir, snapshot)
		if manifestErr != nil {
			return PublishedObject{}, manifestErr
		}
		defer func() { _ = os.Remove(manifestPath) }()
		if obj, segmented, err := publishWrittenManifest(ctx, provider, stagingDir, rec, snapshot, manifestPath); segmented || err != nil {
			return obj, err
		}
	}

	obj, err := publishControlObject(ctx, provider, stagingDir, rec, AttestationRoleManifest, snapshot.ID, manifestPath, prepared...)
	if err != nil {
		if errors.Is(err, errBackupStopped) {
			return PublishedObject{}, err
		}
		return PublishedObject{}, fmt.Errorf("failed to upload snapshot manifest: %w", err)
	}
	return obj, nil
}

// publishLayoutManifest uploads manifest as snapshots/<snapshotID>/layout.json.
func publishLayoutManifest(ctx context.Context, provider providers.BackupProvider, stagingDir string, rec *controlRecorder, snapshotID string, manifest *layout.Manifest) (PublishedObject, error) {
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return PublishedObject{}, fmt.Errorf("encode layout manifest: %w", err)
	}
	tmp, err := os.CreateTemp(stagingDir, "breeze-layout-*.json")
	if err != nil {
		return PublishedObject{}, fmt.Errorf("stage layout manifest: %w", err)
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()
	if _, err := tmp.Write(data); err != nil {
		// Best-effort: we are already returning the write error, a Close
		// failure on this already-broken fd has nothing new to add.
		_ = tmp.Close()
		return PublishedObject{}, fmt.Errorf("stage layout manifest: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return PublishedObject{}, fmt.Errorf("stage layout manifest: %w", err)
	}
	obj, err := publishControlObject(ctx, provider, stagingDir, rec, AttestationRoleLayout, snapshotID, tmpPath)
	if err != nil {
		if errors.Is(err, errBackupStopped) {
			return PublishedObject{}, err
		}
		return PublishedObject{}, fmt.Errorf("upload %s: %w", path.Join(snapshotRootDir, snapshotID, layoutManifestKey), err)
	}
	return obj, nil
}

// publishSystemState uploads every artifact manifest describes (read from
// stagingDir, where systemstate.CollectSystemState wrote them) to
// snapshots/<snapshotID>/system-state/<artifact.Path>, then uploads manifest
// itself to snapshots/<snapshotID>/system-state/manifest.json.
//
// Deliberately a SEPARATE remote prefix and a separate publish step from the
// ordinary files/ tree and publishSnapshotManifest: mixing the two write
// paths (appending the staging dir into the ordinary file walk) is exactly
// the D15/O10 bug this function exists to fix — see the plan doc referenced
// on systemStateDir. A caller invokes this using the SAME snapshot ID as the
// rest of that run's snapshot (its own, for a state-only run; or the one
// createSnapshotWithProgress already minted, for a run that also has
// configured file paths), so bmr.go's bootstrap-driven lookup by snapshot ID
// finds both trees under one prefix.
//
// Every artifact must exist in stagingDir at exactly the size the collector
// recorded (SizeBytes) — a mismatch means the staging file was mutated or
// truncated after collection, which is treated as a hard failure rather than
// silently uploading corrupt/incomplete bytes. Checksums are computed by the
// collector at collection time (systemstate.artifactFromFile /
// collectArtifactsInDir) and carried through unchanged here; a downloading
// consumer verifies against them.
//
// Returns nil for a nil manifest (nothing to publish) — callers gate this
// off Artifacts being non-empty before calling, but staying a safe no-op
// keeps this function usable standalone too.
func publishSystemState(ctx context.Context, provider providers.BackupProvider, uploadStagingDir string, rec *controlRecorder, snapshotID, stagingDir string, manifest *systemstate.SystemStateManifest) (PublishedObject, error) {
	if manifest == nil {
		return PublishedObject{}, nil
	}
	// Belt-and-suspenders alongside systemstate.CollectSystemState (which
	// already sets this on the real collection path): guarantees every
	// manifest this function ever publishes carries a schema version, even
	// one built by a test double or future caller that bypasses
	// CollectSystemState.
	manifest.SchemaVersion = systemStateManifestSchemaVersion
	prefix := path.Join(snapshotRootDir, snapshotID, systemStateDir)

	for i := range manifest.Artifacts {
		art := &manifest.Artifacts[i]
		if art.LinkTarget != "" {
			// Symlink artifact: no independent file content to upload (see
			// Artifact.LinkTarget's doc comment) — the manifest entry alone,
			// written below, is enough for a consumer to recreate the link.
			continue
		}
		localPath := filepath.Join(stagingDir, filepath.FromSlash(art.Path))

		info, statErr := os.Stat(localPath)
		if statErr != nil {
			return PublishedObject{}, fmt.Errorf("stat system state artifact %s: %w", art.Path, statErr)
		}
		if info.Size() != art.SizeBytes {
			return PublishedObject{}, fmt.Errorf("system state artifact %s changed size since collection (expected %d bytes, found %d)",
				art.Path, art.SizeBytes, info.Size())
		}

		remoteKey := path.Join(prefix, art.Path)
		d, uploadErr := uploadWithDeadline(ctx, provider, uploadStagingDir, localPath, remoteKey, info.Size())
		if uploadErr != nil {
			if errors.Is(uploadErr, errBackupStopped) {
				return PublishedObject{}, uploadErr
			}
			return PublishedObject{}, fmt.Errorf("upload system state artifact %s: %w", art.Path, uploadErr)
		}
		// The system-state manifest (an attested control object) lists
		// every artifact's checksum, so the uploaded bytes must be the ones
		// the collector hashed.
		if d.Size != art.SizeBytes || (art.Checksum != "" && d.SHA256 != art.Checksum) {
			return PublishedObject{}, fmt.Errorf("system state artifact %s changed since collection (uploaded bytes do not match the recorded checksum)", art.Path)
		}
		if art.Checksum == "" {
			art.Checksum = d.SHA256
		}
	}

	manifestPath, manifestErr := writeSystemStateManifest(uploadStagingDir, manifest)
	if manifestErr != nil {
		return PublishedObject{}, manifestErr
	}
	// Best-effort: manifestPath is a local temp file, already uploaded (or
	// about to fail trying) — a leftover on Remove failure is harmless OS
	// temp-dir clutter, not a correctness issue worth failing the publish
	// over. Matches the sibling cleanup in publishSnapshotManifest above.
	defer func() { _ = os.Remove(manifestPath) }()

	obj, err := publishControlObject(ctx, provider, uploadStagingDir, rec, AttestationRoleSystemStateManifest, snapshotID, manifestPath)
	if err != nil {
		if errors.Is(err, errBackupStopped) {
			return PublishedObject{}, err
		}
		return PublishedObject{}, fmt.Errorf("failed to upload system state manifest: %w", err)
	}
	return obj, nil
}

// writeSystemStateManifest serializes manifest to a temp file for upload,
// mirroring writeSnapshotManifest.
func writeSystemStateManifest(dir string, manifest *systemstate.SystemStateManifest) (string, error) {
	tempFile, err := os.CreateTemp(dir, "system-state-manifest-*.json")
	if err != nil {
		return "", fmt.Errorf("failed to create system state manifest: %w", err)
	}
	encoder := json.NewEncoder(tempFile)
	if err := encoder.Encode(manifest); err != nil {
		_ = tempFile.Close()
		return "", fmt.Errorf("failed to encode system state manifest: %w", err)
	}
	if err := tempFile.Close(); err != nil {
		return "", fmt.Errorf("failed to close system state manifest: %w", err)
	}
	return tempFile.Name(), nil
}

// attemptFileUpload runs a single upload attempt for file against a fresh
// per-attempt context scoped to ctx with a size-scaled deadline (see
// uploadWithDeadline), and returns the digest of the bytes the attempt stored
// (see uploadWithDigest).
func attemptFileUpload(ctx context.Context, provider providers.BackupProvider, stagingDir string, file backupFile, backupPath string) (fileUploadDigest, error) {
	var stored fileUploadDigest
	if p, ok := unwrapProvider(provider).(interface {
		WithRecoveryEvidence(context.Context, func(string)) context.Context
	}); ok {
		ctx = p.WithRecoveryEvidence(ctx, func(method string) { stored.recoveredBy = method })
	}
	if f, ok := ctx.Value(forecastKey{}).(*windowForecast); ok {
		f.putActivity(true)
		defer f.putActivity(false)
	}
	if p, ok := unwrapProvider(provider).(uploadEvidenceProvider); ok {
		receipt := new(uploadEvidence)
		ctx = p.WithUploadEvidence(ctx, func(tier, digest string) {
			*receipt = uploadEvidence{Tier: tier, Digest: digest}
		})
		if p.DigestsEnabled() {
			stored.receipt = receipt
		} else {
			stored.proof = receipt
		}
	}
	d, err := uploadWithDeadline(ctx, provider, stagingDir, file.sourcePath, backupPath, file.size)
	stored.UploadDigest = d
	return stored, err
}

// errWriterStillActive ends a brokered run: an earlier writer of the
// snapshot could not be fenced within the wait bound.
var errWriterStillActive = errors.New("an earlier writer of this snapshot is still active")

// maxWriterFenceWaits bounds the run-level waits for one file.
const maxWriterFenceWaits = 3

// attemptFileUploadFenced is attemptFileUpload for a run whose writer may be
// told an earlier writer of the snapshot is still active. That is not the
// file's failure: the wait for the fence runs here, on ctx — outside the
// file's own deadline, which covers each attempt only — and the file is sent
// again. A fence that does not clear ends the run (errWriterStillActive).
func attemptFileUploadFenced(ctx context.Context, provider providers.BackupProvider, stagingDir string, file backupFile, backupPath string) (fileUploadDigest, error) {
	for waits := 0; ; waits++ {
		d, err := attemptFileUpload(ctx, provider, stagingDir, file, backupPath)
		if err == nil || !errors.Is(err, providers.ErrPreviousWriterActive) {
			return d, err
		}
		fence, ok := writerFenceFor(ctx, provider)
		if !ok || waits >= maxWriterFenceWaits {
			return d, fmt.Errorf("%w: %w", errWriterStillActive, err)
		}
		log.Info("an earlier writer of this snapshot is still active; waiting before sending the file again", "path", file.sourcePath)
		if werr := fence.AwaitWriteAccess(ctx); werr != nil {
			if ctx.Err() != nil {
				return d, errBackupStopped
			}
			return d, fmt.Errorf("%w: %w", errWriterStillActive, werr)
		}
	}
}

// uploadWithDeadline uploads localPath to remotePath under a per-attempt
// context bounded by uploadDeadline(size) and returns the digest of the bytes
// the stored object holds (see uploadWithDigest). It is the ONLY way a
// snapshot upload gets a deadline: files, the snapshot manifest, the layout
// manifest, the system-state artifacts and every other control object all go
// through it (#7105).
//
// uploadWithDigest maps any context error to errBackupStopped, so without the
// conversion here a deadline expiry is indistinguishable from a user cancel —
// the publish-time uploads used to return it as-is and the run was reported as
// stopped, with nothing logged. A deadline expiry that is not also a job-context
// cancel is therefore logged at warn and converted to a plain "upload stalled"
// error; a real job cancel still returns errBackupStopped unwrapped, so callers
// keep aborting on it.
//
// The warn is not rate-limited: it fires at most once per attempt, and every
// caller makes at most two attempts per file (the main loop's single retry;
// publish-time uploads never retry), so it cannot repeat for a file. The
// main loop's per-file skip warn has the same one-per-file bound.
func uploadWithDeadline(ctx context.Context, provider providers.BackupProvider, stagingDir, localPath, remotePath string, size int64, prepared ...*manifestUpload) (providers.UploadDigest, error) {
	deadline := uploadDeadline(size)
	attemptCtx, cancelAttempt := context.WithTimeout(ctx, deadline)
	defer cancelAttempt()
	d, uploadErr := uploadWithDigest(attemptCtx, provider, stagingDir, localPath, remotePath, prepared...)
	if errors.Is(uploadErr, errBackupStopped) && ctx.Err() == nil {
		// The per-file deadline fired, not a job cancel. Log it distinctly:
		// a deadline expiry means we sat on one file for the whole size-
		// scaled window with the destination accepting the request and never
		// finishing it. That is a different failure from an outright upload
		// error and it is the signature of the stall in #2798.
		log.Warn("file upload deadline expired",
			"path", localPath,
			"remotePath", remotePath,
			"bytes", size,
			"deadlineMs", deadline.Milliseconds(),
			"deadlineCapped", deadline == uploadTimeoutCeiling,
		)
		uploadErr = fmt.Errorf("upload stalled: no completion within %s", deadline)
	}
	return d, uploadErr
}

// filePreUploadMeasurement is a stat of a source file taken immediately
// before it is handed to an upload attempt. It is compared with a stat taken
// right after the upload to tell whether the source held still while it was
// read (see reconcileAfterUpload, #5581). The manifest's Size/Checksum never
// come from it: they are the digest of the uploaded bytes.
type filePreUploadMeasurement struct {
	size    int64
	modTime time.Time
}

// statBeforeUpload is the pre-upload measurement. A variable so tests can
// make it fail while the upload itself succeeds.
var statBeforeUpload = func(sourcePath string) (filePreUploadMeasurement, error) {
	info, err := literalpath.Stat(sourcePath)
	if err != nil {
		return filePreUploadMeasurement{}, err
	}
	return filePreUploadMeasurement{size: info.Size(), modTime: info.ModTime()}, nil
}

// reconcileAfterUpload re-stats sourcePath immediately after a successful
// upload (whose stored bytes first describes) and compares it against pre,
// the stat taken right before that upload began. If the source is unchanged,
// first is returned as-is: no warning, no extra work, the common case.
//
// If the source drifted (grew, shrank, or was otherwise modified) during the
// upload window, the file is re-uploaded ONCE so the stored object has a
// chance to catch up with a fast-moving but eventually-still file. If it
// drifts again even across that retry, chasing it further would only delay
// the run against a file that is not going to hold still (a live log, the
// agent's own checkpoint journal) — the entry is recorded as volatile
// (volatile=true). Either way the returned digest describes the object
// backupPath holds: the retry's upload when it succeeded, else the first.
//
// Returns errBackupStopped when ctx is cancelled during the retry — the
// caller aborts the run exactly as it does for any other errBackupStopped;
// no other error is returned (a retry upload failure or a vanished source is
// folded into volatile=true rather than failing the file, since the object
// already stored at backupPath from the FIRST, successful upload remains a
// valid — if volatile — restore point; a failed upload never replaces a
// stored object).
func reconcileAfterUpload(ctx context.Context, provider providers.BackupProvider, stagingDir, sourcePath, backupPath string, pre filePreUploadMeasurement, first fileUploadDigest) (stored fileUploadDigest, volatile bool, err error) {
	post, statErr := literalpath.Stat(sourcePath)
	if statErr == nil && post.Size() == pre.size && post.ModTime().Equal(pre.modTime) {
		return first, false, nil
	}

	pre2, pre2Err := statBeforeUpload(sourcePath)
	if pre2Err != nil {
		// Can no longer read the source at all (e.g. deleted moments after
		// the first upload completed). What's already stored at backupPath
		// is the first upload — keep describing that, flagged volatile.
		return first, true, nil
	}
	reuploadFile := backupFile{sourcePath: sourcePath, size: pre2.size}
	second, uploadErr := attemptFileUploadFenced(ctx, provider, stagingDir, reuploadFile, backupPath)
	if uploadErr != nil {
		if errors.Is(uploadErr, errBackupStopped) {
			return first, true, errBackupStopped
		}
		// The failed attempt may have replaced part or all of the first
		// upload's object (a staged-copy fallback after an unverifiable
		// upload), so the first digest can no longer be vouched for.
		return fileUploadDigest{}, true, fmt.Errorf("re-upload after the source changed: %w", uploadErr)
	}

	post2, statErr2 := literalpath.Stat(sourcePath)
	if statErr2 == nil && post2.Size() == pre2.size && post2.ModTime().Equal(pre2.modTime) {
		return second, false, nil
	}
	return second, true, nil
}

func uploadSnapshotFile(ctx context.Context, provider providers.BackupProvider, localPath, remotePath string) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return errBackupStopped
		}
	}
	if uploader, ok := provider.(contextUploader); ok {
		if err := uploader.UploadContext(ctx, localPath, remotePath); err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return errBackupStopped
			}
			return err
		}
		return nil
	}
	if err := provider.Upload(localPath, remotePath); err != nil {
		return err
	}
	return nil
}

// The root goes first: a manifest must never outlive its parts. While it
// cannot be deleted, everything it names stays.
func cleanupSnapshotPrefix(provider providers.BackupProvider, snapshotID string) {
	items, err := listSnapshotPrefixItems(provider, snapshotID)
	if err != nil {
		log.Error("failed to list aborted snapshot for cleanup", "snapshotId", snapshotID, "error", err.Error())
		return
	}
	root := path.Join(snapshotRootDir, snapshotID, snapshotManifestKey)
	if i := slices.Index(items, root); i >= 0 {
		if err := provider.Delete(root); err != nil {
			log.Error("failed to clean up aborted snapshot manifest, keeping its objects", "item", root, "error", err.Error())
			return
		}
		items = slices.Delete(items, i, i+1)
	}
	for _, item := range items {
		if err := provider.Delete(item); err != nil {
			log.Error("failed to clean up aborted snapshot file", "item", item, "error", err.Error())
		}
	}
}

// ListSnapshots returns snapshots available from the provider.
func ListSnapshots(provider providers.BackupProvider) ([]Snapshot, error) {
	return listSnapshots(provider, "")
}

func listSnapshots(provider providers.BackupProvider, scratch string) ([]Snapshot, error) {
	if provider == nil {
		return nil, errors.New("backup provider is required")
	}

	items, err := provider.List(snapshotRootDir)
	if err != nil {
		return nil, err
	}

	var snapshots []Snapshot
	var errs []error

	for _, item := range items {
		if !isManifestPath(item) {
			continue
		}

		src, err := manifestsource.OpenManifest(provider, path.Base(path.Dir(item)), runManifestOptions(scratch, item, nil))
		if err != nil {
			err = fmt.Errorf("failed to download manifest %s: %w", item, err)
			errs = append(errs, err)
			log.Warn("snapshot manifest download failed", "item", item, "error", err.Error())
			continue
		}
		var snapshot Snapshot
		if src.Format == "single" {
			// Preserve this reader's historical first-value decoding.
			err = json.NewDecoder(src).Decode(&snapshot)
		} else {
			err = manifestsource.Decode(src, &snapshot, &snapshot.Files)
		}
		closeErr := src.CloseChecked()
		if err != nil {
			err = fmt.Errorf("failed to decode manifest %s: %w", item, err)
			errs = append(errs, err)
			log.Warn("snapshot manifest decode failed", "item", item, "error", err.Error())
			continue
		}
		if closeErr != nil {
			err = fmt.Errorf("failed to close manifest %s: %w", item, closeErr)
			errs = append(errs, err)
			log.Warn("snapshot manifest close failed", "item", item, "error", err.Error())
		}
		snapshots = append(snapshots, snapshot)
	}

	sort.Slice(snapshots, func(i, j int) bool {
		return snapshots[i].Timestamp.Before(snapshots[j].Timestamp)
	})

	if len(snapshots) == 0 && len(errs) > 0 {
		return nil, errors.Join(errs...)
	}
	return snapshots, errors.Join(errs...)
}

func listSnapshotPrefixItems(provider providers.BackupProvider, snapshotID string) ([]string, error) {
	prefix := path.Join(snapshotRootDir, snapshotID)
	items, err := provider.List(prefix + "/")
	if err != nil {
		return nil, err
	}

	scoped := make([]string, 0, len(items))
	for _, item := range items {
		cleaned := path.Clean(item)
		if cleaned == prefix || strings.HasPrefix(cleaned, prefix+"/") {
			scoped = append(scoped, item)
		}
	}
	return scoped, nil
}

// ensureGzipExtension derives the stored object key for an uploaded file.
// The ".gz" suffix is a key-namespace convention, NOT a promise that the
// stored bytes are gzip: the S3 provider (legacy and
// brokered write paths alike) stores the original bytes verbatim under the
// ".gz" key, and only LocalProvider gzips on it (and gunzips on Download).
// That layout is a cross-module contract — the BMR recovery client, API
// presigned downloads, older agents and the stored-digest checks
// (readBackStoredObject) all read cloud objects as raw bytes — so never add
// or strip ".gz", and never start compressing cloud writes, without a
// versioned per-entry encoding field shipped to every reader first (#7621).
//
// It ALWAYS appends ".gz", even when p
// already ends in ".gz" (yielding ".gz.gz") — this keeps the derived key
// injective over source snapshot paths. A conditional append (skip when p
// already ends in ".gz") would map two distinct source paths — e.g. "report"
// and "report.gz", or "a.tar" and "a.tar.gz" — onto the identical stored
// key, so whichever upload lands last silently overwrites the other file's
// bytes while the job still reports success (D2).
func ensureGzipExtension(p string) string {
	return p + ".gz"
}

func isManifestPath(item string) bool {
	item = path.Clean(item)
	return strings.HasSuffix(item, "/"+snapshotManifestKey) || path.Base(item) == snapshotManifestKey
}

func writeSnapshotManifest(snapshot *Snapshot) (string, error) {
	return writeSnapshotManifestIn("", snapshot)
}

func writeSnapshotManifestIn(dir string, snapshot *Snapshot) (string, error) {
	tempFile, err := os.CreateTemp(dir, "snapshot-manifest-*.json")
	if err != nil {
		return "", fmt.Errorf("failed to create snapshot manifest: %w", err)
	}
	encoder := json.NewEncoder(tempFile)
	if err := encoder.Encode(snapshot); err != nil {
		_ = tempFile.Close()
		return "", fmt.Errorf("failed to encode snapshot manifest: %w", err)
	}
	if err := tempFile.Close(); err != nil {
		return "", fmt.Errorf("failed to close snapshot manifest: %w", err)
	}
	return tempFile.Name(), nil
}

// backupIdentity returns the material used to derive a checkpoint journal's
// identity (see journal.go) for a given provider + backup path set: enough
// to distinguish two different destinations — so a journal from one
// destination is never mistaken for another's after a reconfiguration —
// without encoding credentials. Concrete providers optionally implement
// providers.JournalIdentity to supply their own kind/endpoint/bucket
// material; providers that don't (test fakes) fall back to a generic
// per-Go-type identity, which is still stable within a single provider
// instance and only risks a false-positive resume match across two
// same-Go-type fake providers in a test — never in production, where every
// real provider implements JournalIdentity.
//
// Deliberately ORDER-SENSITIVE: paths are hashed in configured order, not
// sorted. Object naming is positional (collectBackupFilesFromPaths derives
// each root's snapshotPath prefix from its index, "path_%d"), so a path-list
// reorder between an interrupted run and its resume would keep the same
// identity/snapshotID/prefix under a sorted identity while silently
// swapping which root owns which index — a changed file at the new index
// then re-uploads over an object a resumed (skipped) journal entry still
// references, corrupting that entry's manifest mapping. Hashing in
// configured order instead gives a reorder a fresh identity — a fresh
// journal, no resume, safe re-upload of everything — trading a missed
// resume opportunity (rare: paths rarely reorder between runs) for
// guaranteed-correct object mapping (always required).
func backupIdentity(provider providers.BackupProvider, paths []string) string {
	material := fmt.Sprintf("%T", provider)
	if idp, ok := provider.(providers.JournalIdentity); ok {
		material = idp.BackupIdentity()
	}
	return material + "|" + strings.Join(paths, ",")
}

// journalIdentity is the checkpoint journal's identity (and so its file name):
// backupIdentity plus the provider's journal scope, when it has one.
func journalIdentity(provider providers.BackupProvider, paths []string) string {
	id := backupIdentity(provider, paths)
	if s, ok := unwrapProvider(provider).(providers.JournalScoper); ok {
		if scope := s.JournalScope(); scope != "" {
			id += "|" + scope
		}
	}
	return id
}

// runBackupIdentity returns the BackupIdentity this run should stamp onto
// its own manifest and match previous manifests against for incremental
// dedupe base selection (D6). It EXTENDS backupIdentity's provider+paths
// material — which alone cannot distinguish two DEVICES backing up to the
// same destination with the same configured paths, exactly D6's bug — with
// m.config.AgentID (the device) and the run kind (file vs system_image, so
// a system-state snapshot can never become a file run's base or vice
// versa).
//
// Returns "" when m.config.AgentID is unset — see BackupConfig.AgentID's
// doc comment for what that means downstream (previousManifest refuses to
// match anything against an empty identity).
func (m *BackupManager) runBackupIdentity() string {
	if m.config.AgentID == "" {
		return ""
	}
	return backupIdentity(m.config.Provider, m.config.Paths) + m.runIdentitySuffix()
}

func (m *BackupManager) runIdentitySuffix() string {
	kind := "file"
	if m.config.SystemStateEnabled {
		kind = "system_image"
	}
	return "|" + m.config.AgentID + "|" + kind
}

func newSnapshotID() string {
	return newID("snapshot")
}

func newJobID() string {
	return newID("job")
}

func newID(prefix string) string {
	random := make([]byte, 4)
	_, _ = rand.Read(random)
	return fmt.Sprintf("%s-%s-%x", prefix, time.Now().UTC().Format("20060102T150405Z"), random)
}

// maxManifestIncompletePaths caps how many failed source paths are written to
// Snapshot.IncompleteFilePaths. The count (IncompleteFiles) is always exact;
// only the names are truncated, because a run can fail thousands of files and
// the manifest is downloaded whole on every verify and every restore.
const maxManifestIncompletePaths = 100

// recordIncompleteFiles stamps the run's upload failures onto the manifest so a
// later reader can tell an incomplete restore point from a complete one
// (#6350). failedSources may be shorter than failures (a failure recorded
// without a known source path); the COUNT always comes from failures, so a
// missing path never under-reports incompleteness.
func recordIncompleteFiles(snapshot *Snapshot, failures []error, failedSources []string) {
	if snapshot == nil {
		return
	}
	recordIncompleteFilesOfTotal(snapshot, failures, failedSources, len(snapshot.Files)+len(failures))
}

// recordIncompleteFilesOfTotal is recordIncompleteFiles for a run that stopped
// before attempting every file. filesTotal is how many files the run INTENDED
// to store; anything the manifest does not list is missing from the restore
// point whether it failed outright or was never reached, so the count is the
// larger of the explicit failures and (filesTotal - stored). Only the failures
// have known paths, so IncompleteFilePaths can name fewer files than the
// count — the count, not the list, is the authority on how much is missing.
func recordIncompleteFilesOfTotal(snapshot *Snapshot, failures []error, failedSources []string, filesTotal int) {
	if snapshot == nil {
		return
	}
	incomplete := len(failures)
	if unattempted := filesTotal - len(snapshot.Files); unattempted > incomplete {
		incomplete = unattempted
	}
	if incomplete <= 0 {
		return
	}
	snapshot.IncompleteFiles = incomplete
	if len(failedSources) > maxManifestIncompletePaths {
		failedSources = failedSources[:maxManifestIncompletePaths]
	}
	if len(failedSources) > 0 {
		snapshot.IncompleteFilePaths = append([]string(nil), failedSources...)
	}
}

func (out fileUploadOutcome) skipSeedFailure(seed *seedCheckpoint, file backupFile) bool {
	if seed == nil || seed.dispatch == nil || out.writerStillActive != nil || out.endRun != nil || out.sourceGone != nil {
		return false
	}
	slice := seed.dispatch
	if (slice.reason != "" && out.stopped) || (!seed.autoSlice() && out.err != nil && slice.work.Err() != nil) {
		return true
	}
	// A vanished inventory candidate adds no incomplete path. Only entries
	// removed from a base count toward DroppedDeleted.
	return out.err != nil && seed.reconcile == nil && seedSourceMissing(out.err, file.sourcePath)
}

// streamResult owns the read handle until the command builder finishes.
// No file slice escapes the pass. The caller closes reader before workspace.
type streamResult struct {
	limits                      manifestLimits
	publishing                  bool
	reader                      *os.File
	index                       manifestIndex
	total, failures, references int
	scanned, referencedBytes    int64
	observe                     func(SnapshotFile)             // parity tests capture raw names before JSON replaces invalid UTF-8
	checkpoint                  func(bool, SnapshotFile) error // crash injection around the journal append
}

// Keep the original session error available to errors.Is and errors.As.
// Its own retry instructions would conflict with the checkpoint guidance.
type sessionRunError struct {
	message string
	cause   error
}

func (e *sessionRunError) Error() string { return e.message }
func (e *sessionRunError) Unwrap() error { return e.cause }

func withRunEndGuidance(cause error, seed, journal bool) error {
	if !journal {
		return cause
	}
	message := runEndMessage(cause, seed, journal)
	if errors.Is(cause, providers.ErrStorageSessionUnavailable) {
		return &sessionRunError{message, cause}
	}
	return fmt.Errorf("%s %w", message, cause)
}

// createStreamingSnapshot is selected by RunBackupContext. The
// caller supplies a walked selection and a base, and owns their sorters.
// As in createSnapshotWithProgress, this call takes ownership of the journal.
// The run-level adoption check must precede this pass.
func createStreamingSnapshot(ctx context.Context, workspace *fileSpool, pass streamPass, walk *walkSink, base *baseSpool, onProgress ProgressFn, sourceLiveness sourceLivenessFn, result *streamResult, opts ...createSnapshotOption) (_ *Snapshot, runErr error) {
	provider, journal := pass.provider, pass.journal
	pass.dir, pass.workspace = workspace.Dir, workspace
	// A session can end during verification, upload, or publication. Give
	// the job the same guidance as the log, preserving the original cause.
	defer func() {
		runErr = workspace.spoolError(runErr)
		if endsRun(runErr) && !errors.Is(runErr, errBackupStopped) {
			runErr = withRunEndGuidance(runErr, pass.seed != nil, journal != nil)
		}
	}()
	if ctx == nil {
		ctx = context.Background()
	}
	if sourceLiveness == nil {
		sourceLiveness = func(string) error { return nil }
	}
	var options createSnapshotOptions
	for _, opt := range opts {
		opt(&options)
	}
	identity := options.runIdentity

	completed := false
	if journal != nil {
		defer func() {
			if !completed {
				journal.Abandon()
			}
		}()
	}

	if provider == nil {
		return nil, errors.New("backup provider is required")
	}

	if journal != nil && !journal.appendOnly {
		return nil, errors.New("streaming requires an append-only journal")
	}
	if result.total == 0 {
		if err := walk.drain(func(f backupFile) error {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			result.scanned += f.size
			result.total++
			return nil
		}); err != nil {
			return nil, err
		}
	}
	filesTotal, bytesTotal := result.total, result.scanned
	if filesTotal == 0 && (pass.seed == nil || base == nil) {
		return nil, errors.New("no files provided for snapshot")
	}
	snapshotID := runSnapshotID(provider)
	if journal != nil {
		if issuer, brokered := snapshotIDIssuerOf(provider); brokered && journal.snapshotID != issuer.SnapshotID() {
			return nil, fmt.Errorf("checkpoint journal names snapshot %s but the storage session writes %s", journal.snapshotID, issuer.SnapshotID())
		}
		snapshotID = journal.snapshotID
	}
	snapshot := &Snapshot{
		ID:             snapshotID,
		Timestamp:      time.Now().UTC(),
		BackupIdentity: identity,
	}
	seed := pass.seed
	auto := seed.autoSlice()
	ordinary := seed == nil
	var slice *seedDispatch
	if seed != nil && seed.dispatch != nil {
		slice = seed.dispatch
		ctx = slice.publish
		slice.priorRate = seed.crashes.rate
		slice.largeRate = seed.crashes.largeRate
		slice.deferred = seed.crashes.deferred
		if why := slice.minimum(); why != "" {
			slice.reason = why
			if auto || seed.reconcile == nil {
				return nil, nil
			}
			seed.stop = errSliceEnd
		}
		if seed.reconcile == nil {
			defer slice.watch()()
		}
	}
	if seed != nil {
		if journal == nil {
			return nil, errors.New("checkpoint needs journal")
		}
		if !auto {
			snapshot.Timestamp = journal.createdAt
		}
		seed.coverage.CaptureStartedAt = journal.createdAt
	}
	stagingDir := options.uploadStagingDir
	rec := newControlRecorder(journal)
	snapshot.PublishedObjects = rec.objects
	if base != nil {
		snapshot.FormatVersion = 2
		snapshot.BaseSnapshotID = base.id
	}

	prefix := path.Join(snapshotRootDir, snapshot.ID)
	sdTbl := walk.snapshotSDTable()
	// Until one entry lands, the terminal error may need every line.
	// Keep only five errors in memory and spool the rest in commit order.
	var overflow *extsort.Sorter
	defer func() {
		if overflow != nil {
			if err := overflow.Close(); err != nil {
				runErr = errors.Join(runErr, err)
			}
		}
	}()
	var errs []error
	var failedSources []string
	var volatileCount int
	var progressMu sync.Mutex
	var filesDone int
	var bytesDone int64
	var verifiedFiles int
	var verifiedBytes int64
	lastProgressAt := time.Now()
	inFlight := newInFlightProgress(onProgress != nil)
	var reportedBytes, completedUploads, reportedUploads int64
	var publishing string
	var coveredFiles, coveredFilesOnly, coveredBytes int64
	emitProgress := func(force bool) {
		if onProgress == nil {
			return
		}
		progressMu.Lock()
		defer progressMu.Unlock()
		if !force && time.Since(lastProgressAt) < progressThrottle {
			return
		}
		lastProgressAt = time.Now()
		active := inFlight.load()
		reportedBytes = max(reportedBytes, bytesDone+active)
		reportedUploads = max(reportedUploads, completedUploads+active)
		p := RunProgress{
			FilesDone: filesDone, FilesTotal: filesTotal,
			BytesDone: reportedBytes, BytesTotal: bytesTotal, UploadedBytes: new(reportedUploads),
			VerifiedFiles: verifiedFiles, VerifiedBytes: verifiedBytes,
			SnapshotID: snapshot.ID,
		}
		if slice != nil && (!auto || publishing != "") {
			p.SeedPhase = "seeding"
			if seed.reconcile != nil {
				p.SeedPhase = "reconciling"
			}
			p.SeedFilesCoveredOnly = coveredFilesOnly
			p.SeedFilesCovered, p.SeedBytesCovered = coveredFiles, coveredBytes
			if publishing != "" {
				p.SeedPhase, p.SliceStopReason = "publishing", publishing
			}
		}
		onProgress(p)
	}
	markDone := func(fileCount int, byteCount int64) {
		progressMu.Lock()
		filesDone += fileCount
		bytesDone += byteCount
		progressMu.Unlock()
	}
	markVerified := func(byteCount int64) {
		progressMu.Lock()
		verifiedFiles++
		verifiedBytes += max(byteCount, 0)
		progressMu.Unlock()
		emitProgress(false)
	}
	markUploaded := func(byteCount, uploaded int64, slot inFlightSlot) {
		progressMu.Lock()
		filesDone++
		bytesDone += byteCount
		completedUploads += uploaded
		inFlight.release(slot)
		progressMu.Unlock()
	}

	if onProgress != nil {
		keepaliveTicker := time.NewTicker(progressKeepaliveInterval)
		keepaliveStop := make(chan struct{})
		keepaliveDone := make(chan struct{})
		go func() {
			defer close(keepaliveDone)
			for {
				select {
				case <-keepaliveStop:
					return
				case <-keepaliveTicker.C:
					emitProgress(false)
				case <-inFlight.kicks():
					emitProgress(false)
				}
			}
		}()
		defer func() {
			keepaliveTicker.Stop()
			close(keepaliveStop)
			<-keepaliveDone
		}()
	}

	leaseKey := path.Join(prefix, "upload.lease")
	leaseCtx, leaseCancel := context.WithCancel(ctx)
	leaseDone := make(chan struct{})
	var leaseStopOnce sync.Once
	stopLeaseRefresh := func() {
		leaseStopOnce.Do(func() {
			leaseCancel()
			<-leaseDone
		})
	}
	go func() {
		defer close(leaseDone)
		ticks, stopTicker := newUploadLeaseTicker(uploadLeaseInterval)
		defer stopTicker()
		for {
			select {
			case <-leaseCtx.Done():
				return
			case <-ticks:
				refreshCtx, cancel := context.WithTimeout(leaseCtx, 60*time.Second)
				refreshUploadLease(refreshCtx, provider, leaseKey)
				cancel()
			}
		}
	}()
	defer stopLeaseRefresh()

	// Recheck with the actual walk count before opening the join sorts.
	// Only entries of an earlier attempt are replayed. A new journal, and one
	// whose attempt ended before its first upload, hold just a header.
	var baseCount, journalBytes uint64
	var replay *journalSpool
	if base != nil {
		baseCount = base.count
	}
	if journal != nil && journal.replay.hasEntries() {
		replay = journal.replay
	}
	if replay != nil && journal.file != nil {
		info, err := journal.file.Stat()
		if err != nil {
			return nil, err
		}
		journalBytes = uint64(info.Size())
	}
	if err := workspace.checkProjection(walk.seq, baseCount, journalBytes, writtenSpool(walk, base, replay, journalBytes)); err != nil {
		return nil, err
	}
	pass.id, pass.markVerified, pass.sourceLiveness = snapshot.ID, markVerified, sourceLiveness
	var recovery recoverySummary
	if journal != nil && journal.resumed {
		recovery.id = snapshot.ID
		defer recovery.finish()
	}
	_, planner := unwrapProvider(provider).(providers.UploadPlanner)
	if planner && baseCount > 0 {
		options.phases.start("checking")
		pass.checked = options.phases.countFiles("checking")
	}
	decisions, err := pass.join(ctx, walk, base)
	if planner && baseCount > 0 && err == nil {
		options.phases.afterCheck(journal)
	}
	if errors.Is(err, errSourceSnapshotGone) {
		// Nothing was uploaded yet, so without a journal nothing is worth keeping.
		if journal == nil {
			stopLeaseRefresh()
			cleanupSnapshotPrefix(provider, snapshot.ID)
		}
		return nil, sourceGoneError(err, snapshot.ID, 0, 0, filesTotal, journal != nil)
	}
	if err != nil {
		if endsRun(err) {
			message := runEndMessage(err, seed != nil, journal != nil)
			log.Error(message,
				"snapshotId", snapshot.ID,
				"headTimeouts", headTimeouts(provider),
				"storeCode", providers.StoreErrorCode(err),
				"error", err.Error(),
			)
		}
		return nil, err
	}
	defer func() {
		if err := decisions.Close(); err != nil {
			runErr = errors.Join(runErr, err)
		}
	}()
	// No more walk rows are needed after the decision join. Keep the
	// spill flag for result delivery even after releasing these runs.
	trialSpilled := false
	if auto {
		trialSpilled = walk.sorted.Spilled()
		if err := walk.sorted.Close(); err != nil {
			return nil, err
		}
	}
	// Verification writes are best effort, but bufio preserves a failed
	// flush. A full local disk must stop the pass before publication.
	if journal != nil && journal.writer != nil {
		// A separate checkpoint disk can fill while the workspace is healthy.
		if err := journal.writer.Flush(); localDiskFull(err) {
			if journal.onFull == nil {
				return nil, localWriteError(err)
			}
			_ = journal.writeFailure(err)
		}
	}
	recovery.journalFiles = decisions.resumedCount
	markDone(decisions.resumedCount, decisions.resumedBytes)
	if decisions.resumedCount > 0 {
		log.Info("resuming interrupted snapshot from checkpoint journal",
			"snapshotId", snapshot.ID,
			"resumedFiles", decisions.resumedCount,
			"resumedBytes", decisions.resumedBytes,
		)
	}
	emitProgress(true)
	if ctx.Err() != nil {
		return nil, errBackupStopped
	}
	forecast := newWindowForecast(provider, journal != nil)
	// Seed slices are expected to leave work for the next slice.
	if ordinary || auto {
		forecast.begin(decisions.plannedBytes)
	}
	var uploadedBytes, failedBytes int64

	manifest, err := workspace.createManifestSpool()
	if err != nil {
		return nil, err
	}
	closed := false
	defer func() {
		if !closed {
			if err := manifest.Close(); err != nil {
				runErr = errors.Join(runErr, err)
			}
		}
	}()
	written := sha256.New()
	buffer := bufio.NewWriterSize(io.MultiWriter(manifest, written), 64<<10)
	sink, err := newManifestSink(buffer, snapshot)
	if err != nil {
		return nil, err
	}
	// The manifest JSON is lossy for arbitrary Unix names. Keep raw keys
	// in stable emission order only when a cached check needs confirmation.
	var keys *extsort.Sorter
	if decisions.verifier != nil && decisions.verifier.reliedOnCachedStored {
		keys = workspace.New(pass.budget, func(_, _ []byte) bool { return false })
		defer func() {
			if err := keys.Close(); err != nil {
				runErr = errors.Join(runErr, err)
			}
		}()
	}
	segmented := false
	finish := func() (err error) {
		snapshot.UploadFailures = errs
		if ordinary {
			snapshot.SecurityDescriptors = sdTbl.encoded()
			snapshot.Junctions = options.junctions
			snapshot.IncompleteFiles = filesTotal - sink.count
			snapshot.IncompleteFilePaths = failedSources
		}
		if err := sink.Finish(snapshot); err != nil {
			return err
		}
		if err := buffer.Flush(); err != nil {
			return err
		}
		closed = true
		if err := manifest.Close(); err != nil {
			return err
		}
		if segmented, err = result.limits.choose(provider, int64(manifest.written)); err != nil {
			return err
		}
		if err := checkManifestPath(filepath.Join(workspace.path, "manifest"), manifest.identity); err != nil {
			return err
		}
		reader, err := workspace.run.Open("manifest")
		if err != nil {
			return err
		}
		result.reader = reader
		spilled := trialSpilled || walk.sorted.Spilled() || base != nil && base.spilled || journal != nil && journal.replay != nil && journal.replay.sorted.Spilled() || decisions.repeatSpilled || decisions.joinSpilled || decisions.resumeSpilled || decisions.claimSpilled || decisions.sorted.Spilled()
		result.index = sink.index(reader, spilled || keys != nil && keys.Spilled())

		held, err := reader.Stat()
		if err != nil {
			return err
		}
		if !os.SameFile(held, manifest.identity) {
			return errors.New("manifest staging file replaced")
		}
		return nil
	}
	publish := func() error {
		expected := providers.UploadDigest{SHA256: hex.EncodeToString(written.Sum(nil)), Size: int64(manifest.written)}
		// Only the probe is used by the private temp copy.
		staging := fileSpool{free: sortSpace(workspace.free)}
		if segmented {
			// Cut the pinned spool itself. A second whole copy is not needed.
			_, err := segmentPublisher{provider: provider, stagingDir: stagingDir, rec: rec, free: staging.free, limits: result.limits,
				beforeRoot: func() { result.publishing = true }}.publish(ctx, snapshot, result.reader, expected, sink.count)
			return err
		}
		return staging.withManifestUpload(ctx, result.reader, expected, func(upload *manifestUpload) error {
			result.publishing = true
			_, err := publishSnapshotManifest(ctx, provider, stagingDir, rec, snapshot, upload)
			return err
		})
	}
	workers := max(uploadConcurrency, 1)
	window := workers * uploadWindowPerWorker
	uploadParent := ctx
	if slice != nil {
		// The rate sample and durable flight marker cover a bounded batch.
		uploadParent = slice.work
		if slice.reserve > 0 {
			uploadParent = providers.WithSeedAbortTimeout(uploadParent, min(slice.reserve, slice.grace))
		}
	}
	workerCtx, cancelWorkers := context.WithCancel(withSharedWriterFence(forecast.track(uploadParent, provider), provider))
	uploader := &fileUploader{seed: slice != nil && !auto, provider: provider, stagingDir: stagingDir, sourceLiveness: sourceLiveness, snapshotID: snapshot.ID}
	doneCh := make(chan uploadDone, workers)
	slots := make(map[int]*uploadSlot, window)
	uploadsInFlight := 0
	var stagedBytes int64
	next, head := 0, 0
	runEnding := false
	var runEndedBy error
	// The seed sink stays empty until merge. Count actual worker outcomes,
	// including completions out of order while draining a stopped run.
	var uploaded int
	if r := recoveryFor(journal, decisions.planner); r != nil {
		defer func() { _ = r.PrepareRecovery(ctx, nil) }()
	} else if recovery.finish() {
		options.phases.start("uploading")
	}
	pending := make(map[int]backupFile, window)
	account := func(file backupFile, out fileUploadOutcome, draining bool) bool {
		// Draining cancels the workers separately from the slice. Do not
		// count an interrupted worker as an independent file failure.
		// During an automatic comparison a deadline can also cancel the
		// workers. Keep any retry failure that settle did not defer.
		if (!auto || draining) && out.err != nil && workerCtx.Err() != nil && (errors.Is(out.err, context.Canceled) || errors.Is(out.err, context.DeadlineExceeded) || endsRun(out.err)) {
			return true
		}
		if out.skipSeedFailure(seed, file) {
			return true
		}
		if out.committed() {
			if out.stored.recoveredBy == "" {
				uploaded++
			}
		} else if out.err != nil {
			result.failures++
		}
		return false
	}
	drainUploads := func() {
		cancelWorkers()
		for uploadsInFlight > 0 {
			d := <-doneCh
			options.countUpload(d.outcome)
			slots[d.index].outcome = d.outcome
			uploadsInFlight--
		}
		for i, s := range slots {
			if s.kind == slotUpload {
				account(pending[i], s.outcome, true)
			}
			inFlight.release(s.progress)
			delete(slots, i)
		}
	}
	defer drainUploads()
	receiveUpload := func(d uploadDone) {
		if auto && seedBudgetStop(d.outcome.err) {
			// A concurrent pause can make the worker return the local limit
			// as an error instead of endRun. Both still leave an upload due.
			d.outcome.endRun, d.outcome.err = d.outcome.err, nil
		}
		uploadsInFlight--
		done := slots[d.index]
		options.countUpload(d.outcome)
		done.done, done.outcome = true, d.outcome
		if slice != nil {
			o := d.outcome
			stored := int64(-1)
			if o.committed() {
				stored = o.stored.Size
			}
			slice.complete(done.charged, stored, slice.now())
		}
		stagedBytes -= done.charged
		done.charged = 0
		if o := d.outcome; o.writerStillActive != nil || o.sourceGone != nil || o.endRun != nil || o.stopped {
			runEnding = true
		}
		if seed != nil && seedBudgetStop(d.outcome.endRun) {
			seed.stop = d.outcome.endRun
		} else if d.outcome.endRun != nil && runEndedBy == nil {
			runEndedBy = d.outcome.endRun
		}
	}

	// Workers only know their immutable task. The head of this bounded
	// window is the sole writer of journal evidence and manifest entries.
	appendOrdinary := func(entry SnapshotFile) error {
		if result.observe != nil {
			result.observe(entry)
		}
		if keys != nil {
			raw, err := encodeWalkRecord(backupFile{sourcePath: journalEntryKey(entry), snapshotPath: entry.BackupPath, kind: entry.Kind}, uint64(sink.count))
			if err != nil {
				return err
			}
			if err := keys.Add(raw); err != nil {
				return err
			}
		}
		if err := sink.Append(entry); err != nil {
			return err
		}
		snapshot.Size += entry.Size
		if entry.HasContent() && isReferenceEntry(entry, snapshot.ID) {
			result.references++
			result.referencedBytes += entry.Size
		}
		if snapshotNeedsFidelityFormat([]SnapshotFile{entry}) {
			snapshot.FormatVersion = manifestFormatFidelity
		}
		return nil
	}
	var gone error
	commit := func() error {
		s := slots[head]
		for s.kind == slotUpload && !s.done {
			if runEndedBy != nil && ctx.Err() == nil {
				return runEndedBy
			}
			select {
			case d := <-doneCh:
				receiveUpload(d)
			case <-ctx.Done():
				for collected := true; collected; {
					select {
					case d := <-doneCh:
						receiveUpload(d)
					default:
						collected = false
					}
				}
				if !s.done {
					// The worker may need longer to end than the process has.
					seed.cutOff(pending[head])
					return errBackupStopped
				}
			}
		}
		out := s.outcome
		if ctx.Err() != nil && (s.kind != slotUpload || out.writerStillActive != nil || out.endRun != nil || out.sourceGone != nil || out.stopped || out.err != nil) {
			if s.kind == slotUpload && out.stopped {
				seed.cutOff(pending[head])
			}
			return errBackupStopped
		}
		file := pending[head]
		if err := walk.resolve(&file); err != nil {
			return err
		}
		delete(pending, head)
		delete(slots, head)
		head++
		entry := s.entry
		if s.kind == slotUpload {
			var outstanding int64
			if slice != nil {
				outstanding = seed.outstandingCount
				if err := seed.settle(file, out); err != nil {
					return err
				}
			}
			ignored := account(file, out, false)
			if out.writerStillActive != nil || out.sourceGone != nil || out.endRun != nil || out.stopped || out.err != nil {
				inFlight.release(s.progress)
			}
			switch {
			// An admission stop can leave workers running. Account for
			// their independent failures just as in a full pass.
			case ignored:
				return nil
			case out.writerStillActive != nil:
				return out.writerStillActive
			case out.endRun != nil:
				if seed != nil && seedBudgetStop(out.endRun) {
					seed.deferFile(file)
					return nil
				}
				return out.endRun
			case out.sourceGone != nil:
				gone = out.sourceGone
				return gone
			case out.stopped:
				return errBackupStopped
			case out.err != nil:
				if seed != nil {
					if err := seed.add(SnapshotFile{SourcePath: file.sourcePath, OriginalPath: file.originalPath}, true); err != nil {
						return err
					}
					if seed.reconcile == nil || outstanding == seed.outstandingCount {
						seed.pending(file)
					}
				}
				if len(errs) < maxUploadFailureDetails {
					errs = append(errs, fmt.Errorf("failed to upload %s: %w", file.sourcePath, out.err))
				} else if sink.count == 0 && (ordinary || auto && seed.committed == 0) {
					if overflow == nil {
						overflow = workspace.New(pass.budget, func(_, _ []byte) bool { return false })
					}
					if err := overflow.Add(fmt.Appendf(nil, "\nfailed to upload %s: %v", file.sourcePath, out.err)); err != nil {
						return err
					}
				}
				if len(failedSources) < maxManifestIncompletePaths {
					failedSources = append(failedSources, file.sourcePath)
				}
				failedBytes += max(file.size, 0)
				if out.reconcileFailed {
					log.Warn("re-upload of a file that changed during its upload failed, skipping file",
						"path", file.sourcePath,
						"error", out.err.Error(),
					)
					return nil
				}
				// This is skip-and-continue: the file is dropped from the backup
				// but the job carries on. Warn so it is visible without debug
				// shipping, and count it so the summary at the end is trustworthy.
				log.Warn("file upload failed, skipping file",
					"path", file.sourcePath,
					"bytes", out.uploadSize,
					"elapsedMs", out.elapsed.Milliseconds(),
					"failedSoFar", result.failures,
					"storeCode", providers.StoreErrorCode(out.err),
					"error", out.err.Error(),
				)

				return nil
			}
			if out.volatile {
				volatileCount++
			}
			entry = SnapshotFile{
				SourcePath:   file.sourcePath,
				OriginalPath: file.originalPath,
				BackupPath:   s.backupPath,
				Size:         out.stored.Size,
				ModTime:      file.modTime,
				Checksum:     out.stored.SHA256,
				Mode:         uint32(file.mode.Perm()),
				ModeBits:     file.modeBits,
				Owner:        file.owner,
				Volatile:     out.volatile,
				WinAttrs:     file.winAttrs,
			}

			entry.SDIndex = sdTbl.index(file.sd)
			if seed != nil && !auto {
				stampSeedEntry(&entry, file)
			}
			if result.checkpoint != nil {
				if err := result.checkpoint(false, entry); err != nil {
					return err
				}
			}
			if journal != nil {
				if err := out.stored.record(journal, entry); localDiskFull(err) && journal.onFull == nil {
					return localWriteError(err)
				}
			}
			recovery.add(out.stored.recoveredBy, s.hadJournalRecord)
			if result.checkpoint != nil {
				if err := result.checkpoint(true, entry); err != nil {
					return err
				}
			}
		} else {
			entry.SDIndex = sdTbl.index(file.sd)
		}
		if seed != nil {
			if s.kind != slotUpload || auto {
				live := entry.CapturedLive
				stampSeedEntry(&entry, file)
				entry.CapturedLive = live || entry.CapturedLive
			}
			if err := seed.add(entry, false); err != nil {
				return err
			}
			// Count stored sizes, including resumed entries, only once admitted.
			// A volatile or placeholder replacement can lose to a prior copy.
			if slice != nil && (seed.reconcile == nil || base == nil || !entry.Volatile && !entry.Placeholder) {
				progressMu.Lock()
				coveredFiles++
				if entry.Kind != KindDir {
					coveredFilesOnly++
				}
				coveredBytes += entry.Size
				progressMu.Unlock()
			}
		} else {
			if err := appendOrdinary(entry); err != nil {
				return err
			}
		}
		switch s.kind {
		case slotResumed:
			return nil
		case slotReference:
			markDone(1, entry.Size)
		case slotContentless:
			markDone(1, 0)
		case slotUpload:
			markUploaded(file.size, s.outcome.uploadedSize(), s.progress)
			emitProgress(false)
			uploadedBytes += max(file.size, 0)
			if warning := forecast.check(uploadedBytes+inFlight.load(), failedBytes); warning != "" {
				log.Warn("backup selection is unlikely to finish within its storage session",
					"snapshotId", snapshot.ID,
					"warning", warning,
				)
				if options.onWarning != nil {
					options.onWarning(warning)
				}
			}

			return nil
		}
		emitProgress(false)
		return nil
	}
	flush := func() error {
		for head < next {
			if err := commit(); err != nil {
				return err
			}
		}
		return nil
	}
	decisions.beforePlan = flush
	decisions.recoveryDone = func() error {
		if err := flush(); err != nil {
			return err
		}
		if recovery.finish() {
			options.phases.start("uploading")
		}
		return nil
	}
	var position uint64
	if slice != nil && !auto {
		decisions.seedBatch = func(batch []fileDecision, visit func(fileDecision) error) error {
			return seed.dispatchBatch(ctx, batch, decisions.planner, window, visit, flush)
		}
	}
	if slice != nil {
		decisions.recoveryContext = slice.work
	}
	visit := func(d fileDecision) error {
		file := d.file
		charge := max(file.size, 0)
		for auto && slice.dedicated && head < next || next-head >= window || uploadsInFlight >= workers || runEnding || d.kind == slotUpload && stagedBytes > 0 && charge > uploadStagedBytesBudget-stagedBytes {
			if head == next {
				if slice != nil && slice.interrupted() != "" {
					return errSliceEnd
				}
				if seed != nil && seed.stop != nil {
					return seed.stop
				}
				return errBackupStopped
			}
			// With one worker commit the head before starting the next
			// upload, preserving the serial retry and failure log order.
			if workers > 1 && uploadsInFlight >= workers && !runEnding && ctx.Err() == nil && next-head < window {
				select {
				case done := <-doneCh:
					receiveUpload(done)
				case <-ctx.Done():
					return errBackupStopped
				}
				continue
			}
			if err := commit(); err != nil {
				return err
			}
		}
		if ctx.Err() != nil {
			return errBackupStopped
		}
		if slice != nil {
			before := seed.outstandingCount
			ok, err := seed.selectFile(d)
			if err != nil {
				return err
			}
			position++
			if seed.reconcile != nil && before != seed.outstandingCount {
				result.failures++
				if len(failedSources) < maxManifestIncompletePaths {
					failedSources = append(failedSources, seedReportPath(journalLookupKey(file)))
				}
				if len(errs) < maxUploadFailureDetails {
					errs = append(errs, seed.outstandingError(file))
				}
			}
			if !ok {
				return nil
			}
		}
		if d.hashed && !d.examined {
			markVerified(file.size)
		}
		if seed != nil && d.kind == slotReference && d.base != nil {
			d.entry.CapturedLive = d.base.CapturedLive || d.base.OriginalPath == ""
		}
		slot := &uploadSlot{kind: d.kind, entry: d.entry, backupPath: d.key, hadJournalRecord: d.journal != nil}
		pending[next], slots[next] = file, slot
		if d.kind == slotUpload {
			backupPath := d.key
			naturalKey := ensureGzipExtension(path.Join(prefix, snapshotFilesDir, file.snapshotPath))

			if backupPath != naturalKey && !objectKeyFitsStore(naturalKey) {
				log.Info("object key exceeds a store's name limits; storing under a bounded key",
					"path", file.sourcePath,
					"naturalKeyBytes", len(naturalKey),
					"backupPath", backupPath,
					"snapshotId", snapshot.ID,
				)
			} else if backupPath != naturalKey {
				log.Info("object key folds onto a case twin's; storing under a disambiguated key",
					"path", file.sourcePath,
					"naturalKey", naturalKey,
					"backupPath", backupPath,
					"snapshotId", snapshot.ID,
				)
			}
			uploadCtx, progressSlot := inFlight.track(workerCtx, file.size)
			slot.charged, slot.progress = charge, progressSlot
			stagedBytes += charge
			if slice != nil {
				slice.launch(charge)
			}
			uploadsInFlight++
			go func(index int, task fileUploadTask) {
				doneCh <- uploadDone{index: index, outcome: uploader.upload(uploadCtx, task)}
			}(next, fileUploadTask{file: file, backupPath: d.key})
		}
		next++
		return nil
	}
	err = decisions.emit(ctx, visit)
	if err == nil {
		err = flush()
	}
	if err == nil && slice != nil && !auto {
		err = seed.uploadHeld(ctx, decisions.planner, visit, flush)
	}
	if slice != nil && decisions.recoverer != nil && err != nil {
		if seedBudgetStop(err) {
			seed.stop = err
		}
		if slice.interrupted() != "" && (errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)) {
			err = errSliceEnd
		}
	}
	// A low-water stop prevents further admission. The head still commits
	// successful workers on either side of the stopped upload.
	if seed != nil && seedBudgetStop(err) && seed.stop != nil && runEndedBy == nil {
		err = flush()
	} else if auto && errors.Is(err, errSliceEnd) {
		// Ordinary planning can still have an entire window in flight.
		// Commit every admitted worker before examining the unvisited tail.
		seed.stop = errSliceEnd
		err = flush()
	}
	if slice != nil {
		decisions.seedBatch = nil
		if errors.Is(err, errSliceEnd) {
			err = nil
			seed.stop = errSliceEnd
		}
		if err == nil {
			switch {
			case errors.Is(seed.stop, providers.ErrSeedCallsLimit):
				slice.reason = "calls"
			case errors.Is(seed.stop, providers.ErrSeedObjectsLimit):
				slice.reason = "objects"
			case slice.interrupted() != "" && (slice.interrupted() != "slice_time" || !seed.allStored()):
				slice.reason = slice.interrupted()
				seed.stop = errSliceEnd
			case slice.reason == "" && slice.skipReason != "":
				slice.reason = slice.skipReason
				seed.stop = errSliceEnd
			case slice.reason == "":
				slice.reason = "inventory_exhausted"
			}
			if !auto {
				if err := seed.crashes.saveAdmission(slice.seedAdmission); err != nil {
					return nil, err
				}
			}
		}
	}
	if err == nil {
		recovery.finish()
		options.phases.start("publishing")
	}
	if seed != nil && err == nil {
		drainUploads()
		seed.pendHeld()
		// Retire the last file window before metadata lookahead can
		// charge any of its keys against the publish reserve.
		if !auto && decisions.planner != nil {
			decisions.planner.PrepareUploads(nil)
		}
		if seed.stop != nil && (!auto || position < decisions.count) {
			if seedBudgetStop(seed.stop) {
				log.Info(runEndMessage(seed.stop, true, journal != nil), "snapshotId", snapshot.ID, "filesUploaded", uploaded, "filesFailed", result.failures, "filesTotal", filesTotal)
			}
			if slice != nil && seed.committed == 0 && base == nil {
				return nil, nil
			}
			if seed.committed == 0 && slice == nil {
				return nil, seed.stop
			}
			if err := decisions.each(ctx, func(i uint64, d fileDecision) error {
				if slice != nil && i >= position || slice == nil && i >= uint64(next) {
					if auto {
						if d.kind == slotUpload {
							seed.deferFile(d.file)
						} else {
							// Unvisited metadata must also prevent a complete publication,
							// but references require no more transfer bytes.
							seed.budgetDeferred++
						}
					} else if seed.reconcile == nil {
						seed.pending(d.file)
					} else if d.kind == slotUpload {
						return seed.unvisited(d.file)
					}
				}
				return nil
			}); err != nil {
				return nil, err
			}
		}
		if auto {
			trialSpilled = trialSpilled || decisions.sorted.Spilled()
			if err := decisions.Close(); err != nil {
				return nil, err
			}
			ordinary = seed.coverage.InventoryComplete && seed.budgetDeferred == 0
			if ordinary {
				// A fit will never merge the base or consult absence evidence.
				if base != nil {
					if err := base.Close(); err != nil {
						return nil, err
					}
				}
				if err := seed.reconcile.evidence.Close(); err != nil {
					return nil, err
				}
				slice.reason = ""
			} else {
				// A completed comparison can prove deletions or retain a
				// replacement even when its first PUT ran out of budget.
				if err := seed.crashes.saveAdmission(slice.seedAdmission); err != nil {
					return nil, errors.Join(errTrialUnavailable, err)
				}
			}
			if err := seed.replayTrial(ctx, ordinary, appendOrdinary); err != nil {
				return nil, err
			}
			if err := seed.reconcile.emission.Close(); err != nil {
				return nil, err
			}
		}
		if budget, ok := unwrapProvider(provider).(interface{ BeginSeedPublish() }); ok {
			budget.BeginSeedPublish()
		}
	}
	if !ordinary && err == nil {
		if slice != nil {
			if err := seed.keepMoving(ctx, decisions); err != nil {
				if auto {
					err = errors.Join(errTrialUnavailable, err)
				}
				return nil, err
			}
		}
		snapshot.Junctions = options.junctions
		ended := snapshot.Timestamp
		if slice != nil {
			ended = slice.now().UTC()
		}
		snapshot.SeedExcludeFingerprint = seed.excludeFingerprint()
		if err := seed.merge(ctx, base, snapshot, sdTbl, sink, result); err != nil {
			return nil, err
		}
		if snapshot.CoverageKind == selectionComplete {
			// A prior version carried for safety does not satisfy the
			// current upload. Integrity verification must see the skip.
			snapshot.IncompleteFiles = result.failures
			snapshot.IncompleteFilePaths = failedSources
		}
		if err := buffer.Flush(); err != nil {
			return nil, err
		}
		if slice != nil {
			progressMu.Lock()
			coveredFilesOnly = seed.filesCoveredOnly
			publishing, coveredFiles, coveredBytes = slice.reason, int64(sink.count), snapshot.Size
			progressMu.Unlock()
		}
		if err := seed.seal(snapshot, written.Sum(nil), ended, journal.header.JobID); err != nil {
			if auto {
				return nil, errors.Join(errTrialUnavailable, err)
			}
			return nil, err
		}
		if sink.count == 0 {
			if slice != nil && (seed.reconcile != nil || len(seed.coverage.Outstanding) > 0) {
				return nil, nil
			}
			return nil, errors.Join(errors.New("no seed entries committed"), errors.Join(errs...))
		}
	}
	abortStopped := func() (*Snapshot, error) {
		drainUploads()
		if journal == nil {
			stopLeaseRefresh()
			cleanupSnapshotPrefix(provider, snapshot.ID)
		}
		return nil, errBackupStopped
	}

	if gone != nil {
		drainUploads()
		detail := sourceGoneError(gone, snapshot.ID, uploaded, result.failures, filesTotal, journal != nil)
		if journal != nil {
			return nil, detail
		}
		if sink.count == 0 {
			stopLeaseRefresh()
			cleanupSnapshotPrefix(provider, snapshot.ID)
			return nil, detail
		}
		pubErr := finish()
		if pubErr == nil {
			pubErr = publish()
		}
		if pubErr != nil {
			log.Error("could not publish a partial manifest for the aborted run; the uploaded objects are RETAINED but unreachable without one",
				"snapshotId", snapshot.ID,
				"prefix", prefix,
				"filesUploaded", uploaded,
				"error", pubErr.Error(),
			)
			return failedPartialManifest(snapshot, detail, pubErr)
		}
		log.Warn("published a PARTIAL manifest for the aborted run; it restores the files that landed before the source snapshot went away",
			"snapshotId", snapshot.ID,
			"filesUploaded", uploaded,
			"filesTotal", filesTotal,
		)
		stopLeaseRefresh()
		if delErr := provider.Delete(leaseKey); delErr != nil {
			log.Warn("failed to remove upload.lease after partial publish", "key", leaseKey, "error", delErr.Error())
		}
		return snapshot, detail
	}
	if err != nil && runEndedBy != nil && endsRun(err) {
		drainUploads()
		message := runEndMessage(err, seed != nil, journal != nil)
		log.Error(message,
			"snapshotId", snapshot.ID,
			"filesUploaded", uploaded,
			"filesFailed", result.failures,
			"filesTotal", filesTotal,
			"headTimeouts", headTimeouts(provider),
			"storeCode", providers.StoreErrorCode(err),
			"error", err.Error(),
		)
		return nil, err
	}
	if errors.Is(err, errBackupStopped) {
		return abortStopped()
	}
	if err != nil {
		return nil, err
	}
	emitProgress(true)
	if sink.count == 0 {
		joined := errors.Join(errs...)
		if overflow == nil {
			return nil, joined
		}
		var suffix strings.Builder
		if err := overflow.Drain(func(line []byte) error { _, err := suffix.Write(line); return err }); err != nil {
			return nil, err
		}
		return nil, fmt.Errorf("%w%s", joined, suffix.String())
	}
	if ordinary {
		snapshot.VolatileFiles = volatileCount
	}
	if ctx.Err() != nil {
		return abortStopped()
	}
	if err := finish(); err != nil {
		return nil, err
	}
	confirmation := result.index
	// Only ordinary emission records the original byte keys. A merged
	// checkpoint must confirm its own rows, including carried base files.
	if ordinary {
		confirmation.keys = keys
	}
	if err := decisions.verifier.confirmManifestIndex(provider, snapshot.ID, confirmation); err != nil {
		return nil, err
	}
	if journal != nil && journal.resumed {
		publishing := map[string]bool{
			AttestationRoleLayout:              options.layoutManifest != nil,
			AttestationRoleSystemStateManifest: options.systemStateManifest != nil && len(options.systemStateManifest.Artifacts) > 0,
		}
		for _, role := range []string{AttestationRoleLayout, AttestationRoleSystemStateManifest} {
			if publishing[role] {
				continue
			}
			key, _ := ControlObjectKey(snapshot.ID, role)
			if err := provider.Delete(key); err != nil && !errors.Is(err, providers.ErrObjectNotFound) {
				log.Warn("could not clear a control object left by an earlier attempt", "key", key, "error", err.Error())
				snapshot.attestationWithheld = "a control object from an earlier attempt could not be cleared: " + key
			}
		}
	}

	if options.systemStateManifest != nil && len(options.systemStateManifest.Artifacts) > 0 {
		if _, err := publishSystemState(ctx, provider, stagingDir, rec, snapshot.ID, options.systemStateStagingDir, options.systemStateManifest); err != nil {
			log.Error("system state publish failed; the snapshot's ordinary files were still stored, "+
				"but the restore point is missing bare-metal recovery state",
				"snapshotId", snapshot.ID,
				"error", err.Error(),
			)
			if errors.Is(err, errBackupStopped) {
				return abortStopped()
			}
			return snapshot, fmt.Errorf("system state publish failed: %w", err)
		}
	}

	if options.layoutManifest != nil {
		if _, err := publishLayoutManifest(ctx, provider, stagingDir, rec, snapshot.ID, options.layoutManifest); err != nil {
			if errors.Is(err, errBackupStopped) {
				return abortStopped()
			}
			return snapshot, fmt.Errorf("layout manifest publish failed: %w", err)
		}
	}

	if err := publish(); err != nil {
		if !ordinary {
			return nil, err
		}
		// Like a failed manifest flush, a full local spool precedes publication.
		if errors.Is(err, extsort.ErrDiskFull) {
			return nil, err
		}
		if errors.Is(err, errBackupStopped) {
			return abortStopped()
		}
		return snapshot, err
	}

	if journal != nil {
		if err := journal.Complete(); err != nil {
			log.Warn("failed to remove completed checkpoint journal", "error", err.Error())
		}
		completed = true
	}

	stopLeaseRefresh()
	if delErr := provider.Delete(leaseKey); delErr != nil {
		log.Warn("failed to remove upload.lease after publish", "key", leaseKey, "error", delErr.Error())
	}

	return snapshot, nil
}
