package bmr

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/manifestsource"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/systemstate"
	"github.com/breeze-rmm/agent/internal/securefs"
)

const (
	snapshotRootDir     = "snapshots"
	snapshotFilesDir    = "files"
	snapshotManifestKey = "manifest.json"
	systemStatePath     = "system-state"

	// maxRecoveryWarnings bounds how many individual per-file restore-failure
	// strings restoreFiles will accumulate into RecoveryResult.Warnings
	// before collapsing the rest into a single summary line (D14). See
	// RecoveryResult.FailedFiles for the uncapped true count.
	maxRecoveryWarnings = 50
)

// chmodFile, chtimesFile, and lchownFile are seams over
// os.Chmod/os.Chtimes/os.Lchown so tests can force deterministic
// post-restore fidelity failures without depending on filesystem-specific
// chmod/chtimes/chown error behavior. lchownFile is also used by
// applyArtifactMetadata (system-state artifacts) — see its doc comment for
// why ownership is best-effort (EPERM is common when not running as root).
var (
	mkdirAllFn  = os.MkdirAll
	statFn      = os.Stat
	chmodFile   = os.Chmod
	chtimesFile = os.Chtimes
	// applyWinAttrsFile reapplies the manifest's captured Windows file
	// attributes (#5407). A var, like its neighbours, so tests can force a
	// deterministic failure.
	applyWinAttrsFile = securefs.ApplyWinAttrs
	lchownFile        = os.Lchown
	// symlinkFile is a seam over os.Symlink (used by applySystemState's
	// symlink-artifact branch) so tests can force a deterministic
	// symlink-creation failure without depending on filesystem permission
	// quirks — e.g. a test running as root bypasses the directory-write
	// check that would otherwise produce the failure.
	symlinkFile = os.Symlink
)

// maxConsecutiveDownloadFailures bounds how many per-file restore failures
// (mkdir or download — the ones that call addFailure below) restoreFiles
// tolerates in a row before aborting the whole recovery. downloadWithRetry
// (download_provider.go) already retries a single file's transient errors
// for up to ~5 minutes; without this breaker, a manifest of thousands of
// files against a server that has disappeared mid-recovery would spend
// that full retry budget on EVERY file in turn — a 10,000-file manifest
// could run for days instead of failing fast. Any successful file restore
// resets the counter back to zero; chmod/chtimes fidelity failures
// (addFidelityFailure) do NOT count toward it, since the file's bytes were
// already restored fine. It is a package-level var (not const) so tests
// can shrink it to keep fixtures small.
var maxConsecutiveDownloadFailures = 25

// newRestorerFunc is a package-level indirection over the platform-specific
// newRestorer() (restore_linux.go / restore_windows.go / restore_darwin.go,
// each behind its own //go:build tag) purely so tests can inject a fake
// Restorer without needing to run on that real OS or shell out to
// systemctl/reg/launchctl. It is a var initialized from the build-tagged
// func, not a redefinition of it — restore_linux.go is owned by a sibling
// wave and is not touched here.
var newRestorerFunc = newRestorer

// recoverHostGOOS is runtime.GOOS; a var so tests exercise the Windows
// files-only path and the live-apply path on any host.
var recoverHostGOOS = runtime.GOOS

// CodeSystemStateRequiresRebuild is RecoveryResult.Code for a Windows
// recovery of a snapshot that carries system state: the files were
// restored and the system state was left for a bare-metal rebuild, which
// applies it offline (rebuild.Run → RestoreSystemStateOfflineWindows). A
// Windows bmr_recover never imports registry hives, boot configuration,
// certificates, firewall policy or drivers into the running system.
const CodeSystemStateRequiresRebuild = "system_state_requires_rebuild"

// systemStateRequiresRebuildWarning accompanies CodeSystemStateRequiresRebuild
// in Warnings, so a reader that only renders warnings still says why.
const systemStateRequiresRebuildWarning = CodeSystemStateRequiresRebuild + ": system state is applied by a bare-metal rebuild; this recovery restored files only"

// RunRecovery orchestrates a full bare metal recovery.
//
// Steps:
//  1. Download system state manifest from the provider
//  2. Download and apply system state (platform-specific restorer)
//  3. Download and restore all backed-up files
//  4. Run post-restore validation
//  5. Return RecoveryResult
func RunRecovery(cfg RecoveryConfig, provider providers.BackupProvider) (*RecoveryResult, error) {
	return RunRecoveryContext(context.Background(), cfg, provider)
}

func RunRecoveryContext(ctx context.Context, cfg RecoveryConfig, provider providers.BackupProvider) (*RecoveryResult, error) {
	if provider == nil {
		return nil, fmt.Errorf("bmr: backup provider is required")
	}
	if cfg.SnapshotID == "" {
		return nil, fmt.Errorf("bmr: snapshotId is required")
	}

	result := &RecoveryResult{Status: "failed"}
	checkCancelled := func() bool {
		if ctx == nil || ctx.Err() == nil {
			return false
		}
		appendRecoveryError(result, fmt.Sprintf("operation cancelled: %v", ctx.Err()))
		if result.FilesRestored > 0 || result.StateApplied {
			result.Status = "partial"
			return true
		}
		result.Status = "failed"
		return true
	}

	slog.Info("bmr: starting recovery",
		"snapshotId", cfg.SnapshotID,
		"deviceId", cfg.DeviceID,
	)

	// An expectation issued for another snapshot is refused before any
	// download. Outside attested mode the result says, once, that nothing
	// was checked against a snapshot attestation.
	if err := cfg.Integrity.CheckSnapshot(cfg.SnapshotID); err != nil {
		result.Error = fmt.Sprintf("snapshot integrity expectation refused: %s", err.Error())
		return result, err
	}
	if w := cfg.Integrity.UnattestedWarning(); w != "" {
		result.Warnings = append(result.Warnings, w)
	}

	// 1. Download snapshot manifest.
	if checkCancelled() {
		return result, ctx.Err()
	}
	manifest, manifestSHA256, manifestWarnings, err := downloadManifest(ctx, cfg.SnapshotID, provider, cfg.Integrity)
	if err != nil {
		if providers.IsManifestDiskFull(err) {
			result.Error = err.Error()
			return result, err
		}
		result.Error = fmt.Sprintf("failed to download manifest: %s", err.Error())
		result.Code = integrity.FailureCode(err)
		if errors.Is(err, manifestsource.ErrInvalid) {
			result.Code = manifestsource.ErrInvalid.Error()
		}
		return result, err
	}
	result.Warnings = append(result.Warnings, manifestWarnings...)

	// Refuse before any target write when this manifest references objects
	// under an older snapshot's prefix that the provider is not authorized
	// (or not verified) to read. A no-op for a non-token-mode provider (the
	// plain local/S3 providers used outside recovery) — see
	// ApplyManifestScope's first branch.
	if checkCancelled() {
		return result, ctx.Err()
	}
	paths := make([]string, 0, len(manifest.Files))
	for _, f := range manifest.Files {
		if f.BackupPath != "" {
			paths = append(paths, f.BackupPath)
		}
	}
	if scopeErr := ApplyManifestScope(provider, cfg.SnapshotID, paths, manifestSHA256, cfg.FileIndex); scopeErr != nil {
		var refusal *ScopeRefusalError
		if errors.As(scopeErr, &refusal) {
			result.Status = "refused"
			result.Error = refusal.Reason
			return result, nil
		}
		result.Error = fmt.Sprintf("failed to verify download scope: %s", scopeErr.Error())
		return result, scopeErr
	}

	slog.Info("bmr: manifest downloaded",
		"files", len(manifest.Files),
		"snapshotSize", manifest.Size,
	)

	// Resolve every entry's destination before the first write — the
	// system-state phase below already writes to the live system. A
	// mapping that matches nothing, or one that cannot be honoured as
	// given, refuses the whole recovery here (#12650).
	targetPlan, planErr := planTargetPaths(manifest, cfg.TargetPaths)
	if planErr != nil {
		result.Error = planErr.Error()
		return result, planErr
	}
	// Junctions are planned here too, before the first write: where each
	// goes, what it points at, and which are skipped or refused. They are
	// created after the files (step 3b).
	junctions := planJunctions(manifest.Junctions, targetPlan, recoverHostGOOS)
	// A link whose content is recovered too gives way to it (links.go).
	links, linksErr := planLinks(manifest, targetPlan, junctions)
	if linksErr != nil {
		result.Error = linksErr.Error()
		return result, linksErr
	}
	junctions.links = links
	// A run that stops before the junction pass (cancellation) still says
	// how many recorded junctions it never recreated.
	junctionPassRan := false
	defer func() {
		if junctionPassRan || len(manifest.Junctions) == 0 {
			return
		}
		result.Warnings = append(result.Warnings, fmt.Sprintf(
			"%d junction(s) recorded in the snapshot were not recreated: the recovery stopped before the junction pass", len(manifest.Junctions)))
		slog.Warn("bmr: junctions not recreated, recovery stopped first", "recorded", len(manifest.Junctions))
	}()

	// 2. Download and apply system state.
	if checkCancelled() {
		return result, ctx.Err()
	}
	var stateResult systemStateResult
	if recoverHostGOOS == "windows" {
		stateResult = deferWindowsSystemState(cfg, provider)
		if stateResult.requiresRebuild {
			result.Code = CodeSystemStateRequiresRebuild
		}
	} else {
		stateResult = applySystemState(ctx, cfg, provider)
	}
	result.StateApplied = stateResult.applied
	result.DriversInjected = stateResult.drivers
	result.Warnings = append(result.Warnings, stateResult.warnings...)
	stateErr := stateResult.err
	if stateErr != nil {
		slog.Warn("bmr: system state restore had errors", "error", stateErr.Error())
		appendRecoveryError(result, fmt.Sprintf("system state restore failed: %s", stateErr.Error()))
	} else if stateResult.manifestFound && !stateResult.applied {
		// The state phase returned no fatal error but did not fully apply —
		// every cause of that is a per-artifact failure already recorded in
		// warnings. Promote the FIRST one to a terminal error so the reason
		// survives to the server and the console instead of living only in
		// the warning list (#5479).
		detail := stateResult.firstArtifactFailure
		if detail == "" {
			detail = "no artifact failure was recorded"
		}
		appendRecoveryError(result, fmt.Sprintf("system state not applied: %s", detail))
	}
	if checkCancelled() {
		return result, ctx.Err()
	}

	// 3. Download and restore files.
	if checkCancelled() {
		return result, ctx.Err()
	}
	filesRestored, bytesRestored, fileWarnings, failedFiles, filesErr := restoreFiles(ctx, manifest, targetPlan, links, cfg, provider)
	result.FilesRestored = filesRestored
	result.BytesRestored = bytesRestored
	result.FailedFiles = failedFiles
	result.Warnings = append(result.Warnings, fileWarnings...)
	if filesErr != nil {
		appendRecoveryError(result, fmt.Sprintf("file restore errors: %s", filesErr.Error()))
	}
	if checkCancelled() {
		return result, ctx.Err()
	}

	// 3b. Junctions, after every file, so none is written through one
	// (#13338). A skipped junction is a warning; a failed one makes the run
	// partial, like a failed file.
	junctionResult := junctions.install(ctx)
	junctionPassRan = true
	links.openFolders()
	result.FilesRestored += junctionResult.restored
	result.FailedFiles += junctionResult.failed
	result.Warnings = append(result.Warnings, junctionResult.warnings...)
	result.Warnings = append(result.Warnings, links.notes()...)
	junctionErr := junctionResult.err(len(manifest.Junctions))
	if junctionErr != nil {
		appendRecoveryError(result, junctionErr.Error())
	}
	if checkCancelled() {
		return result, ctx.Err()
	}

	// 4. Post-restore validation.
	if checkCancelled() {
		return result, ctx.Err()
	}
	validation, valErr := Validate(stateResult.serviceUnits, stateResult.serviceUnitsErr, SystemStateOutcome{
		// A Windows files-only recovery never set out to apply the
		// snapshot's system state (CodeSystemStateRequiresRebuild says so),
		// so validation does not hold it to it.
		Expected:      cfg.ExpectSystemState && !stateResult.requiresRebuild,
		ManifestFound: stateResult.manifestFound,
		Applied:       stateResult.applied,
	})
	if valErr != nil {
		result.Warnings = append(result.Warnings, fmt.Sprintf("validation error: %s", valErr.Error()))
	} else {
		result.Validated = validation.Passed
		if !validation.Passed {
			result.Warnings = append(result.Warnings, validation.Failures...)
		}
	}

	// 5. Determine final status.
	//
	// stateBlocksCompletion is true whenever a system-state manifest was
	// actually found (stateResult.manifestFound) but the state was not
	// fully/successfully applied (stateResult.applied is false) — covering
	// both a required-step violation / download failure (stateErr != nil,
	// already excluded from "completed" by the first switch case below) and
	// the checksum/size verification failures folded into `applied` itself.
	// Before this fix, applySystemState could skip/fail state application
	// silently (err == nil, applied == false) and still let status land on
	// "completed" (D15/O10) purely because filesErr/stateErr were both nil.
	stateBlocksCompletion := stateResult.manifestFound && !stateResult.applied
	switch {
	case filesErr == nil && junctionErr == nil && stateErr == nil && !stateBlocksCompletion:
		result.Status = "completed"
	case result.FilesRestored > 0 || result.StateApplied:
		result.Status = "partial"
	default:
		result.Status = "failed"
	}

	// Backstop for the #5479 invariant: a run that did not reach
	// "completed" must always carry SOME terminal reason, or the server
	// persists a failed/partial restore with an empty error and the console
	// is back to showing bare "failed". Today this is unreachable by
	// construction — each of the three conditions that keeps the switch
	// above off "completed" (filesErr, stateErr, stateBlocksCompletion)
	// already set an error earlier — and it is kept deliberately so a
	// future phase that introduces a fourth way to miss "completed" cannot
	// silently reintroduce the empty-error bug. The invariant itself is
	// asserted by TestRunRecoveryContext_NotCompleted_NeverHasEmptyError.
	// Deliberately gated on status: a "completed" run
	// whose validation merely flagged something (e.g. a network probe that
	// cannot succeed on an isolated recovery network) keeps that in
	// Warnings and must NOT be presented as a failure reason.
	if result.Status != "completed" && result.Error == "" && valErr == nil && validation != nil && !validation.Passed && len(validation.Failures) > 0 {
		appendRecoveryError(result, fmt.Sprintf("post-restore validation failed: %s", validation.Failures[0]))
	}

	slog.Info("bmr: recovery complete",
		"status", result.Status,
		"filesRestored", result.FilesRestored,
		"failedFiles", result.FailedFiles,
		"junctionsRecorded", len(manifest.Junctions),
		"junctionsRecreated", junctionResult.restored,
		"junctionsSkipped", junctionResult.skipped,
		"bytesRestored", result.BytesRestored,
		"stateApplied", result.StateApplied,
		"validated", result.Validated,
	)

	return result, nil
}

