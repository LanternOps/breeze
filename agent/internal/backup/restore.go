package backup

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/gob"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash/maphash"
	"io"
	"iter"
	"log/slog"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/manifestsource"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/securefs"
)

type restoreByteProgress struct{}

type restoreProgressReader struct {
	io.Reader
	phase  string
	report func(string, int64)
}

func (r restoreProgressReader) Read(b []byte) (int, error) {
	n, err := r.Reader.Read(b)
	if n > 0 {
		r.report(r.phase, int64(n))
	}
	return n, err
}

// io.Copy selects WriteTo before ReaderFrom. Keep the real staging file
// visible beneath CopyN's LimitedReader for kernel-assisted file copies.
func (r restoreProgressReader) WriteTo(dst io.Writer) (int64, error) {
	if r.phase != "installing" {
		return io.Copy(dst, struct{ io.Reader }{r})
	}
	var total int64
	for {
		n, err := io.CopyN(dst, r.Reader, 64<<20)
		if n > 0 {
			total += n
			r.report(r.phase, n)
		}
		if err == io.EOF {
			return total, nil
		}
		if err != nil {
			return total, err
		}
	}
}

func restoreReader(ctx context.Context, phase string) func(io.Reader) io.Reader {
	if ctx == nil {
		return nil
	}
	report, _ := ctx.Value(restoreByteProgress{}).(func(string, int64))
	if report == nil {
		return nil
	}
	return func(r io.Reader) io.Reader { return restoreProgressReader{r, phase, report} }
}

// RestoreConfig configures a restore operation.

type RestoreConfig struct {
	// SampleFailedFiles bounds the command response. Rebuild callers leave
	// this off because validation must see every failed path.
	SampleFailedFiles bool
	// OnProgress includes transfer and manifest activity. Only installed files
	// contribute to filesRestored and bytesRestored. bytesProcessed counts all I/O.
	OnProgress    func(phase string, current, total int64, message string, filesRestored int, bytesRestored, bytesProcessed int64)
	SnapshotID    string
	TargetPath    string   // where to restore files
	SelectedPaths []string // if non-empty, only restore files matching these prefixes
	WorkRoot      string   // privileged agent-data root for staging and default restores
	// Integrity is the integrity expectation delivered with the command; nil
	// when the server sent none (the earlier checks apply unchanged).
	Integrity *integrity.Expectation

	// SecurityDescriptorsAsCaptured applies every recorded Windows security
	// descriptor as captured, without checking that the machine running the
	// restore recognises the principals it names. Only for a whole-machine
	// rebuild, where the restored tree becomes the machine those accounts
	// belong to (the helper itself may be running in a recovery
	// environment that recognises none of them). Never set from a command
	// payload.
	SecurityDescriptorsAsCaptured bool

	// AllowOverwriteOriginals says the restore is meant to write every entry back over its
	// original: the target is the entries' own volume root (`C:\`, `/`) or
	// otherwise resolves onto the backed-up locations. Without it, a restore
	// to TargetPath whose destinations would land on any original is
	// refused before anything is written under the target (#12638; see
	// restore_overwrite_guard.go). Set from the backup_restore payload's
	// `allowOverwriteOriginals` and by the rebuild engines, which restore onto a volume
	// that may be the recovery environment's view of the original root.
	AllowOverwriteOriginals bool

	// JunctionTargetsAsCaptured recreates every junction (#7325) pointing
	// at its target exactly as recorded, never rewritten under TargetPath.
	// Only for a whole-machine rebuild: the restore writes through a
	// recovery-time drive letter or volume GUID path, but the junction must
	// resolve on the machine the rebuilt volume becomes. Never set from a
	// command payload — see junctionRestoreTarget.
	JunctionTargetsAsCaptured bool

	// EveryLinkRequired reports a link or junction as failed when content at
	// or below its path takes its place (restore_links.go), where a file
	// restore only notes it. Only for a whole-machine rebuild: without the
	// link (`/lib`, say) the machine may not boot. Never set from a command
	// payload.
	EveryLinkRequired bool
}

// RestoreResult tracks the outcome of a restore.
type RestoreResult struct {
	SnapshotID         string   `json:"snapshotId"`
	Status             string   `json:"status"` // completed, partial, failed
	FilesRestored      int      `json:"filesRestored"`
	BytesRestored      int64    `json:"bytesRestored"`
	FilesFailed        int      `json:"filesFailed"`
	FailedFiles        []string `json:"failedFiles,omitempty"`
	FailedFilesOmitted int      `json:"failedFilesOmitted,omitempty"`
	WarningsOmitted    int      `json:"warningsOmitted,omitempty"`
	// FilesNotAttempted counts the entries the run never reached because
	// its storage session ended (Code storage_session_lost): neither
	// restored nor failed. The resume state is kept, so running the same
	// restore again picks them up.
	FilesNotAttempted int `json:"filesNotAttempted,omitempty"`
	// FilesClashed counts the failed entries whose place in the target holds
	// another entry of the snapshot (restore_places.go). Restoring again to
	// the same target cannot help them.
	FilesClashed int      `json:"filesClashed,omitempty"`
	Warnings     []string `json:"warnings,omitempty"`
	StagingDir   string   `json:"stagingDir,omitempty"`
	// RestoredTo is the absolute folder the files were written under, each
	// keeping its full original path beneath it (#12736): the TargetPath as
	// given (the volume root for an in-place restore), or, with no
	// TargetPath, the helper's staging folder
	// (<work root>/restore-work/restored/<snapshot>), which is never the
	// original locations. Empty when the run reports no file restored
	// (refused, or stopped before its first file).
	RestoredTo string `json:"restoredTo,omitempty"`
	Error      string `json:"error,omitempty"`
	// Code is the stable code of the first integrity check that failed
	// (integrity_mismatch, missing_checksum, …), set only when the command
	// carried an integrity expectation, unless the run ended because its
	// storage session ended: then it is ResultCodeStorageSessionLost, which
	// takes precedence over (overwrites) any earlier integrity code. A file
	// that failed its integrity check is still listed in FailedFiles and
	// Warnings. The rebuild engine relies on this code to fail its restore
	// phase (rebuild.restoreInterrupted).
	Code string `json:"code,omitempty"`

	// SecurityDescriptorQuarantined counts the Windows entries whose recorded
	// security descriptor named principals the target does not recognise, so
	// they were restored with the restrictive quarantine descriptor (owner
	// Administrators; SYSTEM and Administrators only) instead; the paths are
	// sampled in SecurityDescriptorQuarantinedPaths.
	SecurityDescriptorQuarantined             int      `json:"securityDescriptorQuarantined,omitempty"`
	SecurityDescriptorQuarantinedPaths        []string `json:"securityDescriptorQuarantinedPaths,omitempty"`
	SecurityDescriptorQuarantinedPathsOmitted int      `json:"securityDescriptorQuarantinedPathsOmitted,omitempty"`
}

// ProgressFunc is called after each file is restored.
type ProgressFunc func(phase string, current, total int64, message string)

// RestoreFromSnapshot downloads files from a backup snapshot and restores them
// to the target path or original source paths.
func RestoreFromSnapshot(provider providers.BackupProvider, cfg RestoreConfig, progressFn ProgressFunc) (*RestoreResult, error) {
	return RestoreFromSnapshotContext(context.Background(), provider, cfg, progressFn)
}

// RestoreFromSnapshotContext downloads files from a backup snapshot and restores them
// to the target path or original source paths with cooperative cancellation.
func RestoreFromSnapshotContext(ctx context.Context, provider providers.BackupProvider, cfg RestoreConfig, progressFn ProgressFunc) (*RestoreResult, error) {
	return restoreFromSnapshot(ctx, provider, cfg, progressFn, securefs.StatFile)
}

func restoreFromSnapshot(ctx context.Context, provider providers.BackupProvider, cfg RestoreConfig, progressFn ProgressFunc, statPlaceholder func(string, string) (os.FileInfo, error)) (*RestoreResult, error) {
	if provider == nil {
		return nil, errors.New("backup provider is required")
	}
	if cfg.SnapshotID == "" {
		return nil, errors.New("snapshot ID is required")
	}
	if err := validateSnapshotID(cfg.SnapshotID); err != nil {
		return nil, err
	}
	// Without a target AND without a work root there is nowhere durable to put
	// the result: the work root would be an ephemeral MkdirTemp that this
	// function removes on return, and the default target lives inside it, so
	// the restore would delete exactly what it just wrote. Fail loudly instead.
	if cfg.TargetPath == "" && cfg.WorkRoot == "" {
		return nil, errors.New("restore requires a target path or a configured work root")
	}
	securefs.LogLegacyStagingTrees(slog.Warn)
	workRoot, ephemeralWorkRoot, err := prepareRestoreWorkRoot(cfg.WorkRoot)
	if err != nil {
		return nil, fmt.Errorf("prepare restore work root: %w", err)
	}
	if ephemeralWorkRoot {
		defer removeRestoreScratch(workRoot)
	}
	sweepRestoreScratch(workRoot)
	scratch, release, err := newRestoreScratch(workRoot)
	if err != nil {
		return nil, err
	}
	defer release()
	targetBase := cfg.TargetPath
	if targetBase == "" {
		targetBase = filepath.Join(workRoot, "restored", cfg.SnapshotID)
	}
	if !filepath.IsAbs(targetBase) {
		return nil, errors.New("restore target path must be absolute")
	}

	result := &RestoreResult{SnapshotID: cfg.SnapshotID}
	// Name where the files went whenever any were written, on every return
	// path below (completed, partial, cancelled, storage session lost):
	// without it a restore with no TargetPath reads as "completed" with
	// nothing saying the files are in the staging folder (#12736).
	defer func() {
		if result.FilesRestored > 0 {
			result.RestoredTo = targetBase
		}
	}()
	if ctx == nil {
		ctx = context.Background()
	}
	var activity func(string, string)
	if report := cfg.OnProgress; report != nil {
		// Download workers never inspect the coordinator's mutable result.
		var mu sync.Mutex
		var transferred, current, count, steps int64
		var installed int
		var size int64
		var last time.Time
		// Serialize callbacks without holding the state lock during IPC.
		// A concurrent worker replaces only the pending snapshot.
		var sending bool
		var pending func()
		emitLocked := func(phase string, i, total int64, message string) {
			files, bytes, processed := installed, size, transferred
			pending = func() { report(phase, i, total, message, files, bytes, processed) }
			if sending {
				mu.Unlock()
				return
			}
			sending = true
			for pending != nil {
				send := pending
				pending = nil
				mu.Unlock()
				send()
				mu.Lock()
			}
			sending = false
			mu.Unlock()
		}
		activity = func(phase, message string) {
			mu.Lock()
			// Each activity call follows another unit of manifest, metadata
			// or journal work. These phases have no known total.
			steps++
			if time.Since(last) < time.Second {
				mu.Unlock()
				return
			}
			last = time.Now()
			emitLocked(phase, steps, 0, message)
		}
		ctx = context.WithValue(ctx, restoreByteProgress{}, func(phase string, n int64) {
			mu.Lock()
			transferred += n
			if transferred != n && time.Since(last) < time.Second {
				mu.Unlock()
				return
			}
			last = time.Now()
			message := "Downloading backup data"
			switch phase {
			case "checking":
				message = "Checking file contents"
			case "installing":
				message = "Installing verified files"
			}
			emitLocked(phase, current, count, message)
		})
		previous := progressFn
		progressFn = func(phase string, i, total int64, message string) {
			mu.Lock()
			current, count, installed, size = i, total, result.FilesRestored, result.BytesRestored
			emitLocked(phase, i, total, message)
			if previous != nil {
				previous(phase, i, total, message)
			}
		}
		activity("reading_manifest", "Reading the snapshot manifest")
	}
	// runCtx is what the file pass works under. endRun ends it early when
	// the brokered storage session ends (endsVerifyRun): no later read can
	// succeed, so the files not yet reached are not attempted rather than
	// failed one by one.
	runCtx, endRun := context.WithCancelCause(ctx)
	defer endRun(context.Canceled)
	var total int64 // entries this run restores; set once the manifest is read
	checkCancelled := func() bool {
		if runCtx.Err() == nil {
			return false
		}
		// The caller's stop wins: a stop closes the session too, and a stop
		// is not a session loss.
		if lost := sessionLostCause(runCtx); lost != nil && ctx.Err() == nil {
			endRestoreOnSessionLoss(result, lost, total)
			return true
		}
		result.Error = fmt.Sprintf("operation cancelled: %v", ctx.Err())
		if result.FilesRestored > 0 {
			result.Status = "partial"
		} else {
			result.Status = "failed"
		}
		return true
	}

	if checkCancelled() {
		return result, nil
	}

	// 1. Download and parse manifest. With an integrity expectation the
	// manifest bytes are checked against the snapshot attestation before a
	// byte of them is parsed.
	if err := cfg.Integrity.CheckSnapshot(cfg.SnapshotID); err != nil {
		result.Status = "failed"
		return result, err
	}
	// An alternate-location restore must not write over the originals
	// (#12638): the guard sees every original while the manifest is
	// decoded, selected or not, and checks the selection below, before
	// anything is written under the target, streaming the verified
	// manifest again rather than holding the originals (#11234).
	keep := restoreSelection(cfg.SelectedPaths)
	var guard *originalsGuard
	if cfg.TargetPath != "" && !cfg.AllowOverwriteOriginals {
		guard = newOriginalsGuard(targetBase)
		keep = guard.observing(keep)
	}
	contentFiles, links, dirs := entrySpool{dir: scratch}, entrySpool{dir: scratch}, entrySpool{dir: scratch}
	groups := []*entrySpool{&contentFiles, &links, &dirs}
	for _, group := range groups {
		defer group.close()
	}
	scanned := 0
	collect := func(f *SnapshotFile) bool {
		scanned++
		if scanned%1024 == 0 && activity != nil {
			activity("reading_manifest", "Reading the snapshot manifest")
		}
		if keep != nil && !keep(f) {
			return false
		}
		switch f.Kind {
		case KindSymlink:
			links.add(f)
		case KindDir:
			dirs.add(f)
		default:
			contentFiles.add(f)
		}
		return false
	}
	snapshot, manifestWarnings, manifest, err := downloadVerifiedManifestRetained(ctx, provider, cfg.SnapshotID, workRoot, cfg.Integrity, collect, func() {
		for _, group := range groups {
			group.reset()
		}
	})
	if err != nil {
		result.Status = "failed"
		if ctx.Err() == nil && endsVerifyRun(err) {
			// Reported as a result body, not an error, so the code and the
			// reason reach the server (an error return carries neither).
			result.Code = ResultCodeStorageSessionLost
			result.Error = fmt.Sprintf("restore stopped: the storage session ended before the snapshot manifest finished downloading; nothing was restored (%v)", err)
			slog.Warn("restore stopped: storage session ended during the manifest download",
				"snapshotId", cfg.SnapshotID, "error", err.Error())
			return result, nil
		}
		if providers.IsManifestDiskFull(err) {
			return result, err
		}
		result.Code = integrityResultCode(cfg.Integrity, err)
		if errors.Is(err, manifestsource.ErrInvalid) {
			result.Code = manifestsource.ErrInvalid.Error()
		}
		return result, fmt.Errorf("download manifest: %w", err)
	}
	// Kept open only for the originals guard's second pass (below).
	defer manifest.release()
	if guard == nil {
		manifest.release()
	}
	if w := cfg.Integrity.UnattestedWarning(); w != "" {
		result.Warnings = append(result.Warnings, w)
	}
	result.Warnings = append(result.Warnings, manifestWarnings...)

	// The selection was split into manifest-order passes during decoding.
	// Junctions (#7325) live in their own manifest array and get their own
	// pass, after every other entry is in place.
	junctions := filterJunctions(snapshot.Junctions, cfg.SelectedPaths)
	total = int64(contentFiles.n + links.n + dirs.n + len(junctions))
	if total == 0 {
		result.Status = "completed"
		if len(cfg.SelectedPaths) > 0 {
			result.Warnings = append(result.Warnings, "no files matched the selected paths")
		}
		return result, nil
	}
	// Checked before anything below creates a directory or file under the
	// target (#12638).
	if guard != nil {
		for _, j := range snapshot.Junctions {
			guard.noteOriginal(j.restorePath())
		}
		originals := func(yield func(string)) error {
			if err := manifest.rescanContext(ctx, func(f *SnapshotFile) { yield(restoreSourcePath(*f)) }); err != nil {
				return err
			}
			for _, j := range snapshot.Junctions {
				if err := ctx.Err(); err != nil {
					return err
				}
				yield(j.restorePath())
			}
			return nil
		}
		if err := guardStagedRestore(ctx, guard, groups, junctions, originals, result, activity, newRestoreIndex); err != nil {
			if checkCancelled() {
				return result, nil
			}
			return result, err
		}
		if result.Status == "failed" {
			return result, nil
		}
		manifest.release() // nothing below reads it again
	}

	// NTFS security descriptors (W06a): Windows only — see restore_sd.go.
	// The restore privilege scope (SeRestore/SeTakeOwnership/SeSecurity) is
	// held for this run only and released when it returns.
	secDescs, secWarnings := newRestoreSecurity(snapshot.SecurityDescriptors, restoreAppliesSecurityDescriptors)
	secDescs.samplePaths = cfg.SampleFailedFiles
	if restoreAppliesSecurityDescriptors {
		truncated, highest := 0, 0
		for _, group := range []*entrySpool{&contentFiles, &dirs} {
			if err := group.replay(func(batch []SnapshotFile) error {
				if activity != nil {
					activity("reading_manifest", "Checking snapshot security descriptors")
				}
				for _, entry := range batch {
					// A snapshot may have only overflow markers or an entirely
					// truncated table. Both still require restrictive permissions.
					if entry.SDIndex == sdOverflow || entry.SDIndex > 0 {
						secDescs.hasTable = true
					}
					if entry.SDIndex > len(snapshot.SecurityDescriptors) {
						truncated++
						highest = max(highest, entry.SDIndex)
					}
				}
				return ctx.Err()
			}); err != nil {
				return result, err
			}
		}
		if truncated > 0 {
			secWarnings = append(secWarnings, fmt.Sprintf("security descriptor table is truncated: %d entries reference slots up to %d but the table has %d; they were restored with a restrictive access list", truncated, highest, len(snapshot.SecurityDescriptors)))
		}
	}
	result.Warnings = append(result.Warnings, secWarnings...)
	secDescs.asCaptured = cfg.SecurityDescriptorsAsCaptured
	if secDescs.active() {
		release := enableRestoreSDPrivileges()
		defer release()
	}
	var failures, warnings detailSample
	warnings.protected = len(result.Warnings)
	trimDetails := func() {
		if cfg.SampleFailedFiles {
			failures.trim(&result.FailedFiles)
			warnings.trim(&result.Warnings)
		}
	}
	defer func() {
		result.FailedFilesOmitted = failures.omitted
		result.WarningsOmitted = warnings.omitted
	}()
	applyOwnership := restoreCanApplyOwnership()
	ownershipWarned := false
	defer func() {
		if ownershipWarned {
			result.Warnings = append([]string{"ownership/special mode bits not applied: restore is not running as root"}, result.Warnings...)
		}
	}()
	warnOwnership := func() {
		if applyOwnership || ownershipWarned {
			return
		}
		ownershipWarned = true
	}

	// Directories whose recorded descriptor is to be restricted are created
	// and restricted BEFORE anything is restored beneath them, so an entry
	// restored there without a descriptor of its own inherits the
	// restriction rather than the target's ACL. A directory that cannot be
	// restricted blocks everything beneath it. Plans are computed once per
	// directory here and reused by the directory pass below.
	sortRoot, err := securefs.CreatePrivateTempDir(scratch, "restore-order-")
	if err != nil {
		return result, extsort.WriteError(workRoot, 0, err)
	}
	var cleanupErr error
	defer func() { reportRestoreCleanup(errors.Join(cleanupErr, os.RemoveAll(sortRoot))) }()
	closeSort := func(c io.Closer) { cleanupErr = errors.Join(cleanupErr, c.Close()) }
	order, err := extsort.Open(sortRoot)
	if err != nil {
		return result, err
	}
	defer closeSort(order)
	before := newDirectoryPass(order, true)
	defer closeSort(before)
	attrs := newDirectoryPass(order, false)
	defer closeSort(attrs)
	security := newDirectoryPass(order, false)
	defer closeSort(security)
	// Resolve a captured descriptor once and reuse that decision in all passes.
	plans := map[int]sdPlan{}
	planFor := func(entry SnapshotFile) sdPlan {
		if entry.SDIndex <= 0 || entry.SDIndex > len(secDescs.table) {
			return secDescs.entryPlan(entry)
		}
		if plan, ok := plans[entry.SDIndex]; ok {
			return plan
		}
		plan := secDescs.entryPlan(entry)
		plans[entry.SDIndex] = plan
		return plan
	}
	places, err := openRestorePlaces(scratch, targetBase)
	if err != nil {
		return result, err
	}
	defer func() {
		result.FilesClashed = places.clashed
		places.close()
	}()
	var blocked *restoreIndex
	if secDescs.active() {
		if err := dirs.replay(func(batch []SnapshotFile) error {
			if activity != nil {
				activity("preparing", "Checking directory permissions")
			}
			for _, entry := range batch {
				if entry.SDIndex <= 0 && entry.SDIndex != sdOverflow {
					continue
				}
				if plan := planFor(entry); plan.verdict == sdQuarantine && plan.applier != nil {
					display := restoreSourcePath(entry)
					if err := queueDirectory(before, entry, strings.Count(display, "/")+strings.Count(display, `\`)); err != nil {
						return err
					}
				}
			}
			return ctx.Err()
		}); err != nil {
			return result, err
		}
		defer func() {
			if blocked != nil {
				blocked.close()
			}
		}()
		if err := drainDirectories(ctx, before, func(entry SnapshotFile) error {
			if activity != nil {
				activity("preparing", "Restricting directories before restoring files")
			}
			rel, reason := restrictDirectoryFirst(targetBase, entry, planFor(entry), secDescs, applyOwnership, result)
			trimDetails()
			if reason != "" {
				if blocked == nil {
					blocked, err = newRestoreIndex(scratch)
					if err != nil {
						return err
					}
				}
				if err := blocked.put(rel, reason); err != nil {
					return err
				}
			} else {
				places.claimRestricted(restoreSourcePath(entry))
			}
			return errors.Join(ctx.Err(), places.failure())
		}); err != nil {
			if checkCancelled() {
				return result, nil
			}
			return result, err
		}
	}
	var blockedErr error
	blockedReason := func(relative string) string {
		if blocked == nil {
			return ""
		}
		reason, err := blocked.get(relative)
		if err != nil {
			blockedErr = err
			return "could not check directory permissions"
		}
		return reason
	}
	blockedBeneath := func(relative string) string {
		if blocked != nil {
			for parent := filepath.Dir(relative); parent != "." && parent != filepath.Dir(parent); parent = filepath.Dir(parent) {
				if blockedReason(parent) != "" {
					return parent
				}
			}
		}
		return ""
	}

	// A link whose content is restored too gives way to it (restore_links.go).
	replacedLinks, err := findLinksWithContent(ctx, scratch, &contentFiles, &links, &dirs, junctions, func(j SnapshotJunction) bool {
		return junctionLands(targetBase, j, cfg.JunctionTargetsAsCaptured)
	}, activity)
	if err != nil {
		if checkCancelled() {
			return result, nil
		}
		return result, err
	}
	defer replacedLinks.close()
	if replacedLinks != nil {
		if !cfg.EveryLinkRequired {
			total -= replacedLinks.Certain
		}
		replacedLinks.Same = func(_, link, content string, folder bool) bool {
			// Nothing is created beneath a directory that could not be restricted.
			if blockedBeneath(content) != "" || !samePlace(targetBase, link, content, folder) {
				return false
			}
			if !cfg.EveryLinkRequired {
				total--
			}
			return true
		}
	}
	linkLeftOut := func(recorded string) (bool, error) {
		sameName := false
		if replacedLinks != nil && cfg.EveryLinkRequired {
			volume, relative, _ := linkPlace(recorded)
			var err error
			if sameName, _, err = replacedLinks.Lookup(volume, relative); err != nil {
				return false, err
			}
		}
		left, err := replacedLinks.leftOut(recorded)
		if left && cfg.EveryLinkRequired {
			if !sameName {
				places.clashed++ // content of another spelling
			}
			result.FilesFailed++
			result.FailedFiles = append(result.FailedFiles, recorded)
			result.Warnings = append(result.Warnings, fmt.Sprintf("could not recreate the link %s: the backup also holds content at or below its path, and that content is there now", recorded))
		}
		return left, err
	}

	// 3. Create or reuse a deterministic staging directory so partial restores
	// can resume on a subsequent attempt.
	stagingDir, err := restoreStagingDir(cfg, workRoot)
	if err != nil {
		result.Status = "failed"
		return result, fmt.Errorf("resolve staging dir: %w", err)
	}
	if err := ensureRestoreStage(ctx, workRoot, stagingDir); err != nil {
		result.Status = "failed"
		return result, fmt.Errorf("create staging dir: %w", err)
	}
	result.StagingDir = stagingDir

	// 4. Load resume state (snapshot + journal) if it exists. Progress is
	// journaled per file and compacted when the run ends without completing
	// (restore_resume.go, #7333); a completed run discards it below.
	resume := openResumeTrackerWithProgress(ctx, stagingDir, cfg.SnapshotID, scratch, activity)
	defer resume.close()
	if checkCancelled() {
		return result, nil
	}

	if progressFn != nil {
		progressFn("starting", 0, total, fmt.Sprintf("restoring %d files", total))
	}

	// 5. Restore each file: downloads and verification run concurrently;
	// install, resume journaling, counters and progress stay in manifest
	// order on this goroutine (restore_content.go, #5623).
	content := &contentRestorer{
		provider:       provider,
		targetBase:     targetBase,
		stagingDir:     stagingDir,
		total:          total,
		result:         result,
		resume:         resume,
		secDescs:       secDescs,
		applyOwnership: applyOwnership,
		warnOwnership:  warnOwnership,
		checkCancelled: checkCancelled,
		endRun:         endRun,
		callerCtx:      ctx,
		integrity:      cfg.Integrity,
		blockedBeneath: blockedBeneath,
		places:         places,
	}
	if err := places.earlier(ctx, &contentFiles, resume, activity); err != nil {
		if checkCancelled() {
			return result, nil
		}
		return result, err
	}
	offset := int64(0)
	if progressFn != nil {
		content.progressFn = func(phase string, current, total int64, message string) {
			progressFn(phase, offset+current, total, message)
		}
	}
	if err := contentFiles.replay(func(files []SnapshotFile) error {
		if checkCancelled() {
			return context.Canceled
		}
		pending := make([]SnapshotFile, 0, len(files))
		for _, f := range files {
			if !resume.completed(f.BackupPath) {
				pending = append(pending, f)
			}
		}
		providers.PrepareDownloads(provider, contentKeys(pending))
		content.files = files
		cancelled := content.run(runCtx)
		offset += int64(len(files))
		trimDetails()
		if cancelled {
			return context.Canceled
		}
		if activity != nil {
			activity("processing_files", "Processing snapshot files")
		}
		return errors.Join(blockedErr, places.failure())
	}); err != nil {
		if err == context.Canceled {
			return result, nil
		}
		return result, err
	}

	// Pass 2: symlinks (parents exist now, from the file pass above). Pass
	// 3: directories last so their modes/owners are applied after every
	// child (file or symlink) has been written under them.
	//
	// Directory security descriptors are collected here and applied in a
	// post-pass after this loop: a restrictive DACL applied as each
	// directory is created could deny the restore the access it still needs
	// for later entries beneath it. Symlinks/junctions never take one.
	for _, pass := range []*entrySpool{&links, &dirs} {
		if err := pass.replay(func(batch []SnapshotFile) error {
			for _, entry := range batch {
				if checkCancelled() {
					return context.Canceled
				}
				trimDetails()
				if cfg.OnProgress != nil {
					progressFn("restoring", int64(result.FilesRestored+result.FilesFailed), total, "Restoring links and directories")
				}
				displayPath := restoreSourcePath(entry)
				if entry.Kind == KindSymlink {
					left, err := linkLeftOut(displayPath)
					if err != nil {
						return err
					}
					if left {
						continue
					}
				}
				relativeEntry, relErr := restoreRelativePath(displayPath)
				if relErr != nil {
					if errors.Is(relErr, securefs.ErrInvalidWindowsName) {
						result.Warnings = append(result.Warnings, fmt.Sprintf("invalid restore path %s: %v", displayPath, relErr))
					} else {
						result.Warnings = append(result.Warnings, fmt.Sprintf("path traversal blocked: %s", displayPath))
					}
					result.FilesFailed++
					result.FailedFiles = append(result.FailedFiles, displayPath)
					continue
				}
				blockErr := ""
				if entry.Kind == KindDir {
					blockErr = blockedReason(relativeEntry)
				}
				if blockErr == "" && blockedBeneath(relativeEntry) != "" {
					blockErr = "its directory could not be restricted"
				}
				if blockErr != "" {
					result.FilesFailed++
					result.FailedFiles = append(result.FailedFiles, displayPath)
					result.Warnings = append(result.Warnings, fmt.Sprintf("not restored %s: %s", displayPath, blockErr))
					continue
				}
				// securefs walks to the entry's parent with directory descriptors and
				// refuses a symlink at every component, so neither pass can be routed
				// through an ancestor an earlier pass recreated as a link. The link
				// itself is created with symlinkat and the directory with mkdirat,
				// both relative to that pinned parent — never by pathname.
				var entryErr error
				skippedExistingPlaceholder := false
				switch entry.Kind {
				case KindSymlink:
					var linkWarnings []error
					at := &securefs.Placement{Check: places.check(placeEntry, displayPath, relativeEntry)}
					linkWarnings, entryErr = securefs.InstallSymlinkAt(targetBase, relativeEntry, entry.LinkTarget, entryOwner(entry, applyOwnership), at)
					record := linkRecord(displayPath, entry.LinkTarget)
					if taken, ok := errors.AsType[*placeTakenError](entryErr); ok && taken.by.sameContent(record) {
						entryErr = nil // the link that is there is the same
					} else if entryErr == nil {
						record.fresh = !at.Found
						places.put(placeEntry, relativeEntry, at.Item.ID, record)
					}
					if entryErr == nil {
						places.folders(filepath.Dir(displayPath), filepath.Dir(relativeEntry))
					}
					for _, warning := range linkWarnings {
						result.Warnings = append(result.Warnings, fmt.Sprintf("recreated %s with reduced fidelity: %v", displayPath, warning))
					}
				case KindDir:
					// Placeholder (review fix, #5493): a pattern-excluded directory
					// (e.g. /tmp, /proc under the whole-machine preset) is recorded
					// purely so a rebuild recreates it at all — it is NOT a
					// deliberately-configured mode/owner capture the way an
					// ordinary empty-dir entry is. If it already exists, a customer
					// may have tightened its permissions since the backup ran; an
					// ordinary backup_restore must not silently revert that. Only
					// apply mode/owner when this restore is the one creating the
					// directory. securefs.StatFile is the symlink-safe existence
					// check: it walks the same descriptor-pinned path InstallDir
					// would, so this can't be fooled by a planted symlink into
					// skipping (or performing) the wrong directory's metadata
					// apply.
					if entry.Placeholder {
						if info, statErr := statPlaceholder(targetBase, relativeEntry); statErr == nil && info.IsDir() {
							skippedExistingPlaceholder = true
						}
					}
					if !skippedExistingPlaceholder {
						mode := os.FileMode(entry.ModeBits)
						if !applyOwnership {
							// A non-root owner may legitimately set sticky/setgid on
							// its own directory; setuid on a directory is
							// vanishingly rare and this path cannot confirm root,
							// so it strips only that bit.
							mode &^= os.ModeSetuid
						}
						at := &securefs.Placement{Check: places.check(placeMetadata, displayPath, relativeEntry)}
						entryErr = securefs.InstallDirAt(targetBase, relativeEntry, mode, entry.ModeBits != 0, entryOwner(entry, applyOwnership), entry.ModTime, at)
						if _, shared := errors.AsType[*placeTakenError](entryErr); shared {
							entryErr = nil // one folder with another one, whose metadata it keeps
						} else if entryErr == nil {
							places.claimed(displayPath, relativeEntry, at.Item.ID)
							// A Hidden or System folder must come back Hidden/System
							// rather than plain (#5407, #6506). Deferred to a
							// post-pass below, after every entry is in place.
							if entry.WinAttrs != 0 {
								if err := queueDirectory(attrs, entry, strings.Count(relativeEntry, string(filepath.Separator))); err != nil {
									return err
								}
							}
							if plan := planFor(entry); plan.applier != nil && plan.verdict != sdQuarantine {
								if err := queueDirectory(security, entry, strings.Count(relativeEntry, string(filepath.Separator))); err != nil {
									return err
								}
							}
						}
					}
				default:
					entryErr = fmt.Errorf("entry %s has content; use the file path", displayPath)
				}
				if entryErr != nil {
					result.FilesFailed++
					result.FailedFiles = append(result.FailedFiles, displayPath)
					kind := securefs.ItemLink
					if entry.Kind == KindDir {
						kind = securefs.ItemDir
					}
					warning := places.explain(displayPath, relativeEntry, kind, entryErr)
					if warning == "" {
						warning = fmt.Sprintf("could not recreate %s: %v", displayPath, entryErr)
					}
					result.Warnings = append(result.Warnings, warning)
					continue
				}
				if entry.Kind == KindDir {
					places.folders(displayPath, relativeEntry)
				}
				if !skippedExistingPlaceholder && !applyOwnership && entry.Owner != nil {
					warnOwnership()
				}
				result.FilesRestored++
			}

			return errors.Join(blockedErr, places.failure())
		}); err != nil {
			if checkCancelled() {
				return result, nil
			}
			return result, err
		}
	}
	// Junctions last among the entries (#7325): every file, symlink and
	// directory is already written, so nothing is ever routed through a
	// junction this pass creates. Before the directory attribute and
	// security post-passes, so a restrictive parent DACL or ReadOnly cannot
	// stand between the restore and the junction it still has to create.
	if checkCancelled() {
		return result, nil
	}
	trimDetails()
	kept := make([]SnapshotJunction, 0, len(junctions))
	for _, j := range junctions {
		left, err := linkLeftOut(j.restorePath())
		if err != nil {
			return result, err
		}
		if left {
			continue
		}
		kept = append(kept, j)
	}
	allJunctions := junctions
	junctions = kept
	priorWarnings := len(result.Warnings)
	junctionsSkipped := restoreJunctions(targetBase, junctions, cfg.JunctionTargetsAsCaptured, blockedBeneath, places, result)
	// restoreJunctions puts its unsupported-junction summary last.
	if junctionsSkipped > 0 && len(result.Warnings) > priorWarnings &&
		strings.Contains(result.Warnings[len(result.Warnings)-1], " junction(s) not recreated:") {
		last := len(result.Warnings) - 1
		summary := result.Warnings[last]
		copy(result.Warnings[1:], result.Warnings[:last])
		result.Warnings[0] = summary
		warnings.protected++
	}
	if err := places.failure(); err != nil {
		return result, err
	}
	merged := places.note()
	result.Warnings = append(merged, result.Warnings...)
	warnings.protected += len(merged)
	if !cfg.EveryLinkRequired {
		notes, err := replacedLinks.notes(targetBase, &links, allJunctions)
		if err != nil {
			return result, err
		}
		result.Warnings = append(notes, result.Warnings...)
		warnings.protected += len(notes)
	}
	trimDetails()

	if err := drainDirectories(ctx, attrs, func(entry SnapshotFile) error {
		if activity != nil {
			activity("applying_metadata", "Applying directory attributes")
		}
		display := restoreSourcePath(entry)
		relative, err := restoreRelativePath(display)
		if err != nil {
			return err
		}
		result.Warnings = append(result.Warnings, applyDirWinAttrs(targetBase, []pendingDirAttrs{{relative: relative, display: display, attrs: entry.WinAttrs}})...)
		trimDetails()
		return nil
	}); err != nil {
		if checkCancelled() {
			return result, nil
		}
		return result, err
	}

	// Directory security descriptors, now that every file, symlink and
	// directory is in place. Deepest first, so a parent's DACL can never
	// stand between the restore and a child it has yet to update. Each
	// directory is reached by securefs's pinned, reparse-refusing walk from
	// the volume root and the descriptor is set on THAT handle — never on a
	// joined pathname a swapped-in junction could redirect.
	if err := drainDirectories(ctx, security, func(entry SnapshotFile) error {
		if activity != nil {
			activity("applying_metadata", "Applying directory permissions")
		}
		display := restoreSourcePath(entry)
		relative, err := restoreRelativePath(display)
		if err != nil {
			return err
		}
		plan := planFor(entry)
		secErr := securefs.ApplyDirSecurity(targetBase, relative, *plan.applier)
		switch {
		case secErr == nil:
			secDescs.record(result, display, plan)
		case plan.verdict == sdQuarantine:
			// The directory could not be restricted, so it keeps the
			// target's inherited ACL: report it failed, never restored.
			result.FilesRestored--
			result.FilesFailed++
			result.FailedFiles = append(result.FailedFiles, display)
			result.Warnings = append(result.Warnings, fmt.Sprintf("could not restrict %s, whose recorded security descriptor names principals this machine does not recognise or cannot be read: %v", display, secErr))
		default:
			result.Warnings = append(result.Warnings, fmt.Sprintf("recreated %s with reduced fidelity: could not reapply security descriptor: %v", display, secErr))
		}
		trimDetails()
		return nil
	}); err != nil {
		if checkCancelled() {
			return result, nil
		}
		return result, err
	}
	result.Warnings = append(secDescs.finish(), result.Warnings...)

	if checkCancelled() {
		return result, nil
	}

	// 6. Determine status
	switch {
	// A junction deliberately not recreated (refused target, a host with
	// no junctions) is neither restored nor failed; a restore whose only
	// entries were such skips completed, with the warnings saying why.
	case result.FilesFailed == 0 && (result.FilesRestored > 0 || junctionsSkipped > 0):
		result.Status = "completed"
	case result.FilesRestored == 0:
		result.Status = "failed"
	default:
		result.Status = "partial"
	}

	// 7. Clean up staging on success, or if only names that clash are left:
	// another run would skip the restored files and fail the others again.
	if result.Status == "completed" || places.clashed > 0 && result.FilesFailed == places.clashed {
		// Nothing left to resume. Release the journal handle first: an open
		// handle would block removing the staging dir on Windows.
		resume.discard()
		if err := os.RemoveAll(stagingDir); err != nil {
			slog.Warn("failed to clean up staging dir", "dir", stagingDir, "error", err.Error())
		} else {
			result.StagingDir = ""
			pruneStageParent(workRoot, cfg.SnapshotID)
		}
	}

	return result, nil
}

// endRestoreOnSessionLoss records a restore that stopped because its storage
// session ended. Nothing already written is rolled back: those files are
// reported restored, the entries never reached are FilesNotAttempted (not
// failed), and the resume state is kept so the same restore run again picks
// up from here. Logged once, in place of one WARN per remaining file.
func endRestoreOnSessionLoss(result *RestoreResult, cause error, total int64) {
	notAttempted := max(int(total)-result.FilesRestored-result.FilesFailed, 0)
	result.FilesNotAttempted = notAttempted
	if result.FilesRestored == 0 {
		result.Status = "failed"
	} else {
		result.Status = "partial"
	}
	result.Code = ResultCodeStorageSessionLost
	result.Error = restoreSessionLostMessage(cause, result.FilesRestored, result.FilesFailed, notAttempted)
	slog.Warn("restore stopped: storage session ended; reporting partial counts",
		"snapshotId", result.SnapshotID, "filesRestored", result.FilesRestored,
		"filesFailed", result.FilesFailed, "filesNotAttempted", notAttempted, "error", cause.Error())
}

// restoreSessionLostMessage explains a restore that stopped because its
// storage session ended, counts first (list views truncate the reason).
func restoreSessionLostMessage(cause error, restored, failed, notAttempted int) string {
	return fmt.Sprintf("restore stopped: the storage session ended after %d of %d files (%d restored, %d failed); the remaining %d were not attempted, and running the same restore again resumes it (%v)",
		restored+failed, restored+failed+notAttempted, restored, failed, notAttempted, cause)
}

// contentKeys returns the object keys of the entries that carry content,
// in manifest order, for providers.PrepareDownloads.
func contentKeys(files []SnapshotFile) []string {
	keys := make([]string, 0, len(files))
	for _, f := range files {
		if f.HasContent() && f.BackupPath != "" {
			keys = append(keys, f.BackupPath)
		}
	}
	return keys
}

// downloadManifest fetches and parses the manifest for a snapshot without
// an integrity expectation.
func downloadManifest(provider providers.BackupProvider, snapshotID, workRoot string) (*Snapshot, error) {
	snapshot, _, err := downloadVerifiedManifest(context.Background(), provider, snapshotID, workRoot, nil, nil)
	return snapshot, err
}

// downloadVerifiedManifest fetches and parses the manifest for a snapshot.
// In attested mode the bytes must match the attested manifest object before
// they are decoded (a vault copy that does not is replaced by primary
// storage's, with a warning); otherwise it is downloaded as before. Only the
// file entries selectedPaths selects are kept (see filterFiles; empty keeps
// all); junctions and every other manifest field are returned whole.
func downloadVerifiedManifest(ctx context.Context, provider providers.BackupProvider, snapshotID, workRoot string, e *integrity.Expectation, selectedPaths []string) (*Snapshot, []string, error) {
	return downloadVerifiedManifestKeeping(ctx, provider, snapshotID, workRoot, e, restoreSelection(selectedPaths))
}

// downloadVerifiedManifestKeeping is downloadVerifiedManifest with the
// per-entry predicate given directly (nil keeps every file entry), so a
// caller can also see each entry as it is decoded.
func downloadVerifiedManifestKeeping(ctx context.Context, provider providers.BackupProvider, snapshotID, workRoot string, e *integrity.Expectation, keep func(*SnapshotFile) bool) (*Snapshot, []string, error) {
	snapshot, warnings, manifest, err := downloadVerifiedManifestRetained(ctx, provider, snapshotID, workRoot, e, keep)
	if err != nil {
		return nil, nil, err
	}
	manifest.release()
	return snapshot, warnings, nil
}

// retainedManifest is the verified manifest file a restore decoded, kept
// open so its entries can be streamed again without holding them.
type retainedManifest struct {
	file   *os.File
	source *manifestsource.ManifestSource
}

// rescan streams every file entry of the manifest to observe, selected or
// not, retaining none. It reads the same open file that was verified and
// decoded.
func (m *retainedManifest) rescan(observe func(*SnapshotFile)) error {
	return m.rescanContext(context.Background(), observe)
}

type restoreContextReader struct {
	ctx context.Context
	r   io.Reader
}

func (r restoreContextReader) Read(b []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(b)
}

func (m *retainedManifest) rescanContext(ctx context.Context, observe func(*SnapshotFile)) error {
	if m.file == nil {
		return errors.New("manifest already released")
	}
	if _, err := m.file.Seek(0, io.SeekStart); err != nil {
		return fmt.Errorf("rewind manifest: %w", err)
	}
	_, err := decodeSnapshotManifest(restoreContextReader{ctx, m.file}, func(f *SnapshotFile) bool {
		observe(f)
		return false
	})
	if err != nil {
		return fmt.Errorf("decode manifest: %w", err)
	}
	return nil
}

// release closes and removes the manifest file; later calls do nothing.
func (m *retainedManifest) release() {
	if m.file == nil {
		return
	}
	m.source.Close()
	m.file = nil
}

// openVerifiedManifest retains the integrity package's vault retry and
// attested key checks. Only segment transfers have byte limits. space: see
// manifestsource.Options.CheckSpace.
func openVerifiedManifest(ctx context.Context, provider providers.BackupProvider, id, key, workDir string, e *integrity.Expectation, space func(string, int64) error) (*manifestsource.ManifestSource, []string, error) {
	fetch := func(ctx context.Context, p providers.BackupProvider, key, dst string, limit int64) error {
		if _, ok := p.(providers.ContextDownloader); ok {
			return downloadWithStallTimeout(ctx, manifestDownload{p, limit}, key, dst)
		}
		// Legacy providers only implement plain Download.
		return manifestsource.DownloadPlain(p, key, dst, limit)
	}
	var warnings []string
	src, err := manifestsource.OpenManifest(provider, id, manifestsource.Options{Key: key, RootDir: workDir, CheckSpace: space,
		FetchRoot: func(key, dir string) (string, string, error) {
			file, w, err := integrity.DownloadVerifiedControlObjectVia(ctx, downloadWithStallTimeout, provider, e, integrity.RoleManifest, key, dir)
			warnings = w
			if err == nil && e.Attested() {
				obj, _ := e.Object(integrity.RoleManifest)
				return file, strings.ToLower(obj.SHA256), nil
			}
			return file, "", err
		},
		FetchPart: func(key, dst string, limit int64) error { return fetch(ctx, provider, key, dst, limit) },
	})
	return src, warnings, err
}

type manifestDownload struct {
	providers.BackupProvider
	limit int64
}

func (m manifestDownload) DownloadContext(ctx context.Context, key, dst string) error {
	return manifestsource.Download(ctx, m.BackupProvider, key, dst, m.limit)
}

// downloadVerifiedManifestRetained is downloadVerifiedManifestKeeping that
// also returns the verified manifest file, open, for a second streaming
// pass. The caller must release it (on success; on error nothing is kept).
func downloadVerifiedManifestRetained(ctx context.Context, provider providers.BackupProvider, snapshotID, workRoot string, e *integrity.Expectation, keep func(*SnapshotFile) bool, resets ...func()) (*Snapshot, []string, *retainedManifest, error) {
	manifestKey := path.Join(snapshotRootDir, snapshotID, snapshotManifestKey)
	src, warnings, err := openVerifiedManifest(ctx, provider, snapshotID, manifestKey, workRoot, e, nil)
	if err != nil {
		if e.Attested() || providers.IsManifestDiskFull(err) {
			return nil, nil, nil, err
		}
		return nil, nil, nil, fmt.Errorf("download manifest: %w", err)
	}
	f, err := src.File()
	if err != nil {
		src.Close()
		if providers.IsManifestDiskFull(err) {
			return nil, nil, nil, err
		}
		return nil, nil, nil, fmt.Errorf("download manifest: %w", err)
	}
	manifest := &retainedManifest{file: f, source: src}

	// Decoded only now, after the attested-mode check above (none outside
	// attested mode), and streamed with the selection applied per entry:
	// memory follows what the restore selected, not the size of the snapshot
	// (#11234).
	var reset func()
	if len(resets) > 0 {
		reset = resets[0]
	}
	snapshot, err := decodeManifestWithReset(f, keep, reset)
	if err != nil {
		manifest.release()
		return nil, nil, nil, fmt.Errorf("decode manifest: %w", err)
	}
	return snapshot, warnings, manifest, nil
}

// integrityResultCode is the result code for err when the command carried an
// integrity expectation and err is an integrity check failure, else "".
func integrityResultCode(e *integrity.Expectation, err error) string {
	if !e.Present() {
		return ""
	}
	return integrity.FailureCode(err)
}

// storedBytes is what a manifest entry says about its stored object.
func storedBytes(file SnapshotFile) integrity.Stored {
	return integrity.Stored{Size: file.Size, SHA256: file.Checksum, Volatile: file.Volatile}
}

// downloadAndCheckStaged downloads one entry's object into stagingFile and
// checks it against the entry: exactly in attested mode, with the earlier
// rules otherwise (see integrity.CheckStoredBytes). With an expectation a
// vault copy that fails the check is replaced by primary storage's copy.
func downloadAndCheckStaged(ctx context.Context, provider providers.BackupProvider, file SnapshotFile, stagingFile string, e *integrity.Expectation) (integrity.CheckResult, []string, error) {
	want := storedBytes(file)
	want.WrapReader = restoreReader(ctx, "checking")
	return integrity.DownloadCheckedVia(ctx, downloadWithStallTimeout, provider, file.BackupPath, stagingFile, want, e)
}

// storedBytesFailureWarning is the result warning for a file that failed its
// download or content check ("" for a plain download failure, which is
// reported through FailedFiles only, as before).
func storedBytesFailureWarning(displayPath string, file SnapshotFile, err error, e *integrity.Expectation) string {
	if stall, ok := errors.AsType[*downloadStallError](err); ok {
		return fmt.Sprintf("Could not restore %s. No data arrived for %s. Breeze skipped this file. Run the restore again to retry it.", displayPath, stall.window)
	}
	switch {
	case e.Present() && integrity.FailureCode(err) != "":
		return fmt.Sprintf("restored %s failed integrity check (%s): %v", displayPath, integrity.FailureCode(err), err)
	case errors.Is(err, integrity.ErrSizeMismatch):
		return fmt.Sprintf("restored %s failed size check: %v", displayPath, err)
	case errors.Is(err, integrity.ErrChecksumMismatch):
		return fmt.Sprintf("restored %s failed checksum check (manifest %s)", displayPath, file.Checksum)
	default:
		return ""
	}
}

// resumedFileIntact reports whether a file an earlier run of this restore
// completed can be skipped: the published file must still be there with the
// manifest's size and, in attested mode, exactly the attested content.
func resumedFileIntact(ctx context.Context, targetBase, relativeTarget string, file SnapshotFile, e *integrity.Expectation) bool {
	info, err := securefs.StatFile(targetBase, relativeTarget)
	// A directory at the file's path is not the file (StatFile reports both).
	if err != nil || !info.Mode().IsRegular() || info.Size() != file.Size {
		return false
	}
	if !e.Attested() {
		return true
	}
	if file.Checksum == "" {
		return false
	}
	f, err := securefs.OpenFile(targetBase, relativeTarget)
	if err != nil {
		return false
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	var src io.Reader = f
	if wrap := restoreReader(ctx, "checking"); wrap != nil {
		src = wrap(src)
	}
	n, err := io.Copy(h, src)
	return err == nil && n == file.Size && strings.EqualFold(hex.EncodeToString(h.Sum(nil)), file.Checksum)
}

// filterFiles returns only the files whose restoreSourcePath (see that
// function — OriginalPath when VSS rewrote SourcePath, else SourcePath)
// matches at least one of the selected paths. If selectedPaths is empty,
// all files are returned.
//
// Matching against restoreSourcePath, not the raw SourcePath, matters
// because the API indexes and validates selectedPaths against each file's
// ORIGINAL path (D8): under VSS, SourcePath is a per-run shadow-copy device
// path like \\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy1\assure\src\x,
// which a caller selecting "C:\assure\src\x" would never match.
func filterFiles(files []SnapshotFile, selectedPaths []string) []SnapshotFile {
	if len(selectedPaths) == 0 {
		return files
	}

	var matched []SnapshotFile
	for i := range files {
		if restoreSelected(&files[i], selectedPaths) {
			matched = append(matched, files[i])
		}
	}
	return matched
}

// restoreSelected reports whether a restore with selectedPaths includes f:
// its restoreSourcePath matches at least one selected path (see
// pathSelectionMatches). Callers handle an empty selection (everything).
func restoreSelected(f *SnapshotFile, selectedPaths []string) bool {
	sourcePath := restoreSourcePath(*f)
	for _, selected := range selectedPaths {
		if pathSelectionMatches(sourcePath, selected) {
			return true
		}
	}
	return false
}

// restoreSelection is filterFiles as a per-entry predicate, for applying a
// restore's selection while the manifest is decoded (#11234). An empty
// selection restores everything and returns nil (keep every entry).
func restoreSelection(selectedPaths []string) func(*SnapshotFile) bool {
	if len(selectedPaths) == 0 {
		return nil
	}
	return func(f *SnapshotFile) bool { return restoreSelected(f, selectedPaths) }
}

// pathSelectionMatches reports whether sourcePath was selected by selected:
// either sourcePath IS selected (a single file was chosen), or sourcePath
// lies inside the directory selected names (sourcePath starts with selected
// plus a path separator). A bare strings.HasPrefix(sourcePath, selected) —
// the old behavior — also matches any sibling that merely shares selected as
// a leading substring: selecting "/x/prefix/pick.txt" wrongly also matched
// "/x/prefix/pick.txt.bak", "/x/prefix/pick.txt2", and
// "/x/prefix/pick.txtx/inner.txt", which an in-place restore then silently
// overwrote even though the operator never selected them (D5).
//
// Both "/" and "\" are accepted as the directory-boundary separator
// regardless of which one selected itself uses: manifests written on
// Windows store SourcePath with backslashes, while a caller (e.g. a web UI
// that always speaks forward slashes) may pass a selection in the other
// convention. A trailing separator on selected is normalised away first so
// "/x/prefix/" and "/x/prefix" select identically.
func pathSelectionMatches(sourcePath, selected string) bool {
	trimmed := strings.TrimRight(selected, `/\`)
	if sourcePath == trimmed {
		return true
	}
	return strings.HasPrefix(sourcePath, trimmed+"/") || strings.HasPrefix(sourcePath, trimmed+`\`)
}

// volumeName strips a leading volume/drive name (e.g. "C:") from a path. It
// defaults to filepath.VolumeName, which is a no-op off Windows. Tests override
// it with a Windows-style implementation so the embedded-drive case can be
// exercised on any host (Linux/macOS CI would otherwise assert the wrong
// behavior, since filepath.VolumeName never strips a drive letter there).
var volumeName = filepath.VolumeName

// restoreSourcePath returns the path a restore should re-root files under:
// f.OriginalPath when VSS rewrote f.SourcePath to a per-run-ephemeral
// shadow-copy device path (e.g.
// \\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy1\assure\src\x — see
// SnapshotFile.OriginalPath's doc comment), else f.SourcePath itself (the
// common, non-VSS case, where SourcePath is already the real path). Same
// rule as journalEntryKey (checkpoint-journal resume identity) — reused
// here — but restore/verify/BMR need it independently: SourcePath is the
// READ-time location a backup was taken FROM, and once the shadow copy VSS
// rewrote it under is gone (the very next backup run, or a reboot),
// restoring under that literal device path either writes into a stale/
// nonexistent shadow device or, worse, silently splits one logical file
// tree across ShadowCopy1/ShadowCopy2/... depending on which run's shadow
// ID happened to be live (D8). Every restore/verify/BMR call that computes
// a destination path or matches a path selection against a manifest entry
// MUST go through this, never f.SourcePath directly.
func restoreSourcePath(f SnapshotFile) string {
	return journalEntryKey(f)
}

// RestoreKey returns the path an entry restores under, relative to the
// restore target: restoreSourcePath (OriginalPath when VSS rewrote
// SourcePath) with the volume and leading separators stripped — exactly
// what resolveTargetPath joins under the target base. Separators are left
// as recorded (a Windows manifest's `\` stays `\`), so
// filepath.Join(root, RestoreKey(f)) is the file the restore wrote on the
// host that ran the restore. Callers outside this package (the rebuild
// engine's validate/winValidate) must use this, never f.SourcePath.
func RestoreKey(f SnapshotFile) string {
	return stripVolumeAndLeadingSeparators(restoreSourcePath(f))
}

// RestoreSourceKey is restoreSourcePath exported: the exact string
// RestoreResult.FailedFiles entries are written under (displayPath in the
// download loop above — OriginalPath when VSS rewrote SourcePath, else
// SourcePath itself; volume NOT stripped, separators as recorded). Use this,
// never RestoreKey, to look an entry up in a FailedFiles-derived set (e.g.
// the rebuild engine's r.failedFiles, populated unchanged from
// RestoreResult.FailedFiles) — RestoreKey is the relative-to-target-base
// path an entry restores under on disk, a different string for any Windows
// entry (it additionally strips the drive volume and leading separators).
func RestoreSourceKey(f SnapshotFile) string {
	return restoreSourcePath(f)
}

// RestoreVolume is the volume (drive, e.g. "D:") RestoreKey strips from an
// entry: restoreSourcePath's volume — OriginalPath's for a VSS entry, never
// the shadow-copy device of SourcePath — or "" when the recorded path
// carries none. A restore into one target base flattens every volume into
// it, so the rebuild engine uses this to refuse a snapshot whose entries
// span more than the root volume.
func RestoreVolume(f SnapshotFile) string {
	return volumeName(restoreSourcePath(f))
}

// SetVolumeNameForTest overrides the package-level volumeName hook restore.go
// uses to strip a leading Windows drive volume, returning a restore func.
// Exported (test-only by convention, never called from non-test code) so an
// external package's test — rebuild/validate_test.go's
// TestValidate_UsesRestoreKey — can exercise RestoreKey's Windows-path
// branch on a non-Windows CI runner, exactly like restore_volume_test.go's
// unexported withWindowsVolumeName does for this package's own tests.
func SetVolumeNameForTest(f func(string) string) (restore func()) {
	orig := volumeName
	volumeName = f
	return func() { volumeName = orig }
}

// stripVolumeAndLeadingSeparators removes the volume/drive (e.g. "C:") and any
// leading separators so an ABSOLUTE source path maps UNDER a target base.
// Otherwise filepath.Join("C:\\restore", "C:\\Users\\x") yields an invalid
// Windows path with an embedded drive letter, and MkdirAll fails for every
// file — i.e. restore-to-an-alternate-location was completely broken on Windows.
func stripVolumeAndLeadingSeparators(sourcePath string) string {
	rel := sourcePath
	if vol := volumeName(rel); vol != "" {
		rel = rel[len(vol):]
	}
	return strings.TrimLeft(rel, `\/`)
}

// resolveTargetPath determines where to restore a file. If targetBase is set,
// the full relative source path is preserved under targetBase to maintain
// directory structure and prevent name collisions. Otherwise the original
// source path is used.
func resolveTargetPath(targetBase, sourcePath string) string {
	rel := stripVolumeAndLeadingSeparators(sourcePath)
	if targetBase == "" {
		// Use a safe temp directory instead of the original absolute path
		return filepath.Join(os.TempDir(), "breeze-restore", rel)
	}
	// Preserve full path structure under the target base
	// e.g., targetBase="/restore", sourcePath="path_0/reports/config.json"
	// → "/restore/path_0/reports/config.json"
	return filepath.Join(targetBase, rel)
}

func restoreStagingDir(cfg RestoreConfig, workRoot string) (string, error) {
	keyData, err := json.Marshal(struct {
		TargetPath    string   `json:"targetPath"`
		SelectedPaths []string `json:"selectedPaths"`
	}{
		TargetPath:    cfg.TargetPath,
		SelectedPaths: cfg.SelectedPaths,
	})
	if err != nil {
		return "", fmt.Errorf("encode staging key: %w", err)
	}

	sum := sha256.Sum256(keyData)
	stagingKey := hex.EncodeToString(sum[:8])
	return filepath.Join(workRoot, "staging", cfg.SnapshotID, stagingKey), nil
}

// clearReadOnly clears the owner-write bit on dst so a subsequent
// open-for-write/rename onto it can succeed. On Windows, Go maps the
// FILE_ATTRIBUTE_READONLY attribute to exactly this bit (0o200), so this
// doubles as "clear the ReadOnly attribute" there. It never touches
// directories and never follows symlinks (Lstat), and it is a no-op — not
// an error — when dst is already writable. restored reports whether it
// actually changed anything, so callers only retry (and only log) when a
// change was made.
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
	if err := os.Chmod(dst, perm|0o200); err != nil {
		return false, err
	}
	return true, nil
}

// moveFile attempts os.Rename first (fast, same filesystem), then falls back
// to copy+delete for cross-filesystem moves.
//
// A destination that exists and carries the Windows ReadOnly attribute (very
// common for app config files being restored in place) makes os.Rename fail
// with "Access is denied" — Windows enforces the read-only attribute on
// rename, unlike Unix where directory permissions alone govern rename (D19).
// When that happens, clear the write-protection on dst and retry the rename
// once before falling back to copyAndDelete, which now can also recover from
// the same condition via clearReadOnly.
func moveFile(src, dst string) error {
	if err := os.Rename(src, dst); err == nil {
		return nil
	}
	if _, statErr := os.Lstat(dst); statErr == nil {
		if restored, clearErr := clearReadOnly(dst); clearErr == nil && restored {
			slog.Debug("cleared read-only attribute on restore target before retrying rename", "target", dst)
			if err := os.Rename(src, dst); err == nil {
				return nil
			}
		}
	}
	// Cross-filesystem fallback: copy then delete
	return copyAndDelete(src, dst)
}

func prepareRestoreWorkRoot(configured string) (string, bool, error) {
	if configured == "" {
		root, err := securefs.CreatePrivateTempDir(os.TempDir(), "breeze-restore-work-")
		if err != nil {
			return "", false, err
		}
		if err := os.Chmod(root, 0o700); err != nil {
			removeRestoreScratch(root)
			return "", false, err
		}
		return root, true, nil
	}
	if !filepath.IsAbs(configured) {
		return "", false, errors.New("configured restore work root must be absolute")
	}
	root := filepath.Join(configured, "restore-work")
	if err := securefs.EnsurePrivateDir(root); err != nil {
		return "", false, err
	}
	return root, false, nil
}

// entryOwner converts a manifest owner into the securefs form, and returns nil
// when this process cannot apply ownership at all (non-root). Ownership is
// applied to a pinned descriptor inside securefs, never by pathname.
func entryOwner(entry SnapshotFile, applyOwnership bool) *securefs.Owner {
	if !applyOwnership || entry.Owner == nil {
		return nil
	}
	return &securefs.Owner{UID: entry.Owner.UID, GID: entry.Owner.GID}
}

func restoreRelativePath(sourcePath string) (string, error) {
	return securefs.CleanRelative(stripVolumeAndLeadingSeparators(sourcePath))
}

// copyAndDelete copies src to dst then removes src.
func copyAndDelete(src, dst string) error {
	srcFile, err := os.Open(src)
	if err != nil {
		return fmt.Errorf("open source: %w", err)
	}

	dstFile, err := os.Create(dst)
	if err != nil {
		if restored, clearErr := clearReadOnly(dst); clearErr == nil && restored {
			slog.Debug("cleared read-only attribute on restore target before retrying create", "target", dst)
			dstFile, err = os.Create(dst)
		}
	}
	if err != nil {
		_ = srcFile.Close()
		return fmt.Errorf("create destination: %w", err)
	}

	_, err = io.Copy(dstFile, srcFile)
	closeErr := dstFile.Close()
	if err == nil {
		err = closeErr
	}
	closeErr = srcFile.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return fmt.Errorf("copy file: %w", err)
	}

	if err := os.Remove(src); err != nil {
		slog.Warn("failed to remove staging file after copy", "path", src, "error", err.Error())
	}
	return nil
}

func validateSnapshotID(snapshotID string) error {
	clean, err := securefs.CleanRelative(snapshotID)
	if err != nil || clean != snapshotID || filepath.Base(clean) != clean {
		return errors.New("snapshot ID must be a single safe path component")
	}
	return nil
}

// stagingFileName derives a short, injective local filename for downloading
// file.BackupPath into the staging directory. The object key can be
// arbitrarily long (snapshot prefix + "files/" + the full original source
// path — proven in production to exceed 400 characters for a nested,
// long-named source file), and naively flattening it into one path
// component (the old approach: replace every "/" with "_") easily exceeds
// the filesystem's per-component name limit (~255 bytes on ext4/APFS/NTFS),
// so opening the destination file fails with "file name too long" and the
// file is silently dropped into failedFiles even though the object exists
// in storage and both VerifyIntegrity and TestRestore — which restore under
// the object's real, unflattened directory structure via resolveTargetPath,
// not a single flattened component — read it back fine (D4).
//
// A hex-encoded SHA-256 digest of the BackupPath is both bounded (fixed 64
// hex chars + ".gz" = 67, comfortably under any filesystem limit) and
// collision-resistant, so distinct BackupPaths never share a staging file.
// The ".gz" suffix is cosmetic only — nothing parses this name back into a
// BackupPath; resume state (resumeTracker, restore_resume.go)
// and every restore-loop lookup key off file.BackupPath directly, never off
// the staging filename, so this stays consistent with resume behavior.
func stagingFileName(backupPath string) string {
	sum := sha256.Sum256([]byte(backupPath))
	return hex.EncodeToString(sum[:]) + ".gz"
}

// EnsureNoSymlinkAncestor walks every path component strictly below base up
// to filepath.Dir(target), lstat'ing each one, and refuses if any component
// is a symlink. A resumed restore's file pass must never write THROUGH a
// symlink an earlier pass (or a prior interrupted run) planted under the
// restore root — e.g. a manifest entry recreating /etc as a symlink to an
// absolute path outside base, followed by a file entry for /etc/passwd:
// lexical containment on the final target path alone does not catch this,
// since MkdirAll/os.Create happily follow an intermediate symlink to wherever
// it points (review finding, PR #5520). A missing component is fine —
// MkdirAll creates it fresh — so this stops (returns nil) at the first
// component that doesn't exist yet; deeper components can't exist either.
func EnsureNoSymlinkAncestor(base, target string) error {
	cleanBase := filepath.Clean(base)
	dir := filepath.Clean(filepath.Dir(target))
	rel, err := filepath.Rel(cleanBase, dir)
	if err != nil {
		// Can't relate (e.g. different volumes on Windows) — nothing this
		// helper can walk; the caller's own containment check governs.
		return nil
	}
	if rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		// dir IS base (nothing below it to check) or isn't under base at
		// all — out of this helper's scope.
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
	}
	return nil
}

// RestoreContentlessEntry recreates a symlink or directory entry at
// targetPath. Exported because bmr's reinstall-then-recover path and the
// rebuild engine (W03) recreate the same entries.
func RestoreContentlessEntry(targetPath string, entry SnapshotFile, applyOwnership bool) error {
	switch entry.Kind {
	case KindSymlink:
		if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
			return err
		}
		if existing, err := os.Lstat(targetPath); err == nil {
			// Only an existing SYMLINK may be replaced (the resume case: a
			// prior run already planted the correct link, or a stale one
			// pointing somewhere else). Anything else — a regular file, a
			// real directory — must be refused, never silently destroyed
			// (review finding, PR #5520).
			if existing.Mode()&os.ModeSymlink == 0 {
				return fmt.Errorf("%s exists and is not a symlink", targetPath)
			}
			if cur, rerr := os.Readlink(targetPath); rerr == nil && cur == entry.LinkTarget {
				break // already correct (resume)
			}
			if err := os.Remove(targetPath); err != nil {
				return err
			}
		}
		if err := os.Symlink(entry.LinkTarget, targetPath); err != nil {
			return err
		}
	case KindDir:
		// Placeholder (review fix, #5493): see the matching comment in
		// RestoreFromSnapshotContext's dir pass above — a pattern-excluded
		// directory's manifest entry exists purely so a rebuild recreates
		// it at all, not because its mode/owner were deliberately captured.
		// If it's already there, a customer may have tightened its
		// permissions since the backup; leave it untouched rather than
		// silently reverting that, and skip the applyOwnership tail below
		// too (return directly).
		if entry.Placeholder {
			if info, err := os.Lstat(targetPath); err == nil && info.IsDir() {
				return nil
			}
		}
		if err := os.MkdirAll(targetPath, 0o755); err != nil {
			return err
		}
		mode := os.FileMode(entry.ModeBits)
		if !applyOwnership {
			// A non-root owner may legitimately set sticky/setgid on its own
			// directory (Linux/macOS both permit this); setuid on a
			// directory is vanishingly rare and this path can't confirm
			// root, so it errs conservative and strips only that bit.
			mode &^= os.ModeSetuid
		}
		if entry.ModeBits != 0 {
			if err := os.Chmod(targetPath, mode); err != nil {
				return err
			}
		}
		// Windows attributes last (#5407, review finding) — see the matching
		// call in RestoreFromSnapshotContext's KindDir pass. A Hidden/System
		// directory that is only recorded when empty still has to come back
		// Hidden/System.
		if err := applyWinAttrs(targetPath, entry.WinAttrs); err != nil {
			return err
		}
	default:
		return fmt.Errorf("entry %s has content; use the file path", restoreSourcePath(entry))
	}
	if applyOwnership {
		if err := applyOwner(targetPath, entry.Owner); err != nil {
			return err
		}
	}
	return nil
}

// restrictDirectoryFirst applies the restrictive descriptor before any
// entry beneath it is restored. A failure blocks the directory and children.
func restrictDirectoryFirst(targetBase string, d SnapshotFile, plan sdPlan, secDescs *restoreSecurity, applyOwnership bool, result *RestoreResult) (string, string) {
	display := restoreSourcePath(d)
	rel, err := restoreRelativePath(display)
	if err != nil {
		return "", "" // the directory pass reports it
	}
	if d.Placeholder {
		if info, statErr := securefs.StatFile(targetBase, rel); statErr == nil && info.IsDir() {
			return "", "" // an existing placeholder directory is left untouched
		}
	}
	mode := os.FileMode(d.ModeBits)
	if !applyOwnership {
		mode &^= os.ModeSetuid
	}
	err = securefs.InstallDir(targetBase, rel, mode, d.ModeBits != 0, entryOwner(d, applyOwnership), d.ModTime)
	if err == nil {
		err = securefs.ApplyDirSecurity(targetBase, rel, *plan.applier)
	}
	if err != nil {
		return rel, fmt.Sprintf("its directory could not be restricted: %v", err)
	}
	secDescs.record(result, display, plan)
	return "", ""
}

// restoreIndex is an exact, single-writer spill map. Hashes select a chain,
// never decide identity. Heads are fixed size, newest records come first.
// A zero head is empty, so file offsets are stored plus one.
type restoreIndex struct {
	f     *os.File
	seed  maphash.Seed
	heads []int64
	end   int64
}

func newRestoreIndex(dir string) (*restoreIndex, error) { return newRestoreIndexOf(dir, 1<<20) }

// newRestoreIndexOf holds eight bytes for each head in memory.
func newRestoreIndexOf(dir string, heads int) (*restoreIndex, error) {
	f, err := os.CreateTemp(dir, "restore-index-*")
	if err != nil {
		return nil, extsort.WriteError(dir, 0, err)
	}
	return &restoreIndex{f: f, seed: maphash.MakeSeed(), heads: make([]int64, heads)}, nil
}
func (x *restoreIndex) close() { closeRestoreScratchFile(x.f) }
func (x *restoreIndex) bucket(k string) uint64 {
	return maphash.String(x.seed, k) % uint64(len(x.heads))
}
func (x *restoreIndex) put(k, v string) error {
	i := x.bucket(k)
	b := make([]byte, 0, 24+len(k)+len(v))
	for _, n := range []int64{x.heads[i], int64(len(k)), int64(len(v))} {
		b = binary.LittleEndian.AppendUint64(b, uint64(n))
	}
	b = append(append(b, k...), v...)
	if _, err := x.f.Write(b); err != nil {
		return extsort.WriteError(filepath.Dir(x.f.Name()), uint64(len(b)), err)
	}
	x.heads[i] = x.end + 1
	x.end += int64(len(b))
	return nil
}
func (x *restoreIndex) read(pos int64) (next int64, k, v string, err error) {
	var h [24]byte
	if _, err = x.f.ReadAt(h[:], pos-1); err != nil {
		return
	}
	next = int64(binary.LittleEndian.Uint64(h[:]))
	a, b := int64(binary.LittleEndian.Uint64(h[8:])), int64(binary.LittleEndian.Uint64(h[16:]))
	if next < 0 || next >= pos || a < 0 || b < 0 || a > x.end || b > x.end-a {
		return 0, "", "", errors.New("cannot read restore index")
	}
	data := make([]byte, a+b)
	if _, err = x.f.ReadAt(data, pos-1+24); err != nil {
		return
	}
	return next, string(data[:a]), string(data[a:]), nil
}
func (x *restoreIndex) find(key string) (int64, string, error) {
	for pos := x.heads[x.bucket(key)]; pos != 0; {
		next, k, v, err := x.read(pos)
		if err != nil || k == key {
			return pos, v, err
		}
		pos = next
	}
	return 0, "", nil
}
func (x *restoreIndex) get(key string) (string, error) { _, v, e := x.find(key); return v, e }
func (x *restoreIndex) each(ctx context.Context, visit func(string, string) error) error {
	for _, pos := range x.heads {
		for pos != 0 {
			if err := ctx.Err(); err != nil {
				return err
			}
			next, k, v, err := x.read(pos)
			if err != nil {
				return err
			}
			latest, _, err := x.find(k)
			if err != nil {
				return err
			}
			if latest == pos {
				if err := visit(k, v); err != nil {
					return err
				}
			}
			pos = next
		}
	}
	return nil
}

// entrySpool preserves manifest order and allows multiple bounded passes.
// Only complete batches are encoded. Replay expects the exact record count,
// so a short read can never turn a partial restore into a success.
const restoreBatch = 1024

type entrySpool struct {
	dir        string
	f          *os.File
	enc        *gob.Encoder
	writer     *bufio.Writer
	batch      []SnapshotFile
	n, content int
	err        error
	// room, when set, is asked before each write to dir.
	room func(dir string) error
}

func (s *entrySpool) add(f *SnapshotFile) bool {
	if s.err != nil {
		return false
	}
	s.batch = append(s.batch, *f)
	s.n++
	if f.HasContent() {
		s.content++
	}
	if len(s.batch) == restoreBatch {
		s.flush()
	}
	return false
}
func (s *entrySpool) flush() {
	if s.err != nil || len(s.batch) == 0 {
		return
	}
	if s.room != nil {
		if s.err = s.room(s.dir); s.err != nil {
			return
		}
	}
	if s.f == nil {
		s.f, s.err = os.CreateTemp(s.dir, "restore-entries-*")
		if s.err != nil {
			return
		}
		s.writer = bufio.NewWriterSize(s.f, 128<<10)
		s.enc = gob.NewEncoder(s.writer)
	}
	s.err = s.enc.Encode(s.batch)
	s.batch = nil
}
func (s *entrySpool) reset() {
	s.close()
	*s = entrySpool{dir: s.dir, room: s.room}
}
func (s *entrySpool) close() {
	if s.f != nil {
		closeRestoreScratchFile(s.f)
	}
}
func (s *entrySpool) replay(visit func([]SnapshotFile) error) error {
	if s.f == nil && s.err == nil {
		if s.n == 0 {
			return nil
		}
		return visit(s.batch)
	}
	s.flush()
	if s.err == nil {
		s.err = s.writer.Flush()
	}
	if s.err != nil {
		return fmt.Errorf("could not stage snapshot entries. Check free space in the helper state folder and retry: %w", extsort.WriteError(s.dir, 0, s.err))
	}
	if _, err := s.f.Seek(0, 0); err != nil {
		return err
	}
	dec := gob.NewDecoder(bufio.NewReaderSize(s.f, 128<<10))
	for left := s.n; left > 0; {
		var batch []SnapshotFile
		if err := dec.Decode(&batch); err != nil {
			return fmt.Errorf("read staged snapshot entries: %w", err)
		}
		if len(batch) != min(left, restoreBatch) {
			return errors.New("incomplete batch of staged snapshot entries")
		}
		if err := visit(batch); err != nil {
			return err
		}
		left -= len(batch)
	}
	return nil
}

const maxRestoreDetails = 1024

// Keep aggregate counters exact even for a snapshot where every entry fails.
type detailSample struct {
	omitted   int
	protected int
}

func (d *detailSample) trim(items *[]string) {
	if excess := len(*items) - maxRestoreDetails - d.protected; excess > 0 {
		d.omitted += excess
		*items = (*items)[:len(*items)-excess]
	}
}
func newDirectoryPass(order *extsort.Dir, ascending bool) *extsort.Sorter {
	return order.New(4<<20, func(a, b []byte) bool {
		x, y := binary.BigEndian.Uint64(a), binary.BigEndian.Uint64(b)
		if ascending {
			return x < y
		}
		return x > y
	})
}
func queueDirectory(pass *extsort.Sorter, f SnapshotFile, depth int) error {
	data, err := json.Marshal(f)
	if err != nil {
		return err
	}
	return pass.Add(append(binary.BigEndian.AppendUint64(nil, uint64(depth)), data...))
}
func drainDirectories(ctx context.Context, pass *extsort.Sorter, visit func(SnapshotFile) error) error {
	return pass.Drain(func(data []byte) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		var f SnapshotFile
		if len(data) < 8 {
			return errors.New("incomplete directory record")
		}
		if err := json.Unmarshal(data[8:], &f); err != nil {
			return err
		}
		return visit(f)
	})
}

// Keep the existing placement and collision rules. When originals lie
// under the target, index them once so each bounded guard check can look
// up just the relevant originals instead of rescanning the whole manifest.
func guardStagedRestore(ctx context.Context, g *originalsGuard, groups []*entrySpool, junctions []SnapshotJunction, originals originalSource, result *RestoreResult, activity func(string, string), openIndex func(string) (*restoreIndex, error)) error {
	indexFailure := func(err error) error {
		result.Status = "failed"
		result.Code = ResultCodeRestoreOverwriteCheckFailed
		result.Error = fmt.Sprintf("Breeze could not save the list of original file locations. Nothing was restored. Check free space and permissions in the helper state folder and retry. (%v)", err)
		return nil
	}
	var index *restoreIndex
	if g.originalsBeneath {
		var err error
		index, err = openIndex(groups[0].dir)
		if err != nil {
			return indexFailure(err)
		}
		defer index.close()
		var writeErr error
		if err := originals(func(p string) {
			if writeErr != nil || ctx.Err() != nil {
				return
			}
			if activity != nil {
				activity("reading_manifest", "Checking original file locations")
			}
			k, err := g.originalKey(p)
			if err != nil {
				g.noteOriginal(p)
				return
			}
			if g.target.contains(k) {
				writeErr = index.put(k.String(), p)
			}
		}); err != nil {
			return err
		}
		if writeErr != nil {
			return indexFailure(writeErr)
		}
	}
	var finding overwriteFinding
	check := func(paths []string) {
		if activity != nil {
			activity("reading_manifest", "Checking restore destinations")
		}
		f := g.check(paths, func(yield func(string)) error {
			for _, p := range paths {
				k, placed, err := g.destinationKey(p)
				if !placed || err != nil {
					continue
				}
				original, err := index.get(k.String())
				if err != nil {
					return err
				}
				if original != "" {
					yield(original)
				}
			}
			return nil
		})
		if finding.count == 0 && f.count != 0 {
			finding.entry, finding.overwrite = f.entry, f.overwrite
		}
		finding.count += f.count
		if finding.uncheckedErr == nil {
			finding.uncheckedErr = f.uncheckedErr
		}
	}
	for _, group := range groups {
		if err := group.replay(func(batch []SnapshotFile) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			paths := make([]string, len(batch))
			for i, f := range batch {
				paths[i] = restoreSourcePath(f)
			}
			check(paths)
			return nil
		}); err != nil {
			return err
		}
	}
	for _, j := range junctions {
		if err := ctx.Err(); err != nil {
			return err
		}
		check([]string{j.restorePath()})
	}
	if finding.count > 0 {
		result.Code = ResultCodeRestoreWouldOverwriteOriginals
		result.Error = alternateRestoreRefusal(g.targetBase, finding)
	} else if finding.uncheckedErr != nil {
		result.Code = ResultCodeRestoreOverwriteCheckFailed
		result.Error = overwriteCheckFailedRefusal(g.targetBase, finding.uncheckedErr)
	} else {
		return nil
	}
	result.Status = "failed"
	slog.Warn("restore refused by the originals guard", "snapshotId", result.SnapshotID, "targetPath", g.targetBase, "code", result.Code, "entries", finding.count, "error", result.Error)
	return nil
}

func reportRestoreCleanup(err error) {
	if err != nil {
		slog.Warn("Breeze could not remove temporary restore files. The operation result is unchanged. Check the folder permissions and available disk space.", "error", err)
	}
}

func removeRestoreScratch(dir string) {
	reportRestoreCleanup(os.RemoveAll(dir))
}

func closeRestoreScratchFile(f *os.File) {
	closeErr := f.Close()
	err := os.Remove(f.Name())
	if os.IsNotExist(err) {
		err = nil
	}
	reportRestoreCleanup(errors.Join(closeErr, err))
}

// Keep transient indexes separate from resume data. The OS releases the
// ownership lock on a crash, including when another helper is still alive.
func newRestoreScratch(root string) (string, func(), error) {
	dir, err := securefs.CreatePrivateTempDir(root, "restore-run-")
	if err != nil {
		return "", nil, extsort.WriteError(root, 0, err)
	}
	// Publish only after locking. Older sweepers do not recognize this
	// prefix. No rename of a directory containing an open Windows file.
	release, err := AcquireFileLock(filepath.Join(dir, "owner"))
	if err == nil {
		err = os.WriteFile(filepath.Join(dir, "ready"), nil, 0600)
		if err != nil {
			release()
		}
	}
	if err != nil {
		removeRestoreScratch(dir)
		return "", nil, extsort.WriteError(root, 0, err)
	}
	return dir, func() { release(); removeRestoreScratch(dir) }, nil
}

// CleanupRestoreScratch reclaims interrupted runs. It may take minutes, and is
// safe beside running commands: a live run holds the lock of its folder.
func CleanupRestoreScratch(configured string) {
	cleanupRestoreScratch(configured, os.TempDir())
}

func cleanupRestoreScratch(configured, temp string) {
	if configured == "" || !filepath.IsAbs(configured) {
		return
	}
	sweepLegacyVerifyFiles(temp)
	root := filepath.Join(configured, "restore-work")
	if _, err := os.Lstat(root); os.IsNotExist(err) {
		return
	}
	if err := securefs.EnsurePrivateDir(root); err != nil {
		slog.Warn("Breeze could not check for temporary restore files. Check permissions in the helper state folder.", "error", err)
		return
	}
	sweepRestoreScratch(root)
}

// A stopped restore can leave many staged objects. Scan a page at a time.
func restoreScratchEntries(dir *os.Root) iter.Seq[os.DirEntry] {
	return func(yield func(os.DirEntry) bool) {
		f, err := dir.Open(".")
		if err != nil {
			return
		}
		defer func() { _ = f.Close() }() // Read-only directory listing.
		for {
			entries, err := f.ReadDir(128)
			for _, entry := range entries {
				if !yield(entry) {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}
}

func sweepRestoreScratch(root string) {
	// Older helpers placed CreateTemp files directly in these folders.
	matches := func(name, prefix string) bool {
		suffix, ok := strings.CutPrefix(name, prefix)
		return ok && suffix != "" && strings.Trim(suffix, "0123456789abcdef") == ""
	}
	checked, err := securefs.PrivateDirInfo(root)
	if err != nil {
		return
	}
	leaf, err := os.OpenRoot(root)
	if err != nil {
		return
	}
	defer func() { _ = leaf.Close() }() // Directory handles have no buffered writes.
	if verifySpoolRoot(leaf, checked) != nil {
		return
	}
	// Legacy helpers may still be finishing a seven-day restore.
	cutoff := time.Now().Add(-8 * 24 * time.Hour)
	remove := func(parent *os.Root, name string) bool {
		if err := parent.RemoveAll(name); err != nil {
			slog.Warn("Breeze could not remove temporary restore files. It will retry on the next restore.", "error", err)
			return false
		}
		return true
	}
	var sweep func(*os.Root, int)
	sweep = func(parent *os.Root, depth int) {
		for e := range restoreScratchEntries(parent) {
			name := e.Name()
			if depth == 3 && !matches(name, "restore-index-") {
				continue
			}
			info, err := parent.Lstat(name)
			if err != nil || info.Mode()&os.ModeSymlink != 0 || isReparsePoint(info) {
				continue
			}
			old := info.ModTime().Before(cutoff)
			if info.Mode().IsRegular() {
				if old && ((depth == 0 && matches(name, "restore-entries-")) || ((depth == 0 || depth == 3) && matches(name, "restore-index-"))) {
					remove(parent, name)
				}
				continue
			}
			if !info.IsDir() || depth == 3 {
				continue
			}
			child, err := parent.OpenRoot(name)
			if err != nil {
				continue
			}
			if verifySpoolRoot(child, info) != nil {
				_ = child.Close()
				continue
			}
			discard := false
			switch {
			case depth > 0 || name == "staging":
				sweep(child, depth+1)
			case matches(name, "restore-order-"), matches(name, restoreTestPrefix+"-"):
				discard = old
			case matches(name, "restore-scratch-") || matches(name, "restore-run-"):
				discard = restoreScratchAbandoned(child, filepath.Join(root, name), old)
			}
			var size int64
			if discard {
				size = scratchBytes(child)
				// The marks go last, so an interrupted sweep can be repeated.
				for e := range restoreScratchEntries(child) {
					if e.Name() != "owner" && e.Name() != "ready" && !remove(child, e.Name()) {
						discard = false
					}
				}
			}
			_ = child.Close()
			if depth == 1 {
				removeEmptyStage(leaf, parent, name)
			}
			if discard && remove(parent, name) {
				logReclaimed(name, size, info.ModTime())
			}
		}
	}
	sweep(leaf, 0)
}

func restoreScratchAbandoned(dir *os.Root, path string, old bool) bool {
	ready, err := dir.Lstat("ready")
	if err != nil {
		if !old || !os.IsNotExist(err) {
			return false
		}
	} else if !ready.Mode().IsRegular() || isReparsePoint(ready) {
		return false
	}
	if _, err := dir.Lstat("owner"); err != nil {
		return old && os.IsNotExist(err)
	}
	release, err := acquireFileLock(filepath.Join(path, "owner"), func() (*os.File, error) {
		return securefs.OpenRegularInRoot(dir, "owner", true)
	})
	if err != nil {
		return false
	}
	release()
	return true
}

// The snapshot parent is shared by every selection and target. Serialize
// its creation with empty-directory removal. The keyed folder itself
// keeps its parent alive throughout a restore, including between retries.
func ensureRestoreStage(ctx context.Context, root, stage string) error {
	staging := filepath.Join(root, "staging")
	if err := securefs.EnsurePrivateDir(staging); err != nil {
		return err
	}
	for {
		release, err := AcquireFileLock(filepath.Join(root, "staging.lock"))
		if err == nil {
			defer release()
			return securefs.EnsurePrivateDir(stage)
		}
		if !errors.Is(err, ErrLockBusy) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func pruneStageParent(root, name string) {
	info, err := securefs.PrivateDirInfo(root)
	if err != nil {
		return
	}
	leaf, err := os.OpenRoot(root)
	if err != nil {
		return
	}
	defer func() { _ = leaf.Close() }()
	if verifySpoolRoot(leaf, info) != nil {
		return
	}
	stage, err := leaf.Lstat("staging")
	if err != nil || !stage.IsDir() || isReparsePoint(stage) {
		return
	}
	parent, err := leaf.OpenRoot("staging")
	if err != nil {
		return
	}
	defer func() { _ = parent.Close() }()
	if verifySpoolRoot(parent, stage) == nil {
		removeEmptyStage(leaf, parent, name)
	}
}

func removeEmptyStage(leaf, parent *os.Root, name string) {
	release, err := acquireFileLockInRoot(leaf, "staging.lock", filepath.Join(leaf.Name(), "staging.lock"))
	if err != nil {
		return
	}
	defer release()
	info, err := parent.Lstat(name)
	if err != nil || !info.IsDir() || isReparsePoint(info) {
		return
	}
	// Never recursively remove another selection or a resumable journal.
	if parent.Remove(name) == nil {
		logReclaimed(name, 0, info.ModTime())
	}
}

func logReclaimed(name string, size int64, modified time.Time) {
	slog.Info("Breeze removed an unused backup work folder.", "folder", name, "bytes", size, "age", max(time.Duration(0), time.Since(modified)).Round(time.Second))
}

// Count regular files through pinned directories without following links.
func scratchBytes(dir *os.Root) int64 {
	var size int64
	for e := range restoreScratchEntries(dir) {
		info, err := dir.Lstat(e.Name())
		if err != nil || isReparsePoint(info) {
			continue
		}
		if info.Mode().IsRegular() {
			size += info.Size()
		} else if info.IsDir() {
			child, err := dir.OpenRoot(e.Name())
			if err == nil {
				if verifySpoolRoot(child, info) == nil {
					size += scratchBytes(child)
				}
				_ = child.Close()
			}
		}
	}
	return size
}

// Legacy os.CreateTemp("", "verify-file-*") used a decimal uint32 suffix.
// Check individual files only. The system temp folder may be shared.
func sweepLegacyVerifyFiles(temp string) {
	if !filepath.IsAbs(temp) {
		return
	}
	temp, err := filepath.EvalSymlinks(temp)
	if err != nil {
		return
	}
	info, err := os.Lstat(temp)
	if err != nil || !info.IsDir() || isReparsePoint(info) {
		return
	}
	root, err := os.OpenRoot(temp)
	if err != nil {
		return
	}
	defer func() { _ = root.Close() }()
	if opened, err := root.Stat("."); err != nil || !os.SameFile(info, opened) {
		return
	}
	cutoff := time.Now().Add(-24 * time.Hour)
	removed := 0
	for entry := range restoreScratchEntries(root) {
		name := entry.Name()
		suffix, ok := strings.CutPrefix(name, "verify-file-")
		if !ok {
			stem, found := strings.CutSuffix(name, ".json")
			if !found {
				continue
			}
			suffix, ok = strings.CutPrefix(stem, "verify-manifest-")
			if !ok {
				continue
			}
		}
		n, err := strconv.ParseUint(suffix, 10, 32)
		if err != nil || strconv.FormatUint(n, 10) != suffix {
			continue
		}
		first, err := root.Lstat(name)
		if err != nil || !first.Mode().IsRegular() || isReparsePoint(first) || !first.ModTime().Before(cutoff) {
			continue
		}
		file, err := securefs.OpenRegularInRoot(root, name, false)
		if err != nil {
			continue
		}
		current, err := file.Stat()
		remove := err == nil && os.SameFile(first, current) && current.ModTime().Before(cutoff) && ownedVerifyTemp(file, current)
		if file.Close() != nil || !remove {
			continue
		}
		if err := root.Remove(name); err == nil {
			removed++
		} else if !os.IsNotExist(err) {
			slog.Warn("Breeze could not remove an old verification file. It will try again when the backup helper restarts.", "error", err)
		}
	}
	if removed > 0 {
		slog.Info("Breeze removed old verification files.", "files", removed)
	}
}