// appendRecoveryError records a terminal failure reason on result. The
// FIRST reason wins the head of the string and later ones are appended
// after "; " rather than overwriting it, so a recovery that failed for
// several reasons keeps the earliest (most causal) one up front while
// still reporting the rest — RecoveryResult.Error is what the server
// persists onto the restore job and the console renders, so losing a
// reason here means the console can only say "failed" (#5479).
func appendRecoveryError(result *RecoveryResult, reason string) {
	if reason == "" {
		return
	}
	if result.Error == "" {
		result.Error = reason
		return
	}
	result.Error += "; " + reason
}

// snapshotManifest matches the backup.Snapshot structure for deserialization.
type snapshotManifest struct {
	ID    string         `json:"id"`
	Files []manifestFile `json:"files"`
	// Junctions mirrors backup.Snapshot.Junctions (#7325): NTFS junctions
	// captured as links, recreated by the junction pass (junctions.go,
	// #13338) after every file.
	Junctions []manifestJunction `json:"junctions,omitempty"`
	Size      int64              `json:"size"`
}

type manifestFile struct {
	SourcePath string `json:"sourcePath"`
	// OriginalPath is SourcePath reconstructed back through a VSS
	// shadow-copy rewrite — mirrors backup.SnapshotFile.OriginalPath (see
	// that field's doc comment). Empty except on a Windows run where VSS
	// was active and this file's root was rewritten. Must be preferred over
	// SourcePath everywhere a restore chooses a destination — see
	// restoreSourcePath (D8): before this field existed, BMR's manifestFile
	// silently dropped `originalPath` on decode (no matching struct field),
	// so every VSS-backed BMR recovery restored under the literal
	// \\?\GLOBALROOT\Device\HarddiskVolumeShadowCopyN\... shadow-device
	// path instead of the real location.
	OriginalPath string `json:"originalPath,omitempty"`
	BackupPath   string `json:"backupPath"`
	Size         int64  `json:"size"`
	// Checksum and Volatile mirror backup.SnapshotFile's identically-tagged
	// fields: the SHA-256 of the bytes stored at BackupPath, and whether the
	// source kept changing while it was uploaded. An attested recovery
	// requires Checksum and checks it exactly — Volatile never waives it,
	// since the digest is of the stored bytes (integrity.CheckStoredBytes).
	Checksum string `json:"checksum,omitempty"`
	Volatile bool   `json:"volatile,omitempty"`
	// Mode and ModTime mirror backup.SnapshotFile's identically-tagged
	// fields (agent/internal/backup/snapshot.go) — bmr's manifestFile is a
	// deliberately independent JSON-shaped mirror (see snapshotManifest's
	// doc comment), so it carries its own copies rather than importing
	// backup for two fields. Before these existed, restoreFiles silently
	// dropped `mode`/`modTime` on decode (no matching struct fields), so
	// every BMR-restored file landed with drifted permissions/mtimes (O20).
	Mode    uint32    `json:"mode,omitempty"`
	ModTime time.Time `json:"modTime"`
	// Kind, LinkTarget, ModeBits and Owner mirror backup.SnapshotFile's
	// identically-tagged W02 fields (agent/internal/backup/snapshot.go) —
	// same deliberately-independent-mirror rationale as OriginalPath/Mode/
	// ModTime above. Kind is "" for a regular file (content downloaded from
	// BackupPath) or "symlink"/"dir" for a content-less entry recreated
	// directly by restoreFiles instead of downloaded — see HasContent.
	Kind       string             `json:"kind,omitempty"`
	LinkTarget string             `json:"linkTarget,omitempty"`
	ModeBits   uint32             `json:"modeBits,omitempty"`
	Owner      *manifestFileOwner `json:"owner,omitempty"`
	// PathUsers mirrors backup.SnapshotFile.PathUsers: who besides the system
	// can exchange a symlink entry or a folder on the way to it.
	PathUsers *manifestPathUsers `json:"pathUsers,omitempty"`
	// WinAttrs mirrors backup.SnapshotFile.WinAttrs (#5407) — the preserved
	// Windows file attributes. Same deliberately-independent-mirror
	// rationale as the fields above; without it restoreFiles would silently
	// drop Hidden/System/Sparse on decode, exactly the way it once dropped
	// Mode/ModTime (O20).
	WinAttrs uint32 `json:"winAttrs,omitempty"`
	// Placeholder mirrors backup.SnapshotFile.Placeholder — same
	// deliberately-independent-mirror rationale as the fields above. True
	// only for a "dir" entry the walker force-recorded because the
	// directory matched an exclude pattern (#5493); see
	// restoreContentlessEntry's "dir" case for how it changes restore
	// behavior (review fix).
	Placeholder bool `json:"placeholder,omitempty"`
}

// manifestPathUsers mirrors backup.PathUsers, which defines it.
type manifestPathUsers struct {
	UIDs    []int `json:"uids,omitzero"`
	Unknown bool  `json:"unknown,omitempty"`
}

// manifestFileOwner mirrors backup.FileOwner.
type manifestFileOwner struct {
	UID int `json:"uid"`
	GID int `json:"gid"`
}

// HasContent reports whether file has an uploaded object at BackupPath —
// mirrors backup.SnapshotFile.HasContent.
func (file manifestFile) HasContent() bool { return file.Kind == "" }

// restoreSourcePath returns the path a BMR restore should re-root file
// under: file.OriginalPath when VSS rewrote SourcePath to a per-run
// shadow-copy device path, else file.SourcePath. Mirrors backup's
// (unexported) restoreSourcePath / journalEntryKey rule — bmr's
// manifestFile is a deliberately independent JSON-shaped mirror of
// backup.SnapshotFile (see snapshotManifest's doc comment above), so it
// carries its own copy of the same fallback rule rather than importing
// backup for one function.
func restoreSourcePath(file manifestFile) string {
	if file.OriginalPath != "" {
		return file.OriginalPath
	}
	return file.SourcePath
}

// downloadManifest returns the parsed manifest and its raw bytes' sha256
// (hex-encoded) — the hash is needed by the scope check (see scope.go,
// ApplyManifestScope) to verify the manifest we just read matches the one
// the server's file index was hydrated from.
//
// In attested mode the bytes must first match the attested manifest object
// (size and SHA-256) — nothing is parsed before that — and the scope check
// still compares the same digest with the file index afterwards. Without an
// attested expectation the download is exactly the one it has always been.
func downloadManifest(ctx context.Context, snapshotID string, provider providers.BackupProvider, e *integrity.Expectation) (*snapshotManifest, string, []string, error) {
	return readRecoveryManifest(ctx, snapshotID, provider, e, false)
}

func readRecoveryManifest(ctx context.Context, snapshotID string, provider providers.BackupProvider, e *integrity.Expectation, forScope bool) (*snapshotManifest, string, []string, error) {
	opts := manifestsource.Options{Key: path.Join(snapshotRootDir, snapshotID, snapshotManifestKey)}
	pattern, suffix := "bmr-manifest-*.json", ""
	if forScope {
		opts.Key = "snapshots/" + snapshotID + "/manifest.json"
		pattern, suffix = "bmr-scope-manifest-*.json", " for scope check"
	}

	// Keep the unchecked download and its stage-specific diagnostics. Once
	// Download succeeds, any local open/hash failure is a read error.
	stage := "manifest integrity check"
	if !e.Attested() {
		opts.FetchRoot = func(key, dir string) (string, string, error) {
			stage = "create temp file"
			tmp, err := os.CreateTemp(dir, pattern)
			if err != nil {
				return "", "", err
			}
			_ = tmp.Close()
			stage = "download manifest" + suffix
			if err := provider.Download(key, tmp.Name()); err != nil {
				_ = os.Remove(tmp.Name())
				return "", "", err
			}
			stage = "read manifest" + suffix
			return tmp.Name(), "", nil
		}
	}
	src, warnings, err := openRecoveryManifest(ctx, provider, snapshotID, e, opts)
	if err != nil {
		if providers.IsManifestDiskFull(err) || errors.Is(err, manifestsource.ErrInvalid) {
			return nil, "", nil, err
		}
		return nil, "", nil, fmt.Errorf("bmr: %s: %w", stage, err)
	}
	defer src.Close()
	var manifest snapshotManifest
	if err := manifestsource.Decode(src, &manifest, &manifest.Files); err != nil {
		if providers.IsManifestDiskFull(err) {
			return nil, "", nil, err
		}
		if src.Format == "single" {
			if _, ok := errors.AsType[*os.PathError](err); ok {
				return nil, "", nil, fmt.Errorf("bmr: %s: %w", stage, err)
			}
		}
		return nil, "", nil, fmt.Errorf("bmr: decode manifest%s: %w", suffix, err)
	}
	root, err := src.RootDigest()
	if err != nil {
		return nil, "", nil, fmt.Errorf("bmr: %s: %w", stage, err)
	}
	return &manifest, root.SHA256, warnings, nil
}

// OpenRecoveryManifest keeps the scope gate and rebuild preflight on the
// same attestation chain. The server's file index binds the stored root
// even when the files come from segments. The caller must close the source.
func OpenRecoveryManifest(ctx context.Context, provider providers.BackupProvider, snapshotID string, e *integrity.Expectation) (*manifestsource.ManifestSource, []string, error) {
	opts := manifestsource.Options{Key: path.Join(snapshotRootDir, snapshotID, snapshotManifestKey)}
	return openRecoveryManifest(ctx, provider, snapshotID, e, opts)
}

func openRecoveryManifest(ctx context.Context, provider providers.BackupProvider, snapshotID string, e *integrity.Expectation, opts manifestsource.Options) (*manifestsource.ManifestSource, []string, error) {
	var warnings []string
	if e.Attested() {
		opts.FetchRoot = func(key, dir string) (string, string, error) {
			file, w, err := integrity.DownloadVerifiedControlObject(ctx, provider, e, integrity.RoleManifest, key, dir)
			warnings = w
			if err == nil {
				obj, _ := e.Object(integrity.RoleManifest)
				return file, strings.ToLower(obj.SHA256), nil
			}
			return file, "", err
		}
	}
	opts.FetchPart = func(key, dst string, limit int64) error {
		return manifestsource.Download(ctx, provider, key, dst, limit)
	}
	src, err := manifestsource.OpenManifest(provider, snapshotID, opts)
	return src, warnings, err
}

// systemStateResult carries applySystemState's outcome. It replaced a
// 4-value naked return (applied bool, drivers int, warnings []string, err
// error) once tracking "was a manifest actually found" became necessary for
// the status-derivation fix (RunRecoveryContext step 5) — a plain bool
// return couldn't distinguish "no state existed" from "state existed but
// failed to verify/apply" without an extra parameter creeping into every
// call site.
type systemStateResult struct {
	// applied is true only when: the state manifest was downloaded, every
	// required-step gate passed, every artifact download+verification
	// succeeded (see verifyArtifactIntegrity), and the platform Restorer
	// returned nil. Before this fix, applied (then a naked `applied` return)
	// was set unconditionally to true right after a successful
	// RestoreSystemState call, with no regard for whether any artifacts
	// actually verified — including the degenerate case where every
	// artifact failed to download and RestoreSystemState ran against an
	// empty staging dir (D15/O10's "completed, stateApplied: false" was the
	// closest observed symptom of the sibling status bug this also feeds).
	applied bool
	drivers int
	// warnings accumulates non-fatal issues: unverified (checksum-less)
	// artifacts, non-required incomplete capture steps, driver injection
	// errors, and per-artifact download/verification failures.
	warnings []string
	// err is set only for FATAL conditions: a required capture step never
	// completed (manifest.RequiredSteps ∩ manifest.IncompleteSteps), the
	// bootstrap advertised system state that could not be found
	// (cfg.ExpectSystemState with a 404 on the manifest itself), or the
	// platform Restorer itself returned an error.
	err error
	// manifestFound is true once system-state/manifest.json was
	// successfully downloaded and decoded — independent of `applied` — so
	// RunRecoveryContext's status derivation can tell "state was never
	// captured for this snapshot" (fine, status unaffected) apart from
	// "state was captured but this run did not fully apply it" (must not
	// report status "completed"), regardless of whether ExpectSystemState
	// happened to be set.
	manifestFound bool
	// serviceUnits is the list of systemd unit names read from the staged
	// services/systemd.txt artifact (Linux only; nil on every other
	// platform or when that artifact wasn't staged), captured before the
	// staging dir is removed so validate.go's post-restore service probe
	// can check them. See enabledSystemdUnitsFromStaging (validate.go).
	serviceUnits []string
	// serviceUnitsErr is set when reading services/systemd.txt from
	// staging failed for a reason OTHER than the artifact simply not being
	// there (enabledSystemdUnitsFromStaging maps a not-exist error to
	// (nil, nil) — that's the ordinary "no services artifact" case, not a
	// failure). A non-nil value here must fail post-restore validation
	// outright (Validate, validate.go) rather than silently treating an
	// unreadable list the same as an empty one.
	serviceUnitsErr error
	// firstArtifactFailure is the first per-artifact failure message
	// recorded while staging system state (a rejected path, a failed
	// mkdir/symlink, a failed download, or a checksum/size verification
	// discard) — the same string that also lands in warnings. It exists so
	// RunRecoveryContext can promote the FIRST cause of a non-applied
	// state into a terminal RecoveryResult.Error, which is what the server
	// persists and the console shows; before this, the reason lived only
	// in warnings and the console could say nothing but "failed" (#5479).
	firstArtifactFailure string
	// requiresRebuild is set by deferWindowsSystemState: the snapshot
	// carries system state that this (Windows) recovery deliberately left
	// for a bare-metal rebuild.
	requiresRebuild bool
}

// resolveStagingArtifactPath validates artifact.Path — an untrusted,
// server-supplied manifest field, exactly like every other value in a
// downloaded manifest — and resolves it to a location strictly inside
// stagingDir, or returns an error naming why it was rejected. Called for
// EVERY artifact (symlink or regular) before any filesystem call
// (MkdirAll/Download/Symlink) ever touches the computed path. Three checks:
//
//  1. Reject an absolute path or one containing a ".." segment, BEFORE any
//     filesystem access. path.Clean alone is not a defense on its own — it
//     silently collapses "a/../../etc/passwd" rather than rejecting it — so
//     the escape must be detected explicitly on the cleaned result, never
//     "fixed" by re-rooting the string (which would hide the attack, not
//     reject it).
//  2. Reject if any ALREADY-STAGED ancestor directory component is itself a
//     symlink (ensureNoStagedSymlinkAncestor, via os.Lstat — never os.Stat,
//     which follows the very thing being checked for and would hide it). A
//     manifest can legitimately stage a symlink artifact (Path "etc/link",
//     LinkTarget "/some/real/path" — see systemstate.Artifact.LinkTarget's
//     doc comment) and then include a LATER artifact with Path
//     "etc/link/passwd": naively joining and MkdirAll/Download-ing through
//     "etc/link" would follow the symlink via ordinary Stat-following
//     filesystem calls and write that later artifact's content onto the
//     REAL filesystem location the symlink points at — entirely outside
//     stagingDir.
//  3. As defense in depth beyond this artifact loop's own symlinks, resolve
//     the deepest already-existing ancestor via filepath.EvalSymlinks and
//     confirm it's still inside stagingDir's own resolved form.
func resolveStagingArtifactPath(stagingDir, artifactPath string) (string, error) {
	cleaned := path.Clean(artifactPath)
	if path.IsAbs(cleaned) || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", fmt.Errorf("path %q is absolute or escapes the staging directory", artifactPath)
	}

	localPath := filepath.Join(stagingDir, filepath.FromSlash(cleaned))

	if err := ensureNoStagedSymlinkAncestor(stagingDir, localPath); err != nil {
		return "", err
	}

	resolvedStagingDir, err := filepath.EvalSymlinks(stagingDir)
	if err != nil {
		return "", fmt.Errorf("resolve staging directory: %w", err)
	}
	resolvedAncestor, err := filepath.EvalSymlinks(deepestExistingAncestor(localPath))
	if err != nil {
		return "", fmt.Errorf("resolve staging path: %w", err)
	}
	if resolvedAncestor != resolvedStagingDir && !strings.HasPrefix(resolvedAncestor, resolvedStagingDir+string(filepath.Separator)) {
		return "", fmt.Errorf("resolved path %q escapes the staging directory", artifactPath)
	}

	return localPath, nil
}

// ensureNoStagedSymlinkAncestor walks every already-existing ancestor
// directory between stagingDir and target — EXCLUSIVE of target's own final
// path segment, which legitimately may not exist yet (this artifact hasn't
// been written) — and rejects the path if any of them was staged as a
// symlink rather than a real directory. Stops (returns nil) at the first
// ancestor segment that doesn't exist yet: nothing has been staged that
// deep, so there is nothing further to walk through.
func ensureNoStagedSymlinkAncestor(stagingDir, target string) error {
	rel, err := filepath.Rel(stagingDir, target)
	if err != nil {
		return fmt.Errorf("resolve relative staging path: %w", err)
	}
	segments := strings.Split(filepath.ToSlash(rel), "/")
	current := stagingDir
	for _, seg := range segments[:len(segments)-1] {
		current = filepath.Join(current, seg)
		info, lstatErr := os.Lstat(current)
		if lstatErr != nil {
			if os.IsNotExist(lstatErr) {
				return nil
			}
			return fmt.Errorf("stat staged path %q: %w", current, lstatErr)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("path component %q was staged as a symlink by an earlier artifact — refusing to write beneath it", current)
		}
	}
	return nil
}

// deepestExistingAncestor walks up from p until it finds a path segment
// that actually exists on disk (stagingDir itself always does, so this
// always terminates), for filepath.EvalSymlinks — which errors on a path
// that doesn't exist yet.
func deepestExistingAncestor(p string) string {
	for {
		if _, err := os.Lstat(p); err == nil {
			return p
		}
		parent := filepath.Dir(p)
		if parent == p {
			return p
		}
		p = parent
	}
}

// deferWindowsSystemState is the system-state phase of a recovery on a
// Windows host: nothing is downloaded into staging and nothing is applied
// to the running system. It only works out whether the snapshot carries
// system state — the bootstrap says so, the attestation covers a state
// manifest, or one exists in storage — and if it does, marks the result so
// the operator is sent to a bare-metal rebuild, which applies it offline.
func deferWindowsSystemState(cfg RecoveryConfig, provider providers.BackupProvider) systemStateResult {
	_, attested := cfg.Integrity.Object(integrity.RoleSystemStateManifest)
	carriesState := cfg.ExpectSystemState || attested
	if !carriesState {
		_, probeErr := downloadToTemp(provider, systemStateManifestKey(cfg.SnapshotID))
		switch {
		case probeErr == nil:
			carriesState = true
		case errors.Is(probeErr, ErrRecoverySessionLost):
			return systemStateResult{err: fmt.Errorf("bmr: probe system state manifest: %w", probeErr)}
		case !errors.Is(probeErr, providers.ErrObjectNotFound):
			// Only a confirmed absence means "no
			// system state"; any other failure leaves it unknown.
			return systemStateResult{err: fmt.Errorf("bmr: probe system state manifest: %w", probeErr)}
		}
	}
	if !carriesState {
		return systemStateResult{warnings: []string{"no system state found in snapshot, skipping state restore"}}
	}
	slog.Info("bmr: system state left for a bare-metal rebuild on this Windows host", "snapshotId", cfg.SnapshotID)
	return systemStateResult{requiresRebuild: true, warnings: []string{systemStateRequiresRebuildWarning}}
}

func applySystemState(ctx context.Context, cfg RecoveryConfig, provider providers.BackupProvider) systemStateResult {
	// Download system state manifest from the snapshot. In attested mode
	// its bytes are checked against the attestation before any are parsed
	// (fetchSystemStateManifest); otherwise it is the plain download.
	data, manifestWarnings, dlErr, fatalErr := fetchSystemStateManifest(ctx, provider, cfg.SnapshotID, cfg.ExpectSystemState, cfg.Integrity)
	if fatalErr != nil {
		return systemStateResult{err: fatalErr}
	}
	if dlErr != nil {
		if errors.Is(dlErr, ErrRecoverySessionLost) {
			// Not "no state in this snapshot" — the helper can no longer
			// download anything (#5635).
			return systemStateResult{err: fmt.Errorf("bmr: download system state manifest: %w", dlErr)}
		}
		if !errors.Is(dlErr, providers.ErrObjectNotFound) {
			// Only a confirmed absence
			// (ErrObjectNotFound) means "no system state"; any other
			// failure leaves it unknown and fails the step.
			return systemStateResult{err: fmt.Errorf("bmr: download system state manifest: %w", dlErr)}
		}
		if cfg.ExpectSystemState {
			// The bootstrap said this snapshot has system state (see
			// hasSystemStateManifest, session.go) — a missing manifest here
			// is not "no state to restore", it's a broken/incomplete
			// snapshot. Fatal, not the soft warning below.
			return systemStateResult{
				err: fmt.Errorf("bmr: snapshot advertises system state but system-state/manifest.json is missing: %w", dlErr),
			}
		}
		slog.Info("bmr: no system state manifest found, skipping", "error", dlErr.Error())
		return systemStateResult{warnings: []string{"no system state found in snapshot, skipping state restore"}}
	}

	var stateManifest systemstate.SystemStateManifest
	if err := json.Unmarshal(data, &stateManifest); err != nil {
		return systemStateResult{err: fmt.Errorf("bmr: decode state manifest: %w", err)}
	}

	warnings := manifestWarnings

	// Required-step enforcement: independently re-derive the producer's own
	// gate (systemstate.missingRequired) instead of trusting that the
	// producer never published a manifest with a required-and-incomplete
	// step — a corrupted upload, a partial retry, or a future producer bug
	// should not silently pass here just because SOME manifest exists.
	if blocking := intersectStrings(stateManifest.RequiredSteps, stateManifest.IncompleteSteps); len(blocking) > 0 {
		return systemStateResult{
			manifestFound: true,
			err:           fmt.Errorf("bmr: required system-state steps incomplete: %s", strings.Join(blocking, ", ")),
		}
	}
	if nonRequired := subtractStrings(stateManifest.IncompleteSteps, stateManifest.RequiredSteps); len(nonRequired) > 0 {
		warnings = append(warnings, fmt.Sprintf("system state capture incomplete for non-required steps: %s", strings.Join(nonRequired, ", ")))
	}

	// A snapshot whose bootstrap advertised system state (ExpectSystemState)
	// but whose manifest decodes to zero artifacts is a contradiction, not a
	// legitimate empty capture — fail loud rather than silently reporting
	// StateApplied=true with nothing actually restored. When
	// ExpectSystemState is false (or unset), the vacuous-truth soft path
	// below is preserved: a manifest can legitimately have zero artifacts
	// (e.g. a capture that only recorded HardwareProfile).
	if cfg.ExpectSystemState && len(stateManifest.Artifacts) == 0 {
		return systemStateResult{
			manifestFound: true,
			err:           fmt.Errorf("bmr: system-state manifest has no artifacts"),
		}
	}

	// Download artifacts to staging directory.
	stagingDir, stagingErr := os.MkdirTemp("", "bmr-state-staging-*")
	if stagingErr != nil {
		return systemStateResult{manifestFound: true, warnings: warnings, err: fmt.Errorf("bmr: create staging dir: %w", stagingErr)}
	}
	defer os.RemoveAll(stagingDir)

	verificationFailed := false
	firstFailure := ""
	// recordFailure logs a per-artifact failure as a warning (unchanged
	// behaviour) AND remembers the first one so it can be promoted to a
	// terminal error by the caller (#5479).
	recordFailure := func(msg string) {
		warnings = append(warnings, msg)
		verificationFailed = true
		if firstFailure == "" {
			firstFailure = msg
		}
	}
	for _, artifact := range stateManifest.Artifacts {
		if ctx != nil && ctx.Err() != nil {
			units, unitsErr := enabledSystemdUnitsFromStaging(stagingDir)
			return systemStateResult{manifestFound: true, warnings: warnings, serviceUnits: units, serviceUnitsErr: unitsErr, firstArtifactFailure: firstFailure}
		}

		// artifact.Path (and, for a symlink artifact, LinkTarget) is
		// server-supplied manifest data — untrusted. resolveStagingArtifactPath
		// rejects path traversal / absolute paths and any path that would
		// resolve underneath a symlink an earlier artifact in this same
		// manifest staged, BEFORE any MkdirAll/Download/Symlink call ever
		// touches the filesystem with it.
		localPath, pathErr := resolveStagingArtifactPath(stagingDir, artifact.Path)
		if pathErr != nil {
			recordFailure(fmt.Sprintf("artifact %s rejected: %s", artifact.Name, pathErr.Error()))
			continue
		}
		if mkErr := os.MkdirAll(filepath.Dir(localPath), 0o750); mkErr != nil {
			recordFailure(fmt.Sprintf("failed to create dir for %s: %s", artifact.Name, mkErr.Error()))
			continue
		}

		if artifact.LinkTarget != "" {
			// Symlink artifact (systemstate.Artifact.LinkTarget's doc
			// comment): no bytes were uploaded for this one — the manifest
			// entry alone is enough to recreate the link. Never downloaded,
			// never checksum/size-verified (SizeBytes==0, Checksum=="" by
			// construction), and no metadata (Mode/UID/GID/ModTime) to
			// reapply — a symlink has no independent content or POSIX
			// metadata of its own worth restoring separately from the link
			// itself. LinkTarget's own value is NOT path-validated the way
			// artifact.Path is: it is legitimately an absolute path to a
			// real filesystem location outside staging (e.g.
			// /run/systemd/resolve/stub-resolv.conf) — that's the whole
			// point of restoring it as a symlink later. The danger this
			// function guards against is a LATER artifact resolving
			// underneath THIS symlink once staged (see
			// resolveStagingArtifactPath's doc comment), not this target
			// value itself.
			if rmErr := os.Remove(localPath); rmErr != nil && !os.IsNotExist(rmErr) {
				recordFailure(fmt.Sprintf("failed to clear existing path before creating symlink %s: %s", artifact.Name, rmErr.Error()))
				continue
			}
			if symErr := symlinkFile(artifact.LinkTarget, localPath); symErr != nil {
				recordFailure(fmt.Sprintf("failed to create symlink %s -> %s: %s", artifact.Name, artifact.LinkTarget, symErr.Error()))
				continue
			}
			continue
		}

		remoteKey := path.Join(snapshotRootDir, cfg.SnapshotID, systemStatePath, artifact.Path)
		if dlErr := provider.Download(remoteKey, localPath); dlErr != nil {
			recordFailure(fmt.Sprintf("failed to download %s: %s", artifact.Name, dlErr.Error()))
			// The provider may have written partial content before
			// failing — never let that reach the restorer as if it were a
			// complete, verified file.
			_ = os.Remove(localPath)
			if errors.Is(dlErr, ErrRecoverySessionLost) {
				// Every remaining artifact would fail the same way (#5635).
				break
			}
			continue
		}
		if verifyErr := checkStagedArtifact(localPath, artifact, cfg.Integrity); verifyErr != nil {
			recordFailure(fmt.Sprintf("artifact %s failed verification, discarding: %s", artifact.Name, verifyErr.Error()))
			_ = os.Remove(localPath)
			continue
		}
		if artifact.Checksum == "" {
			// Older manifest (schemaVersion 0) or a collection-time hashing
			// failure — accept it best-effort but flag it, per plan §2/B1c.
			warnings = append(warnings, fmt.Sprintf("artifact %s has no checksum (older manifest schema), unverified", artifact.Name))
		}
		warnings = append(warnings, applyArtifactMetadata(localPath, artifact)...)
	}

	// Capture the Linux enabled-services list from staging BEFORE it's
	// removed (the defer above fires when this function returns) — Validate
	// runs later, in RunRecoveryContext step 4, well after this staging dir
	// is gone.
	serviceUnits, serviceUnitsErr := enabledSystemdUnitsFromStaging(stagingDir)

	// An attested snapshot applies its system state whole or not at all: once
	// one artifact failed its integrity check, none of the others reach the
	// live system.
	if cfg.Integrity.Attested() && verificationFailed {
		return systemStateResult{
			manifestFound:        true,
			warnings:             warnings,
			err:                  fmt.Errorf("bmr: system state not applied: %s", firstFailure),
			serviceUnits:         serviceUnits,
			serviceUnitsErr:      serviceUnitsErr,
			firstArtifactFailure: firstFailure,
		}
	}

	// Apply system state via platform-specific restorer.
	restorer := newRestorerFunc()
	restoreErr := restorer.RestoreSystemState(stagingDir)
	warnings = append(warnings, restorerWarnings(restorer)...)
	if restoreErr != nil {
		return systemStateResult{
			manifestFound:        true,
			warnings:             warnings,
			err:                  fmt.Errorf("bmr: restore system state: %w", restoreErr),
			serviceUnits:         serviceUnits,
			serviceUnitsErr:      serviceUnitsErr,
			firstArtifactFailure: firstFailure,
		}
	}

	drivers := 0
	driverDir := filepath.Join(stagingDir, "drivers")
	if info, statErr := os.Stat(driverDir); statErr == nil && info.IsDir() {
		count, dErr := restorer.InjectDrivers(driverDir)
		if dErr != nil {
			warnings = append(warnings, fmt.Sprintf("driver injection errors: %s", dErr.Error()))
		}
		drivers = count
	}

	return systemStateResult{
		applied:              !verificationFailed,
		drivers:              drivers,
		warnings:             warnings,
		manifestFound:        true,
		serviceUnits:         serviceUnits,
		serviceUnitsErr:      serviceUnitsErr,
		firstArtifactFailure: firstFailure,
	}
}

// restorerWarnings returns the non-fatal notes a platform Restorer recorded
// while applying system state (the Linux restorer's skipped package list
// entries), for restorers that keep any.
func restorerWarnings(r Restorer) []string {
	if w, ok := r.(interface{ Warnings() []string }); ok {
		return w.Warnings()
	}
	return nil
}

// verifyArtifactIntegrity checks a downloaded system-state artifact against
// the manifest's recorded size and (when present) sha256 checksum. Size is
// always compared, INCLUDING when SizeBytes==0 (a manifest asserting the
// artifact is empty) — an unconditional `> 0` guard here would let a
// corrupted/truncated-the-other-way download of a nominally-empty artifact
// through unverified, since an empty artifact by definition also has no
// Checksum to catch it via the sha256 comparison below. A missing Checksum
// (older manifest schema, or a collection-time hashing failure) is NOT an
// error here — the caller logs an "unverified" warning for that case
// instead; only an actual size or checksum mismatch fails the artifact.
func verifyArtifactIntegrity(localPath string, artifact systemstate.Artifact) error {
	info, statErr := os.Stat(localPath)
	if statErr != nil {
		return fmt.Errorf("stat downloaded artifact: %w", statErr)
	}
	if info.Size() != artifact.SizeBytes {
		return fmt.Errorf("size mismatch: downloaded %d bytes, manifest says %d", info.Size(), artifact.SizeBytes)
	}
	if artifact.Checksum == "" {
		return nil
	}
	sum, err := sha256HexFile(localPath)
	if err != nil {
		return fmt.Errorf("compute checksum: %w", err)
	}
	if !strings.EqualFold(sum, artifact.Checksum) {
		return fmt.Errorf("checksum mismatch: downloaded %s, manifest says %s", sum, artifact.Checksum)
	}
	return nil
}

// applyArtifactMetadata reapplies a downloaded regular artifact's staged
// mode, ownership, and modification time to localPath — best effort,
// mirroring restoreFiles' post-download fidelity step (chmodFile/
// chtimesFile) for ordinary backed-up files: a failure here (most commonly
// EPERM chowning to a uid/gid this process doesn't have privilege for) is
// recorded as a warning, never folded into verificationFailed, since the
// artifact's BYTES already downloaded and verified fine — only the
// metadata reapply failed. Each field is applied only when non-zero (see
// systemstate.Artifact's Mode/UID/GID/ModTime doc comments: zero means
// "unavailable at collection time or artifact predates this field", not
// "explicitly zero"). Never called for a symlink artifact — see the
// LinkTarget branch in applySystemState's artifact loop, which never
// reaches this function.
func applyArtifactMetadata(localPath string, artifact systemstate.Artifact) []string {
	var warnings []string
	// Ownership MUST be reapplied BEFORE mode: on Linux, chown(2)/lchown(2)
	// clears a file's setuid/setgid bits as a kernel-enforced anti-privilege-
	// escalation measure whenever the owner or group actually changes.
	// Reversing this order would silently drop a setuid/setgid bit this
	// same call just (re)applied via chmod moments earlier.
	if artifact.UID != 0 || artifact.GID != 0 {
		if err := lchownFile(localPath, artifact.UID, artifact.GID); err != nil {
			warnings = append(warnings, fmt.Sprintf("could not reapply ownership %d:%d to %s: %s", artifact.UID, artifact.GID, artifact.Name, err.Error()))
		}
	}
	if artifact.Mode != 0 {
		if err := chmodFile(localPath, fileModeFromArtifactMode(artifact.Mode)); err != nil {
			warnings = append(warnings, fmt.Sprintf("could not reapply mode %04o to %s: %s", artifact.Mode, artifact.Name, err.Error()))
		}
	}
	if !artifact.ModTime.IsZero() {
		if err := chtimesFile(localPath, artifact.ModTime, artifact.ModTime); err != nil {
			warnings = append(warnings, fmt.Sprintf("could not reapply mtime to %s: %s", artifact.Name, err.Error()))
		}
	}
	return warnings
}

// fileModeFromArtifactMode inverts systemstate.modeFromInfo: it converts
// Artifact.Mode's traditional POSIX st_mode & 07777 encoding (permission
// bits OR'd with setuid/setgid/sticky at their traditional octal positions
// 04000/02000/01000) back into a Go os.FileMode with the corresponding
// os.ModeSetuid/os.ModeSetgid/os.ModeSticky bits set — those live at
// entirely different bit positions in Go's FileMode than in the raw octal
// encoding, so a bare cast would silently drop them. Only os.Chmod (via
// chmodFile) needs this; a raw permission-only cast would restore the file
// world-writable-safe but silently lose a legitimately staged setuid/setgid
// bit (e.g. /usr/bin/sudo, ping) on every BMR restore.
func fileModeFromArtifactMode(raw uint32) os.FileMode {
	fm := os.FileMode(raw & 0o777)
	if raw&0o4000 != 0 {
		fm |= os.ModeSetuid
	}
	if raw&0o2000 != 0 {
		fm |= os.ModeSetgid
	}
	if raw&0o1000 != 0 {
		fm |= os.ModeSticky
	}
	return fm
}

func sha256HexFile(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	// Read-only handle: nothing buffered to lose, so a Close failure here
	// (already-closed fd, or a similarly benign race) is not worth
	// propagating — discard explicitly rather than leaving it unchecked
	// (mirrors systemstate.sha256File's identical seam).
	defer func() { _ = f.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// intersectStrings returns the elements common to both a and b (order
// follows a), used by the required-step gate above.
func intersectStrings(a, b []string) []string {
	set := make(map[string]bool, len(b))
	for _, s := range b {
		set[s] = true
	}
	var out []string
	for _, s := range a {
		if set[s] {
			out = append(out, s)
		}
	}
	return out
}

// subtractStrings returns the elements of a not present in b (order follows
// a), used to separate "incomplete but not required" steps from the
// required-step gate above.
func subtractStrings(a, b []string) []string {
	set := make(map[string]bool, len(b))
	for _, s := range b {
		set[s] = true
	}
	var out []string
	for _, s := range a {
		if !set[s] {
			out = append(out, s)
		}
	}
	return out
}

// restoreFiles restores every manifest entry to the destination plan gives
// it (see target_paths.go); a nil plan restores each to its original path.
func restoreFiles(
	ctx context.Context,
	manifest *snapshotManifest,
	plan *targetPathPlan,
	links *recoveryLinks,
	cfg RecoveryConfig,
	provider providers.BackupProvider,
) (filesRestored int, bytesRestored int64, warnings []string, failedFiles int, err error) {
	// consecutiveFailures tracks the current run of back-to-back per-file
	// download/write failures for the circuit breaker below. Any
	// successful file restore resets it to zero.
	consecutiveFailures := 0

	// addFailure records a per-file failure. It always increments
	// failedFiles (the true count, reported via RecoveryResult.FailedFiles)
	// and consecutiveFailures (the circuit breaker's counter), but stops
	// appending individual warning strings once maxRecoveryWarnings is
	// reached — see the const's doc comment (D14).
	addFailure := func(format string, args ...any) {
		failedFiles++
		consecutiveFailures++
		if len(warnings) < maxRecoveryWarnings {
			warnings = append(warnings, fmt.Sprintf(format, args...))
		}
	}

	// addRefusal records an entry that failed for a local reason: a place
	// that may not or cannot be written. It counts as a failed file, but the
	// circuit breaker is for a server that no longer answers, or a full disk.
	addRefusal := func(format string, args ...any) {
		inARow := consecutiveFailures
		addFailure(format, args...)
		consecutiveFailures = inARow
	}
	// addLocalFailure records why nothing could be created for an entry, and
	// reports whether the recovery stops: a full disk will not take the rest.
	addLocalFailure := func(err error, format string, args ...any) (stop bool) {
		if !extsort.IsFull(err) {
			addRefusal(format, args...)
			return false
		}
		addFailure(format, args...)
		return consecutiveFailures >= maxConsecutiveDownloadFailures
	}

	// addFidelityFailure records a post-restore metadata (chmod/chtimes)
	// failure. Unlike addFailure, it does NOT increment failedFiles or
	// consecutiveFailures: the file's bytes were already downloaded and
	// verified successfully, only the permission/mtime reapply failed, so
	// this is neither a restore failure nor grounds to trip the circuit
	// breaker. It still shares the same maxRecoveryWarnings cap on
	// individual warning strings (D14) — a systematic chmod/chtimes failure
	// (e.g. a read-only restore target) must not blow past the API's
	// warnings size limit any more than a wave of download failures may.
	fidelityFailures := 0
	addFidelityFailure := func(format string, args ...any) {
		fidelityFailures++
		if len(warnings) < maxRecoveryWarnings {
			warnings = append(warnings, fmt.Sprintf(format, args...))
		}
	}

	attested := cfg.Integrity.Attested()
	stager := newAttestedStager(provider, cfg.Integrity)
	places := newSharedPlaces(links)
	restored := func(file manifestFile, targetPath string, mapped bool) {
		links.restored(file, targetPath)
		if !mapped {
			places.restored(&file, targetPath)
		}
	}

	breakerTripped := false
	var sessionLostErr error
	for file := range links.entries(manifest.Files) {
		if ctx != nil && ctx.Err() != nil {
			if filesRestored > 0 {
				return filesRestored, bytesRestored, warnings, failedFiles, nil
			}
			return filesRestored, bytesRestored, warnings, failedFiles, ctx.Err()
		}
		// TargetPaths overrides are keyed by the ORIGINAL path (see
		// RecoveryConfig.TargetPaths's doc comment: "original -> target
		// path overrides") — under VSS, file.SourcePath is a per-run
		// shadow-copy device path a caller would never know to key an
		// override by (D8). An exact source wins; otherwise the longest
		// folder source above the entry places it under that folder's
		// target (#12650, target_paths.go).
		origPath := restoreSourcePath(file)
		dest, resolveErr := plan.resolve(origPath)
		if resolveErr != nil {
			addRefusal("restore refused for %s: %s", origPath, resolveErr.Error())
			continue
		}
		targetPath := dest.path
		overridden := dest.mapped

		// On Windows a component carrying a stream separator or ending in a
		// dot or space is not the file it names (an alternate data stream,
		// or a name Win32 silently shortens): refuse it before any write.
		if recoverHostGOOS == "windows" {
			if err := windowsRestorePathError(targetPath); err != nil {
				addRefusal("restore refused for %s: %s", origPath, err.Error())
				continue
			}
		}

		// A RESUMED restore must never write THROUGH an ancestor a
		// previous (possibly interrupted) run already recreated as a
		// symlink — see ensureNoSymlinkAncestor's doc comment (review
		// finding, PR #5520). Gated on overridden: this guard needs a
		// caller-established trusted staging root to walk from (see
		// symlinkAncestorBase), which only exists when cfg.TargetPaths
		// redirects this file. Ordinary in-place restore (no override)
		// writes back to the file's own live original path, whose real
		// ancestors legitimately include OS-level symlinks having nothing
		// to do with this restore (e.g. /var -> private/var on macOS,
		// /var/run -> /run on many Linux distros) — walking those from "/"
		// would refuse every single in-place restore on such a system.
		//
		// A folder mapping (#12650) names the trusted root itself: the
		// mapping's target directory, whatever its shape — so the guard
		// walks from there rather than from symlinkAncestorBase, which
		// derives a root only when the target ends in the original's own
		// relative path. On top of that, a mapped entry is refused when it
		// would land at or below a symlink entry this same manifest maps
		// (one this run, or an interrupted earlier run, recreates), and a
		// folder-mapped entry that is not itself a link is never written
		// through a link already at its destination.
		if overridden {
			// A folder mapping's target must still be a real directory
			// when this entry is written beneath it (planTargetPaths
			// checked it before the first write; this catches one that
			// changed since).
			if ft, ok := plan.requiredDirectory(dest, file.Kind); ok {
				if err := checkFolderTarget(ft.target, ft.source, os.Lstat); err != nil {
					addRefusal("refusing to write %s: %s", targetPath, err.Error())
					continue
				}
			}
			if err := checkAncestors(dest, origPath); err != nil {
				addRefusal("%s", err.Error())
				continue
			}
			if link, through := plan.throughPlannedLink(targetPath, file.Kind == "symlink"); through {
				addRefusal("refusing to write %s: %s is a symlink or junction restored by this recovery", targetPath, link)
				continue
			}
			if dest.folderRoot != "" && file.Kind != "symlink" {
				if info, lerr := os.Lstat(targetPath); lerr == nil && info.Mode()&os.ModeSymlink != 0 {
					addRefusal("refusing to write %s: it is a symlink", targetPath)
					continue
				}
			}
		}

		if link, wrong := links.wrongLink(targetPath, file.Kind, overridden); wrong {
			addRefusal("refusing to write %s: %s is a link that leads to another place than the backed-up one", targetPath, link)
			continue
		}

		if why := links.blocked(targetPath, overridden); why != "" {
			addRefusal("refusing to write %s: %s", targetPath, why)
			continue
		}

		// W02: a content-less entry (symlink/directory) is recreated
		// directly — never downloaded, since its BackupPath is empty (see
		// manifestFile.HasContent's doc comment and restoreContentlessEntry
		// below).
		if !file.HasContent() {
			made := ""
			if file.Kind == "dir" {
				made = links.firstMissing(targetPath)
			}
			err := restoreContentlessEntry(targetPath, file)
			links.noteMade(made)
			if err != nil {
				if addLocalFailure(err, "recreate failed for %s: %s", origPath, err.Error()) {
					breakerTripped = true
					break
				}
				continue
			}
			consecutiveFailures = 0
			links.restored(file, targetPath)
			filesRestored++
			continue
		}

		dir := filepath.Dir(targetPath)
		if mkErr := links.mkdirAll(dir); mkErr != nil {
			if addLocalFailure(mkErr, "mkdir failed for %s: %s", dir, mkErr.Error()) {
				breakerTripped = true
				break
			}
			continue
		}

		links.makeRoom(targetPath, overridden)
		info, statErr := os.Lstat(targetPath)
		if statErr == nil && info.IsDir() {
			addRefusal("restore failed for %s: a folder stands at %s", origPath, targetPath)
			continue
		}
		replacesLink := links.replacesLink(targetPath)
		noteReplacedLink := func() {
			if replacesLink && len(warnings) < maxRecoveryWarnings {
				warnings = append(warnings, fmt.Sprintf("%s was a link. It is now the file from the backup, and the place it led to was not changed", targetPath))
			}
		}
		if attested {
			// Attested: stage beside the target in a private file this
			// helper creates, check the staged bytes exactly against the
			// (attested) manifest entry, give it the target's ownership and
			// permissions, and only then rename onto targetPath — a file
			// that fails is never installed (see attestedStager).
			stageWarnings, stageFidelity, stageErr := stager.restore(ctx, file, targetPath)
			for _, w := range stageWarnings {
				if len(warnings) < maxRecoveryWarnings {
					warnings = append(warnings, w)
				}
			}
			if stageErr != nil {
				addFailure := addFailure
				if isLocalFailure(stageErr, targetPath) {
					addFailure = addRefusal
				}
				if code := integrity.FailureCode(stageErr); code != "" {
					addFailure("restore failed for %s: %s (%s)", origPath, stageErr.Error(), code)
				} else {
					addFailure("restore failed for %s: %s", origPath, stageErr.Error())
				}
				if errors.Is(stageErr, ErrRecoverySessionLost) {
					sessionLostErr = stageErr
					break
				}
				if consecutiveFailures >= maxConsecutiveDownloadFailures {
					breakerTripped = true
					break
				}
				continue
			}
			consecutiveFailures = 0
			for _, msg := range append(stageFidelity, applyPublishedAttributes(targetPath, file)...) {
				addFidelityFailure("%s for %s", msg, origPath)
			}
			if ctx != nil && ctx.Err() != nil {
				return filesRestored, bytesRestored, warnings, failedFiles, nil
			}
			noteReplacedLink()
			restored(file, targetPath, overridden)
			filesRestored++
			bytesRestored += file.Size
			continue
		}

		var dlErr error
		var written os.FileInfo
		if statErr == nil && info.Mode()&os.ModeSymlink != 0 {
			var fidelity []string
			written, fidelity, dlErr = stager.replaceLink(file, targetPath)
			for _, msg := range fidelity {
				addFidelityFailure("%s for %s", msg, origPath)
			}
		} else {
			written, dlErr = downloadTo(provider, file.BackupPath, targetPath)
		}
		if dlErr != nil && !errors.Is(dlErr, ErrRecoverySessionLost) {
			// D19b: a destination that already exists with the owner-write
			// bit cleared (the Windows ReadOnly attribute, or a backup
			// app config file being restored in place) makes the
			// provider's destination-file creation fail. The actual
			// os.Create/os.OpenFile call lives deep inside whichever
			// providers.BackupProvider is in use (the HTTP
			// recoveryDownloadProvider in production,
			// providers.LocalProvider in tests) and this package must not
			// edit either, so — mirroring restore.go's D19
			// moveFile/copyAndDelete clearReadOnly retry — clear the bit
			// here and retry the whole download once.
			if restored, clearErr := clearReadOnly(targetPath); clearErr == nil && restored {
				slog.Debug("bmr: cleared read-only attribute on restore target before retrying download", "target", targetPath)
				written, dlErr = downloadTo(provider, file.BackupPath, targetPath)
			}
		}
		if dlErr != nil {
			addFailure := addFailure
			if isLocalFailure(dlErr, targetPath) {
				addFailure = addRefusal
			}
			addFailure("restore failed for %s: %s", origPath, dlErr.Error())
			if errors.Is(dlErr, ErrRecoverySessionLost) {
				// Run-level (#5635): every remaining file would fail the
				// same way, so stop now rather than after
				// maxConsecutiveDownloadFailures per-file warnings.
				sessionLostErr = dlErr
				break
			}
			if consecutiveFailures >= maxConsecutiveDownloadFailures {
				breakerTripped = true
				break
			}
			continue
		}
		consecutiveFailures = 0
		if ctx != nil && ctx.Err() != nil {
			return filesRestored, bytesRestored, warnings, failedFiles, nil
		}

		if err := applyRestoredFileMetadata(targetPath, origPath, file, written, addFidelityFailure); err != nil {
			addRefusal("restore failed for %s: %s", origPath, err.Error())
			continue
		}
		noteReplacedLink()
		restored(file, targetPath, overridden)

		filesRestored++
		bytesRestored += file.Size
	}

	warnings = append(warnings, places.notes(manifest.Files, plan)...)
	expected := links.expected(len(manifest.Files))
	if sessionLostErr != nil {
		skipped := expected - filesRestored - failedFiles
		if len(warnings) < maxRecoveryWarnings {
			warnings = append(warnings, fmt.Sprintf(
				"aborting: recovery download session lost; %d files not attempted; %s", skipped, recoverySessionLostResumeHint))
		}
	}

	if breakerTripped {
		skipped := expected - filesRestored - failedFiles
		if len(warnings) < maxRecoveryWarnings {
			warnings = append(warnings, fmt.Sprintf(
				"aborting after %d consecutive file failures; %d files not attempted",
				maxConsecutiveDownloadFailures, skipped))
		}
	}

	if failedFiles > maxRecoveryWarnings {
		warnings = append(warnings,
			fmt.Sprintf("... and %d more file restore failures", failedFiles-maxRecoveryWarnings))
	}
	if fidelityFailures > maxRecoveryWarnings {
		warnings = append(warnings,
			fmt.Sprintf("... and %d more metadata failures", fidelityFailures-maxRecoveryWarnings))
	}

	if sessionLostErr != nil {
		return filesRestored, bytesRestored, warnings, failedFiles,
			fmt.Errorf("bmr: aborted file restore (%d of %d files restored; %s): %w",
				filesRestored, expected, recoverySessionLostResumeHint, sessionLostErr)
	}
	if breakerTripped {
		return filesRestored, bytesRestored, warnings, failedFiles,
			fmt.Errorf("bmr: aborted after %d consecutive file failures (%d of %d files restored)",
				maxConsecutiveDownloadFailures, filesRestored, expected)
	}

	if filesRestored == 0 && expected > 0 {
		return 0, 0, warnings, failedFiles, fmt.Errorf("bmr: all %d files failed to restore", expected)
	}
	if filesRestored < expected {
		return filesRestored, bytesRestored, warnings, failedFiles,
			fmt.Errorf("bmr: %d of %d files failed to restore", expected-filesRestored, expected)
	}
	return filesRestored, bytesRestored, warnings, failedFiles, nil
}

// isLocalFailure reports whether err says that the file at targetPath, or its
// staging file, could not be opened or put in place: a file in use or a
// missing permission, not a server that no longer answers, nor a full disk.
func isLocalFailure(err error, targetPath string) bool {
	if extsort.IsFull(err) {
		return false
	}
	if pathErr, ok := errors.AsType[*os.PathError](err); ok && (pathErr.Op == "open" || pathErr.Op == "create" || pathErr.Op == "truncate") {
		return pathErr.Path == targetPath ||
			filepath.Dir(pathErr.Path) == filepath.Dir(targetPath) && strings.HasPrefix(filepath.Base(pathErr.Path), integrity.StagingPrefix)
	}
	linkErr, ok := errors.AsType[*os.LinkError](err)
	return ok && linkErr.New == targetPath
}

// applyRestoredFileMetadata reapplies the manifest's captured mode + mtime
// and Windows attributes to a restored file, best-effort — exactly like
// restore.go's post-restore fidelity step. A chmod/chtimes failure must not
// fail an otherwise-good restore, but IS surfaced (addFidelityFailure) so
// the caller knows fidelity was partial. Mode==0 / a zero ModTime means
// "unknown" (pre-fidelity manifest) → leave the OS default (O20).
//
// They go to the file that was written (written, if known). An error means
// that something else stands at targetPath now.
func applyRestoredFileMetadata(targetPath, origPath string, file manifestFile, written os.FileInfo, addFidelityFailure func(format string, args ...any)) error {
	if file.Mode == 0 && file.ModTime.IsZero() && file.WinAttrs == 0 {
		return nil
	}
	f, err := pinRestored(targetPath, written)
	if errors.Is(err, errTargetReplaced) {
		return err
	} else if err != nil {
		addFidelityFailure("could not reapply mode and times to %s: %s", origPath, err.Error())
		return nil
	}
	defer func() { _ = f.Close() }() // Read-only.
	if file.Mode != 0 {
		if chmodErr := chmodRestored(f, targetPath, os.FileMode(file.Mode).Perm()); chmodErr != nil {
			addFidelityFailure("could not reapply mode %o to %s: %s", os.FileMode(file.Mode).Perm(), origPath, chmodErr.Error())
			slog.Warn("bmr: failed to reapply file mode on restore",
				"target", targetPath, "mode", file.Mode, "error", chmodErr.Error())
		}
	}
	if !file.ModTime.IsZero() {
		if chtimesErr := chtimesRestored(f, targetPath, file.ModTime); chtimesErr != nil {
			addFidelityFailure("could not reapply mtime to %s: %s", origPath, chtimesErr.Error())
			slog.Warn("bmr: failed to reapply mtime on restore",
				"target", targetPath, "error", chtimesErr.Error())
		}
	}
	// Windows attributes last (#5407): FILE_ATTRIBUTE_READONLY would make
	// the chmod/chtimes above fail, so they have to have run already.
	// WinAttrs==0 (non-Windows backup, or a pre-#5407 manifest) is a
	// no-op, keeping every existing BMR restore byte-identical.
	if winErr := applyWinAttrsFile(targetPath, file.WinAttrs); winErr != nil {
		addFidelityFailure("could not reapply windows attributes to %s: %s", origPath, winErr.Error())
		slog.Warn("bmr: failed to reapply windows file attributes on restore",
			"target", targetPath, "winAttrs", file.WinAttrs, "error", winErr.Error())
	}
	return nil
}

// downloadTo downloads an object to targetPath. written is the file it went
// to, nil if the provider does not tell.
func downloadTo(provider providers.BackupProvider, backupPath, targetPath string) (written os.FileInfo, err error) {
	if p, ok := provider.(interface {
		downloadFile(remotePath, localPath string) (os.FileInfo, error)
	}); ok {
		return p.downloadFile(backupPath, targetPath)
	}
	return nil, provider.Download(backupPath, targetPath)
}

// ensureNoSymlinkAncestor walks every path component strictly below base up
// to filepath.Dir(target), lstat'ing each one, and refuses if any component
// is a symlink. bmr's local copy of backup.EnsureNoSymlinkAncestor
// (agent/internal/backup/restore.go) — see that function's doc comment for
// the full rationale (a resumed restore must never write THROUGH a symlink
// an earlier pass, or a prior interrupted run, planted under the restore
// root; review finding, PR #5520). Kept local for the same
// deliberately-independent-mirror reason as restoreContentlessEntry below.
func ensureNoSymlinkAncestor(base, target string) error {
	return ensureNoLinkAncestor(base, target, false)
}

// ensureNoLinkAncestor is ensureNoSymlinkAncestor; with realDirs it also
// refuses any existing component that is not a real directory (on Windows,
// os.Lstat reports a junction as irregular, not as a directory or symlink).
func ensureNoLinkAncestor(base, target string, realDirs bool) error {
	if base == "" {
		// symlinkAncestorBase returns "" when it has nothing safe to
		// derive a trusted root from — explicitly a no-op, not "walk from
		// the filesystem root" (see its doc comment for why that would be
		// unsafe here).
		return nil
	}
	cleanBase := filepath.Clean(base)
	dir := filepath.Clean(filepath.Dir(target))
	rel, err := filepath.Rel(cleanBase, dir)
	if err != nil {
		return nil
	}
	if rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return nil
	}
	cur := cleanBase
	for _, part := range strings.Split(filepath.ToSlash(rel), "/") {
		if part == "" || part == "." {
			continue
		}
		cur = filepath.Join(cur, part)
		info, statErr := os.Lstat(cur)
		if statErr != nil {
			return nil
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("refusing to write %s: ancestor %s is a symlink", target, cur)
		}
		if realDirs && !info.IsDir() {
			return fmt.Errorf("refusing to write %s: ancestor %s is not a directory", target, cur)
		}
	}
	return nil
}

// symlinkAncestorBase derives the trusted root ensureNoSymlinkAncestor
// should walk from, for one overridden file being restored by
// restoreFiles. Callers must only invoke this (and the ancestor guard it
// feeds) when cfg.TargetPaths actually redirects this file — see the call
// site's doc comment for why: bmr's restoreFiles has no single fixed
// restore root the way backup.RestoreFromSnapshotContext's TargetPath is
// (with no override it writes IN PLACE to the file's own live original
// path, whose real ancestors legitimately include OS-level symlinks that
// predate this restore entirely), so there is no safe base to derive or
// walk from in that case.
//
// RecoveryConfig.TargetPaths overrides are a per-file map, not one shared
// directory, but when origPath's override was built the way every real
// caller builds one — some staging root joined with the file's own
// original relative path (e.g. the bare-metal rebuild engine staging a
// snapshot under one directory before applying it) — that root is
// recovered here by stripping origPath's own relative structure off the
// override's tail, giving exactly the shared, trusted root the ancestor
// guard must walk from. Falls back to the filesystem root ("/") only when
// the override doesn't follow that shape (nothing safe to derive) — the
// guard still runs, just from "/", which is the conservative direction:
// it may occasionally over-refuse an unusually-shaped override, never
// under-protect one.
func symlinkAncestorBase(origPath, targetPath string) string {
	rel := strings.TrimPrefix(filepath.ToSlash(origPath), "/")
	slashTarget := filepath.ToSlash(targetPath)
	if rel != "" && strings.HasSuffix(slashTarget, rel) {
		root := strings.TrimSuffix(slashTarget, rel)
		root = strings.TrimSuffix(root, "/")
		if root != "" {
			return filepath.FromSlash(root)
		}
	}
	// Nothing safe to derive — the override doesn't follow the
	// root+relpath shape. Returning "" (rather than falling back to the
	// real filesystem root) tells the caller to skip the ancestor guard
	// for this file: walking from "/" is NOT a safe conservative default
	// here the way it is in backup.RestoreFromSnapshotContext (whose
	// TargetPath is always a restore-dedicated directory) — common
	// top-level paths are legitimately symlinks with nothing to do with
	// this restore (confirmed: macOS's own /var -> private/var sits in the
	// ancestor chain of `os.TempDir()`/t.TempDir() itself), so walking from
	// "/" would refuse restores under perfectly ordinary temp/staging
	// directories, not just attacker-planted ones.
	return ""
}

// restoreContentlessEntry recreates a symlink or directory manifest entry at
// targetPath — bmr's version of backup.RestoreContentlessEntry
// (agent/internal/backup/restore.go), kept as a local implementation rather
// than importing package backup, for the same "deliberately independent
// mirror" reason manifestFile carries its own Kind/LinkTarget/ModeBits/Owner
// fields instead of embedding backup.SnapshotFile (see manifestFile's doc
// comment): package bmr has never otherwise depended on package backup, and
// nothing else here needs to change that. Ownership is never reapplied by
// this path (this restore mode — reinstall-then-recover — does not gate on
// running as root the way the bare-metal rebuild engine's file restore
// does); mode bits are applied best-effort via the same chmodFile seam the
// regular-file path above uses, with setuid stripped for directories (a
// directory legitimately setuid is vanishingly rare and this path never
// confirms root, so it errs conservative).
func restoreContentlessEntry(targetPath string, file manifestFile) error {
	switch file.Kind {
	case "symlink":
		return recreateSymlink(file.LinkTarget, targetPath)
	case "dir":
		// Placeholder (review fix, #5493): mirrors backup.RestoreContentlessEntry's
		// KindDir case (agent/internal/backup/restore.go) — an already-existing
		// directory is left untouched rather than re-chmod'd, so this reinstall-
		// then-recover path can't silently revert permissions a customer
		// tightened on a pattern-excluded directory (e.g. /tmp) since the backup.
		if file.Placeholder {
			if info, statErr := os.Lstat(targetPath); statErr == nil && info.IsDir() {
				return nil
			}
		}
		if mkErr := mkdirAllFn(targetPath, 0o750); mkErr != nil {
			return mkErr
		}
		f, err := openNoLink(targetPath, os.O_RDONLY|noBlock)
		if errors.Is(err, errTargetReplaced) {
			return nil // The folder behind a link keeps its mode.
		}
		// A folder in use, or without the right to read it, does not open.
		// Its mode is set by name.
		chmod := func(mode os.FileMode) error { return chmodFile(targetPath, mode) }
		if err == nil {
			defer func() { _ = f.Close() }() // Read-only.
			chmod = func(mode os.FileMode) error { return chmodRestored(f, targetPath, mode) }
		}
		if file.ModeBits != 0 {
			if err := chmod(os.FileMode(file.ModeBits) &^ os.ModeSetuid); err != nil {
				return err
			}
		}
		// Windows attributes last (#5407, review finding): a Hidden/System
		// directory must come back Hidden/System here too, and ReadOnly would
		// block the chmod above if it were applied first.
		return applyWinAttrsFile(targetPath, file.WinAttrs)
	default:
		return fmt.Errorf("entry %s has content; use the download path", restoreSourcePath(file))
	}
}

// recreateSymlink puts a symlink at targetPath, over another link, a file or
// an empty folder. One that is already right stays.
func recreateSymlink(linkTarget, targetPath string) error {
	if err := mkdirAllFn(filepath.Dir(targetPath), 0o750); err != nil {
		return err
	}
	if existing, err := os.Lstat(targetPath); err == nil {
		if existing.Mode()&os.ModeSymlink != 0 {
			if cur, err := os.Readlink(targetPath); err == nil && cur == filepath.FromSlash(linkTarget) { // As os.Symlink writes it.
				return nil // already correct (resume / idempotent replay)
			}
		}
		if err := os.Remove(targetPath); err != nil {
			return err
		}
	}
	return symlinkFile(linkTarget, targetPath)
}

// clearReadOnly clears the owner-write bit on dst so a subsequent
// destination-file creation can succeed (D19b). This is a local copy of
// restore.go's clearReadOnly: that one is unexported in package backup, and
// package backup does not import package bmr, so importing it here would
// not create a cycle — but it also wouldn't make the unexported helper
// reachable, hence the duplicate. On Windows, Go maps the
// FILE_ATTRIBUTE_READONLY attribute to exactly this bit (0o200), so this
// doubles as "clear the ReadOnly attribute" there. It never touches
// directories, never follows symlinks and changes only the file it looked at
// (pinRestored), and it is a no-op — not an error — when dst is already
// writable. restored reports whether it actually changed anything, so callers
// only retry (and only log) when a change was made.
func clearReadOnly(dst string) (restored bool, err error) {
	info, err := os.Lstat(dst)
	if err != nil {
		return false, err
	}
	if info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false, nil
	}
	perm := info.Mode().Perm()
	if perm&0o200 != 0 {
		return false, nil
	}
	_ = os.SameFile(info, info) // Windows reads the identity only when asked.
	f, err := pinRestored(dst, info)
	if err != nil {
		return false, err
	}
	defer func() { _ = f.Close() }() // Read-only.
	if err := chmodRestored(f, dst, perm|0o200); err != nil {
		return false, err
	}
	return true, nil
}

// windowsRestorePathError checks every component of a Windows restore path
// after its volume (`C:`, `\\?\C:`, `\\.\C:`) with
// securefs.ValidateWindowsComponents; the error carries invalid_windows_name.
func windowsRestorePathError(p string) error {
	rest := p
	for _, prefix := range []string{`\\?\`, `\\.\`} {
		if strings.HasPrefix(rest, prefix) {
			rest = rest[len(prefix):]
			break
		}
	}
	if len(rest) >= 2 && rest[1] == ':' && ((rest[0] >= 'A' && rest[0] <= 'Z') || (rest[0] >= 'a' && rest[0] <= 'z')) {
		rest = rest[2:]
	}
	return securefs.ValidateWindowsComponents(rest)
}
