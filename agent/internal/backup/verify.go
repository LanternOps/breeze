package backup

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/manifestsource"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// VerifyResult holds the outcome of a backup integrity check.
type VerifyResult struct {
	SnapshotID    string `json:"snapshotId"`
	Status        string `json:"status"` // passed, failed, partial
	FilesVerified int    `json:"filesVerified"`
	// FilesSizeOnly counts files verified by size only because the manifest
	// carried no checksum for them (an older manifest, or a checksum that
	// failed to compute at backup time). Non-zero means "passed" is weaker than
	// a full checksum verification — size-only can't catch same-size bit-rot.
	FilesSizeOnly int `json:"filesSizeOnly,omitempty"`
	FilesFailed   int `json:"filesFailed"`
	// FilesIncomplete is the number of files the BACKUP run could not upload,
	// read from the manifest's incompleteFiles (#6350). These files are absent
	// from the manifest's file list, so verification can never observe them
	// directly — without this the check walks only what was stored, finds it
	// all present, and reports `passed` with zero failures on a restore point
	// that is knowingly missing data. Non-zero forces Status off `passed`.
	FilesIncomplete int `json:"filesIncomplete,omitempty"`
	// FilesUnchecked is the number of files the run never reached a verdict
	// on because its time budget ran out (#6598), its storage session ended
	// (Code storage_session_lost), or this computer had no room for them or
	// blocked the temporary file. Non-zero means Status is never `passed`
	// and Error says how far the run got and why.
	FilesUnchecked     int      `json:"filesUnchecked,omitempty"`
	SizeBytes          int64    `json:"sizeBytes"`
	DurationMs         int64    `json:"durationMs"`
	FailedFiles        []string `json:"failedFiles,omitempty"`
	FailedFilesOmitted int      `json:"failedFilesOmitted,omitempty"`
	WarningsOmitted    int      `json:"warningsOmitted,omitempty"`
	// Warnings carries advisory notes that did not fail a file — currently
	// only a size/checksum mismatch on a Volatile entry (#5581): the source
	// kept changing while it was backed up, so the manifest describes the
	// last pre-upload measurement rather than any single instant, and a
	// mismatch against it is expected rather than corruption.
	Warnings []string `json:"warnings,omitempty"`
	Error    string   `json:"error,omitempty"`
	// Code: see RestoreResult.Code.
	Code string `json:"code,omitempty"`
}

// TestRestoreResult holds the outcome of a test restore operation.
type TestRestoreResult struct {
	SnapshotID    string `json:"snapshotId"`
	Status        string `json:"status"`
	FilesVerified int    `json:"filesVerified"`
	FilesFailed   int    `json:"filesFailed"`
	// FilesUnchecked — see VerifyResult.FilesUnchecked.
	FilesUnchecked     int      `json:"filesUnchecked,omitempty"`
	SizeBytes          int64    `json:"sizeBytes"`
	RestoreTimeSeconds int      `json:"restoreTimeSeconds"`
	RestorePath        string   `json:"restorePath"`
	CleanedUp          bool     `json:"cleanedUp"`
	FailedFiles        []string `json:"failedFiles,omitempty"`
	FailedFilesOmitted int      `json:"failedFilesOmitted,omitempty"`
	WarningsOmitted    int      `json:"warningsOmitted,omitempty"`
	// Warnings carries advisory notes that did not fail a file — see
	// VerifyResult.Warnings.
	Warnings []string `json:"warnings,omitempty"`
	Error    string   `json:"error,omitempty"`
	// Code: see RestoreResult.Code.
	Code string `json:"code,omitempty"`
}

// VerifyIntegrity checks a snapshot's manifest and validates each file
// can be downloaded and read from the provider.
func VerifyIntegrity(provider providers.BackupProvider, snapshotID string) (*VerifyResult, error) {
	return VerifyIntegrityContext(context.Background(), provider, snapshotID)
}

func VerifyIntegrityContext(ctx context.Context, provider providers.BackupProvider, snapshotID string) (*VerifyResult, error) {
	return VerifyIntegrityWithOptions(ctx, provider, snapshotID, VerifyOptions{})
}

// VerifyIntegrityWithOptions is VerifyIntegrityContext with progress
// reporting and an overall time budget (see VerifyOptions). Objects are
// downloaded verifyDownloadConcurrency at a time, each bounded by a per-file
// deadline, so one stalled transfer fails only its own file (#6598).
func VerifyIntegrityWithOptions(ctx context.Context, provider providers.BackupProvider, snapshotID string, opts VerifyOptions) (*VerifyResult, error) {
	start := time.Now()
	result, err := verifyIntegrity(ctx, provider, snapshotID, opts)
	if isNoRoom(err) { // for the manifest or the list of files, so before the first file
		result = &VerifyResult{SnapshotID: snapshotID, Status: "partial", Error: nothingChecked(err, opts.WorkRoot, "the check"),
			DurationMs: time.Since(start).Milliseconds()}
		err = nil
	}
	return result, err
}

func verifyIntegrity(ctx context.Context, provider providers.BackupProvider, snapshotID string, opts VerifyOptions) (*VerifyResult, error) {
	start := time.Now()
	result := &VerifyResult{SnapshotID: snapshotID}

	if err := ctx.Err(); err != nil {
		result.DurationMs = time.Since(start).Milliseconds()
		return result, err
	}
	runCtx, endRun, stopRun := opts.runContext(ctx)
	defer stopRun()

	// Download and parse manifest. With an integrity expectation in attested
	// mode its bytes must match the snapshot attestation before they are
	// decoded; no object is read otherwise.
	operationRoot, ephemeral, err := prepareRestoreWorkRoot(opts.WorkRoot)
	if err != nil {
		return result, err
	}
	if ephemeral {
		defer removeRestoreScratch(operationRoot)
	}
	scratch, release, err := newRestoreScratch(operationRoot)
	if err != nil {
		return result, err
	}
	defer release()
	entries := entrySpool{dir: scratch, room: listReserve.left}
	defer entries.close()
	snapshot, manifestWarnings, failure, code, err := downloadVerifyManifest(ctx, runCtx, provider, snapshotID, scratch, opts, listReserve, &entries)
	if err != nil {
		result.DurationMs = time.Since(start).Milliseconds()
		return result, err
	}
	if failure != "" {
		result.Status = "failed"
		result.Error = failure
		result.Code = code
		result.DurationMs = time.Since(start).Milliseconds()
		return result, nil
	}
	result.Warnings = append(result.Warnings, unattestedVerifyWarnings(opts.Integrity)...)
	result.Warnings = append(result.Warnings, manifestWarnings...)
	var failures, warnings detailSample
	warnings.protected = len(result.Warnings)
	defer func() { result.FailedFilesOmitted = failures.omitted; result.WarningsOmitted = warnings.omitted }()

	// Verify each file by downloading through the provider, several at once.
	// Each worker writes only its own outcomes[i]; runFileChecks returns after
	// every worker has finished, and the tally below walks outcomes in
	// manifest order so failed files and warnings are reported
	// deterministically.
	finished := 0
	var left leftOut
	err = entries.replay(func(files []SnapshotFile) error {
		if runCtx.Err() != nil {
			return runCtx.Err()
		}

		providers.PrepareDownloads(provider, contentKeys(files))
		outcomes := make([]fileCheckOutcome, len(files))

		runFileChecks(runCtx, len(files), func(i int) {
			outcomes[i] = verifySnapshotFile(runCtx, provider, files[i], opts.Integrity, scratch)
			if outcomes[i].endsRun != nil {
				endRun(outcomes[i].endsRun)
			}
		}, func(i int) {
			if outcomes[i].interrupted() {
				return
			}
			finished++
			if opts.Progress != nil {
				opts.Progress(finished, entries.n)
			}
		})

		for i, o := range outcomes {
			switch o.state {
			case fileVerified:
				result.FilesVerified++
				result.SizeBytes += o.size
				if o.sizeOnly {
					result.FilesSizeOnly++
				}
				result.Warnings = append(result.Warnings, o.warnings...)
			case fileFailed:
				result.FilesFailed++
				result.FailedFiles = append(result.FailedFiles, files[i].BackupPath)
				if result.Code == "" {
					result.Code = o.code
				}
			case fileNotChecked:
				if o.leftOut != nil {
					left.add(o.leftOut, files[i].Size)
				}
			}
		}

		failures.trim(&result.FailedFiles)
		warnings.trim(&result.Warnings)
		return nil
	})
	if err != nil && err != runCtx.Err() {
		return result, err
	}
	if err := ctx.Err(); err != nil {
		result.DurationMs = time.Since(start).Milliseconds()
		return result, err
	}
	result.FilesUnchecked = entries.content - result.FilesVerified - result.FilesFailed

	// Determine status
	result.FilesIncomplete = snapshot.IncompleteFiles
	total := result.FilesVerified + result.FilesFailed
	sessionLost := sessionLostCause(runCtx)
	switch {
	case sessionLost != nil:
		// The storage session ended mid-run; the files it did not reach are
		// unchecked, not failed. Never `passed`.
		if result.FilesVerified == 0 {
			result.Status = "failed"
		} else {
			result.Status = "partial"
		}
		result.Code = ResultCodeStorageSessionLost
		result.Error = joinSentences(sessionLostMessage("verification", sessionLost,
			result.FilesVerified, result.FilesFailed, entries.content), left.message(opts.WorkRoot, "the check", 0))
		log.Warn("verification stopped: storage session ended; reporting partial counts",
			"phase", "verify", "snapshotId", snapshotID,
			"filesVerified", result.FilesVerified, "filesFailed", result.FilesFailed,
			"filesUnchecked", result.FilesUnchecked, "error", sessionLost.Error())
	case result.FilesUnchecked > left.total():
		// Otherwise only the run's own time budget leaves more files unchecked
		// without an error (a caller cancel returned above). Never `passed`:
		// part of the snapshot was not looked at.
		if result.FilesVerified == 0 {
			result.Status = "failed"
		} else {
			result.Status = "partial"
		}
		result.Error = joinSentences(timeBudgetMessage("verification", opts.TimeBudget,
			result.FilesVerified, result.FilesFailed, entries.content), left.message(opts.WorkRoot, "the check", 0))
		log.Warn("verification stopped at its time budget; reporting partial counts",
			"phase", "verify", "snapshotId", snapshotID,
			"filesVerified", result.FilesVerified, "filesFailed", result.FilesFailed,
			"filesUnchecked", result.FilesUnchecked)
	case left.total() > 0:
		result.Status = left.status(result.FilesVerified, result.FilesFailed)
		result.Error = left.message(opts.WorkRoot, "the check", result.FilesFailed)
		left.log("verify", snapshotID, scratch)
	case total == 0:
		result.Status = "failed"
		result.Error = "no files in snapshot"
	case result.FilesFailed == 0:
		result.Status = "passed"
	case result.FilesVerified == 0:
		result.Status = "failed"
	default:
		result.Status = "partial"
	}

	// A snapshot whose backup run could not upload every file is an incomplete
	// restore point, however clean the stored objects are. Downgrade `passed`
	// and say what is missing, so an operator is not told a snapshot is
	// verified when files are known to be absent from it (#6350).
	if snapshot.IncompleteFiles > 0 {
		if result.Status == "passed" {
			result.Status = "partial"
		}
		result.Warnings = append([]string{incompleteSnapshotWarning(snapshot)}, result.Warnings...)
		log.Warn("snapshot manifest reports files that never uploaded; verification cannot be a pass",
			"phase", "verify", "snapshotId", snapshotID,
			"incompleteFiles", snapshot.IncompleteFiles,
			"filesVerified", result.FilesVerified)
	}

	result.DurationMs = time.Since(start).Milliseconds()
	return result, nil
}

// verifySnapshotFile checks one manifest entry's object against the manifest.
// Runs on a runFileChecks worker goroutine. The bytes are measured as they
// arrive; only a provider that cannot stream goes through a temporary file.
//
// Reading proves presence; the content check catches SILENT corruption
// (bit-rot, truncation, substitution) too. Size is always checked and the
// SHA-256 whenever the manifest carries one; an entry without one counts as
// size-only via FilesSizeOnly. In attested mode (e) both are exact, a
// Volatile entry is not excused and an entry without a checksum fails
// (integrity.CheckStoredBytes).
func verifySnapshotFile(ctx context.Context, provider providers.BackupProvider, file SnapshotFile, e *integrity.Expectation, scratch string) fileCheckOutcome {
	if !file.HasContent() {
		// Content-less entry (symlink/directory): no uploaded object to
		// verify — see SnapshotFile.HasContent's doc comment.
		return fileCheckOutcome{state: fileSkipped}
	}
	if _, ok := providers.Streamer(provider); ok {
		deadline := downloadDeadline(file.Size)
		stream := func(ctx context.Context, p providers.ObjectStreamer, key string, start func() io.Writer) error {
			return withDeadline(ctx, deadline, func(ctx context.Context) error { return p.StreamObject(ctx, key, start) })
		}
		check, size, warnings, err := integrity.StreamCheckedVia(ctx, stream, provider, file.BackupPath, storedBytes(file), e)
		return checkedOutcome(ctx, "verify", file, check, size, warnings, err, e)
	}
	dest, err := integrity.StagingPath(scratch)
	if err != nil {
		log.Warn("temp file name failed", "phase", "verify", "backupPath", file.BackupPath, "error", err.Error())
		return fileCheckOutcome{state: fileFailed}
	}
	return checkedFileOutcome(ctx, "verify", provider, file, dest, scratch, e)
}

// checkedFileOutcome downloads file's object into dest, a new file somewhere
// under root (bounded by the per-file deadline), checks it against the entry
// and removes it again. A vault copy that fails the check with an expectation
// present is replaced by primary storage's copy, with a warning.
func checkedFileOutcome(ctx context.Context, phase string, provider providers.BackupProvider, file SnapshotFile, dest, root string, e *integrity.Expectation) fileCheckOutcome {
	release, err := workDrive.take(ctx, root, dest, file.Size)
	if err != nil {
		if ctx.Err() != nil {
			return fileCheckOutcome{state: fileNotChecked}
		}
		return leftOutOutcome(phase, file, err)
	}
	defer release()
	defer func() { _ = os.Remove(dest) }() // the run removes root as well
	deadline := downloadDeadline(file.Size)
	var dlErr error // the last one: a failed vault copy's error can hide it
	dl := func(ctx context.Context, p providers.BackupProvider, key, local string) error {
		dlErr = downloadWithDeadline(ctx, p, key, local, deadline)
		return dlErr
	}
	fileCtx, stop := fileReserve.watch(ctx, root)
	defer stop()
	check, warnings, err := integrity.DownloadCheckedVia(fileCtx, dl, provider, file.BackupPath, dest, storedBytes(file), e)
	if ctx.Err() == nil && err != nil {
		why := localCause(err, root)
		if why == nil {
			why = localCause(dlErr, root)
		}
		// A complete object has its verdict, however full the drive is now.
		if integrity.FailureCode(err) == "" && isNoRoom(context.Cause(fileCtx)) {
			why = errNoRoom
		}
		if why != nil {
			return leftOutOutcome(phase, file, why)
		}
	}
	size := file.Size
	if info, statErr := os.Stat(dest); statErr == nil {
		size = info.Size()
	}
	return checkedOutcome(ctx, phase, file, check, size, warnings, err, e)
}

// checkedOutcome is the outcome of one object's download and check.
func checkedOutcome(ctx context.Context, phase string, file SnapshotFile, check integrity.CheckResult, size int64, warnings []string, err error, e *integrity.Expectation) fileCheckOutcome {
	if ctx.Err() != nil {
		// The run ended (caller cancel, time budget or a lost session)
		// mid-download: no verdict on this file either way.
		logInterruptedDownload(phase, file.BackupPath, err)
		return fileCheckOutcome{state: fileNotChecked}
	}
	if endsVerifyRun(err) {
		// The storage session ended: no verdict on this file, and none
		// possible for any later one. The caller ends the run and logs it
		// once; a per-file WARN here was one line per remaining file.
		log.Debug("storage session lost; ending the run with this file unchecked", "phase", phase,
			"backupPath", file.BackupPath, "error", err.Error())
		return fileCheckOutcome{state: fileNotChecked, endsRun: err}
	}
	if err != nil {
		log.Warn("download or content check failed", "phase", phase, "backupPath", file.BackupPath,
			"code", integrity.FailureCode(err), "error", err.Error())
		return fileCheckOutcome{state: fileFailed, code: integrityResultCode(e, err)}
	}
	outcome := fileCheckOutcome{state: fileVerified, size: size, sizeOnly: check.SizeOnly, warnings: warnings}
	if check.Warning != "" {
		outcome.warnings = append(outcome.warnings, fmt.Sprintf("%s: %s", file.BackupPath, check.Warning))
		log.Warn("volatile file differs from its manifest entry (advisory, not a failure)", "phase", phase, "backupPath", file.BackupPath)
	}
	return outcome
}

// leftOutOutcome: the run logs the total once, a snapshot can have millions
// of files.
func leftOutOutcome(phase string, file SnapshotFile, why error) fileCheckOutcome {
	log.Debug("file left unchecked because of this computer", "phase", phase, "backupPath", file.BackupPath, "error", why.Error())
	return fileCheckOutcome{state: fileNotChecked, leftOut: why}
}

// unattestedVerifyLabel marks a verification or test restore whose bytes
// were not checked against a snapshot attestation.
const unattestedVerifyLabel = "unattested snapshot: files were not checked against a snapshot attestation"

func unattestedVerifyWarnings(e *integrity.Expectation) []string {
	if e.UnattestedWarning() == "" {
		return nil
	}
	return []string{unattestedVerifyLabel}
}

// downloadVerifyManifest downloads and decodes the snapshot manifest for a
// verify or test restore into workDir ("" = the OS temp dir). A problem that
// ends the run with a failed result is returned as failure (the result's
// Error); err is set only when the caller's ctx ended or when the drive has
// no room for the manifest beside the reserve (isNoRoom).
func downloadVerifyManifest(ctx, runCtx context.Context, provider providers.BackupProvider, snapshotID, workDir string, opts VerifyOptions, room reserve, sinks ...*entrySpool) (snapshot *Snapshot, warnings []string, failure, code string, err error) {
	if err := opts.Integrity.CheckSnapshot(snapshotID); err != nil {
		return nil, nil, err.Error(), "", nil
	}
	manifestKey := path.Join(snapshotRootDir, snapshotID, snapshotManifestKey)
	if err := room.check(workDir, 0); err != nil {
		return nil, nil, "", "", err
	}
	fetchCtx, stop := room.watch(runCtx, workDir)
	defer stop()
	src, warnings, dlErr := openVerifiedManifest(fetchCtx, provider, snapshotID, manifestKey, workDir, opts.Integrity, room.check)
	if dlErr == nil {
		defer src.Close()
		_, dlErr = src.File()
	}
	if dlErr != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, nil, "", "", ctxErr
		}
		if isNoRoom(dlErr) {
			return nil, nil, "", "", dlErr
		}
		damaged := integrity.FailureCode(dlErr) != "" || errors.Is(dlErr, manifestsource.ErrInvalid)
		if cause := context.Cause(fetchCtx); runCtx.Err() == nil && !damaged && isNoRoom(cause) {
			return nil, nil, "", "", cause
		}
		if endsVerifyRun(dlErr) {
			return nil, nil, fmt.Sprintf("storage session ended before the snapshot manifest finished downloading: %v", dlErr), ResultCodeStorageSessionLost, nil
		}
		if integrity.FailureCode(dlErr) != "" {
			return nil, nil, fmt.Sprintf("snapshot manifest does not match its attestation: %v", dlErr), integrity.FailureCode(dlErr), nil
		}
		if errors.Is(dlErr, manifestsource.ErrInvalid) {
			return nil, nil, dlErr.Error(), manifestsource.ErrInvalid.Error(), nil
		}
		return nil, nil, manifestDownloadError(runCtx, opts, dlErr), "", nil
	}

	if err := ctx.Err(); err != nil {
		return nil, nil, "", "", err
	}
	var keep func(*SnapshotFile) bool
	var reset func()
	if len(sinks) > 0 {
		// The list of entries takes about as much room as the manifest.
		if err := room.check(workDir, src.LogicalSize()); err != nil {
			return nil, nil, "", "", err
		}
		keep, reset = sinks[0].add, sinks[0].reset
	}
	decoded, decodeErr := decodeManifestWithReset(src, keep, reset)
	if decodeErr != nil {
		return nil, nil, fmt.Sprintf("invalid manifest JSON: %v", decodeErr), "", nil
	}
	return decoded, warnings, "", "", nil
}

// maxVerifyIncompletePathsReported caps how many missing source paths the
// warning names; the manifest itself already caps what it stores.
const maxVerifyIncompletePathsReported = 5

// incompleteSnapshotWarning renders the manifest's recorded upload failures as
// an operator-readable warning line.
func incompleteSnapshotWarning(snapshot *Snapshot) string {
	msg := fmt.Sprintf("%d file(s) never uploaded during the backup run and are absent from this snapshot", snapshot.IncompleteFiles)
	names := snapshot.IncompleteFilePaths
	if len(names) == 0 {
		return msg
	}
	shown := names
	if len(shown) > maxVerifyIncompletePathsReported {
		shown = shown[:maxVerifyIncompletePathsReported]
	}
	msg += ": " + strings.Join(shown, "; ")
	if len(names) > len(shown) {
		msg += fmt.Sprintf(" (+%d more)", len(names)-len(shown))
	}
	return msg
}

// errString renders an error for a structured log attribute. The log shipper
// JSON-marshals attrs and a raw error marshals to {}, so errors are logged as
// strings. Used where the error may be nil (a stat that returned nil info
// without an error), which err.Error() would panic on.
func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

const restoreTestPrefix = "breeze-restore-test"

// TestRestore downloads a snapshot to a private directory beneath workRoot and
// verifies each file. workRoot must be the privileged agent data directory.
// progressFn is called after each manifest entry with (current, total) counts. Can be nil.
func TestRestore(provider providers.BackupProvider, snapshotID, workRoot string, progressFn func(current, total int)) (*TestRestoreResult, error) {
	return TestRestoreContext(context.Background(), provider, snapshotID, workRoot, progressFn)
}

func TestRestoreContext(ctx context.Context, provider providers.BackupProvider, snapshotID, workRoot string, progressFn func(current, total int)) (*TestRestoreResult, error) {
	return TestRestoreWithOptions(ctx, provider, snapshotID, workRoot, VerifyOptions{Progress: progressFn})
}

// TestRestoreWithOptions is TestRestoreContext with an overall time budget
// (see VerifyOptions). Like VerifyIntegrityWithOptions it downloads several
// objects at once, each bounded by a per-file deadline (#6598).
func TestRestoreWithOptions(ctx context.Context, provider providers.BackupProvider, snapshotID, workRoot string, opts VerifyOptions) (*TestRestoreResult, error) {
	result, err := testRestore(ctx, provider, snapshotID, workRoot, opts)
	if isNoRoom(err) { // see VerifyIntegrityWithOptions
		result = &TestRestoreResult{SnapshotID: snapshotID, Status: "partial", CleanedUp: true, Error: nothingChecked(err, workRoot, "the test restore")}
		err = nil
	}
	return result, err
}

func testRestore(ctx context.Context, provider providers.BackupProvider, snapshotID, workRoot string, opts VerifyOptions) (*TestRestoreResult, error) {
	start := time.Now()
	result := &TestRestoreResult{SnapshotID: snapshotID}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	if err := validateSnapshotID(snapshotID); err != nil {
		return nil, err
	}
	operationRoot, ephemeral, err := prepareRestoreWorkRoot(workRoot)
	if err != nil {
		return nil, fmt.Errorf("prepare test-restore work root: %w", err)
	}
	if ephemeral {
		defer removeRestoreScratch(operationRoot)
	}
	runCtx, endRun, stopRun := opts.runContext(ctx)
	defer stopRun()

	// Download and parse manifest (checked against the snapshot attestation
	// in attested mode before it is decoded).
	scratch, release, err := newRestoreScratch(operationRoot)
	if err != nil {
		return result, err
	}
	defer release()
	entries := entrySpool{dir: scratch, room: fileReserve.left}
	defer entries.close()
	snapshot, manifestWarnings, failure, code, err := downloadVerifyManifest(ctx, runCtx, provider, snapshotID, scratch, opts, fileReserve, &entries)
	if err != nil {
		return result, err
	}
	if failure != "" {
		result.Status = "failed"
		result.Error = failure
		result.Code = code
		return result, nil
	}
	result.Warnings = append(result.Warnings, unattestedVerifyWarnings(opts.Integrity)...)
	result.Warnings = append(result.Warnings, manifestWarnings...)
	var failures, warnings detailSample
	warnings.protected = len(result.Warnings)
	defer func() { result.FailedFilesOmitted = failures.omitted; result.WarningsOmitted = warnings.omitted }()

	// Inside the run's own directory, so the sweep at helper start also finds
	// what an interrupted test restore left behind.
	restoreDir, err := os.MkdirTemp(scratch, restoreTestPrefix+"-")
	if err != nil {
		if isNoRoom(err) {
			return result, err
		}
		result.Status = "failed"
		result.Error = fmt.Sprintf("failed to create restore dir: %v", err)
		return result, nil
	}
	if err := os.Chmod(restoreDir, 0o700); err != nil {
		removeRestoreScratch(restoreDir)
		return nil, fmt.Errorf("restrict test-restore directory: %w", err)
	}
	result.RestorePath = restoreDir

	cleanup := func() {
		if cleanErr := os.RemoveAll(restoreDir); cleanErr != nil {
			log.Warn("cleanup failed", "phase", "restore", "path", restoreDir, "error", cleanErr.Error())
			result.CleanedUp = false
		} else {
			result.CleanedUp = true
		}
	}

	// Resolve every destination up front, serially, so concurrent workers
	// never share one: two entries that resolve to the same path (a
	// case-only difference on a case-insensitive volume) would otherwise
	// race on a single file and fail each other's checks.
	finished := 0
	var left leftOut
	claims, err := newRestoreIndex(scratch)
	if err != nil {
		cleanup()
		return result, err
	}
	defer claims.close()
	offset := 0
	var claimErr error
	err = entries.replay(func(files []SnapshotFile) error {
		if runCtx.Err() != nil {
			return runCtx.Err()
		}

		var destPaths []string
		var pathErrs []error
		if claimErr == nil {
			claimErr = fileReserve.left(scratch)
		}
		if claimErr == nil {
			destPaths, pathErrs, claimErr = claimDestinations(restoreDir, files, offset, claims)
		}
		if isNoRoom(claimErr) { // for the list of destinations: leave out the rest
			for _, f := range files {
				if f.HasContent() {
					left.add(errNoRoom, f.Size)
				}
			}
			return nil
		}
		if claimErr != nil {
			return claimErr
		}
		offset += len(files)
		providers.PrepareDownloads(provider, contentKeys(files))

		// Restore each file, several at once. Workers write only their own
		// outcomes[i]; the tally walks outcomes in manifest order.
		outcomes := make([]fileCheckOutcome, len(files))

		runFileChecks(runCtx, len(files), func(i int) {
			outcomes[i] = restoreSnapshotFile(runCtx, provider, files[i], destPaths[i], restoreDir, pathErrs[i], opts.Integrity)
			if outcomes[i].endsRun != nil {
				endRun(outcomes[i].endsRun)
			}
		}, func(i int) {
			if outcomes[i].interrupted() {
				return
			}
			finished++
			if opts.Progress != nil {
				opts.Progress(finished, entries.n)
			}
		})

		for i, o := range outcomes {
			switch o.state {
			case fileVerified:
				result.FilesVerified++
				result.SizeBytes += o.size
				result.Warnings = append(result.Warnings, o.warnings...)
			case fileFailed:
				result.FilesFailed++
				result.FailedFiles = append(result.FailedFiles, files[i].BackupPath)
				if result.Code == "" {
					result.Code = o.code
				}
			case fileNotChecked:
				if o.leftOut != nil {
					left.add(o.leftOut, files[i].Size)
				}
			}
		}

		failures.trim(&result.FailedFiles)
		warnings.trim(&result.Warnings)
		return nil
	})
	if err != nil && err != runCtx.Err() {
		cleanup()
		return result, err
	}
	if err := ctx.Err(); err != nil {
		result.RestoreTimeSeconds = int(time.Since(start).Seconds())
		cleanup()
		return result, err
	}
	result.FilesUnchecked = entries.content - result.FilesVerified - result.FilesFailed

	// Determine status
	sessionLost := sessionLostCause(runCtx)
	switch {
	case sessionLost != nil:
		// Same rule as VerifyIntegrityWithOptions: the session ended, the
		// files it did not reach are unchecked, not failed.
		if result.FilesVerified == 0 {
			result.Status = "failed"
		} else {
			result.Status = "partial"
		}
		result.Code = ResultCodeStorageSessionLost
		result.Error = joinSentences(sessionLostMessage("test restore", sessionLost,
			result.FilesVerified, result.FilesFailed, entries.content), left.message(workRoot, "the test restore", 0))
		log.Warn("test restore stopped: storage session ended; reporting partial counts",
			"phase", "restore", "snapshotId", snapshotID,
			"filesVerified", result.FilesVerified, "filesFailed", result.FilesFailed,
			"filesUnchecked", result.FilesUnchecked, "error", sessionLost.Error())
	case result.FilesUnchecked > left.total():
		// Same rule as VerifyIntegrityWithOptions: otherwise only the run's
		// own time budget gets here, and a partly-restored snapshot is never
		// a pass.
		if result.FilesVerified == 0 {
			result.Status = "failed"
		} else {
			result.Status = "partial"
		}
		result.Error = joinSentences(timeBudgetMessage("test restore", opts.TimeBudget,
			result.FilesVerified, result.FilesFailed, entries.content), left.message(workRoot, "the test restore", 0))
		log.Warn("test restore stopped at its time budget; reporting partial counts",
			"phase", "restore", "snapshotId", snapshotID,
			"filesVerified", result.FilesVerified, "filesFailed", result.FilesFailed,
			"filesUnchecked", result.FilesUnchecked)
	case left.total() > 0:
		result.Status = left.status(result.FilesVerified, result.FilesFailed)
		result.Error = left.message(workRoot, "the test restore", result.FilesFailed)
		left.log("restore", snapshotID, scratch)
	case result.FilesVerified+result.FilesFailed == 0:
		result.Status = "failed"
		result.Error = "no files in snapshot"
	case result.FilesFailed == 0:
		result.Status = "passed"
	case result.FilesVerified == 0:
		result.Status = "failed"
	default:
		result.Status = "partial"
	}

	// Same rule as VerifyIntegrityContext (#6350): a test restore of a snapshot
	// that is knowingly missing files restored everything it was given, which
	// is not the same as a complete restore point.
	if snapshot.IncompleteFiles > 0 {
		if result.Status == "passed" {
			result.Status = "partial"
		}
		result.Warnings = append([]string{incompleteSnapshotWarning(snapshot)}, result.Warnings...)
		log.Warn("snapshot manifest reports files that never uploaded; test restore cannot be a pass",
			"phase", "restore", "snapshotId", snapshotID,
			"incompleteFiles", snapshot.IncompleteFiles,
			"filesVerified", result.FilesVerified)
	}

	result.RestoreTimeSeconds = int(time.Since(start).Seconds())
	cleanup()
	return result, nil
}

// testRestoreDestinations maps each manifest entry to its path under
// restoreDir. An entry whose path is invalid gets its error instead. A
// destination already claimed by an earlier entry (compared
// case-insensitively, since the volume may be) is given a unique suffix: a
// test restore only proves each object round-trips, so the exact name is
// immaterial, but two workers writing one file is not.
func testRestoreDestinations(restoreDir string, files []SnapshotFile) ([]string, []error) {
	d, e, _ := claimDestinations(restoreDir, files, 0, nil)
	return d, e
}
func claimDestinations(restoreDir string, files []SnapshotFile, offset int, index *restoreIndex) ([]string, []error, error) {
	dests := make([]string, len(files))
	errs := make([]error, len(files))
	claimed := make(map[string]bool, len(files))
	for i, file := range files {
		if !file.HasContent() {
			continue
		}
		relative, err := restoreRelativePath(restoreSourcePath(file))
		if err != nil {
			errs[i] = err
			continue
		}
		dest := filepath.Join(restoreDir, relative)
		key := strings.ToLower(dest)
		duplicate := claimed[key]
		if index != nil {
			v, err := index.get(key)
			if err != nil {
				return nil, nil, err
			}
			duplicate = v != ""
		}
		if duplicate {
			dest = fmt.Sprintf("%s.breeze-dup-%d", dest, offset+i)
			key = strings.ToLower(dest)
		}
		if index != nil {
			if err := index.put(key, "1"); err != nil {
				return nil, nil, err
			}
		} else {
			claimed[key] = true
		}
		dests[i] = dest
	}
	return dests, errs, nil
}

// restoreSnapshotFile downloads one manifest entry to destPath, under root,
// checks it against the manifest and removes it, which gives its room to the
// next file (see checkedFileOutcome). Runs on a runFileChecks
// worker goroutine.
func restoreSnapshotFile(ctx context.Context, provider providers.BackupProvider, file SnapshotFile, destPath, root string, pathErr error, e *integrity.Expectation) fileCheckOutcome {
	if !file.HasContent() {
		// Content-less entry (symlink/directory): no uploaded object to
		// restore — see SnapshotFile.HasContent's doc comment. The real
		// restore path (restore.go) recreates these directly; a test
		// restore's job is only to prove the uploaded OBJECTS round-trip.
		return fileCheckOutcome{state: fileSkipped}
	}
	failed := fileCheckOutcome{state: fileFailed}
	if pathErr != nil {
		log.Warn("invalid restore path", "phase", "restore", "sourcePath", restoreSourcePath(file), "error", pathErr.Error())
		return failed
	}
	if err := os.MkdirAll(filepath.Dir(destPath), 0o755); err != nil {
		if why := localCause(err, root); why != nil {
			return leftOutOutcome("restore", file, why)
		}
		log.Warn("create target dir failed", "phase", "restore", "destPath", destPath, "error", err.Error())
		return failed
	}
	outcome := checkedFileOutcome(ctx, "restore", provider, file, destPath, root, e)
	// A test restore reports no size-only count.
	outcome.sizeOnly = false
	return outcome
}

// CleanupRestoreDir removes a test restore directory after validating the path
// is within the expected prefix to prevent path traversal.
func CleanupRestoreDir(dirPath, workRoot string) error {
	operationRoot, ephemeral, err := prepareRestoreWorkRoot(workRoot)
	if err != nil {
		return err
	}
	if ephemeral {
		defer removeRestoreScratch(operationRoot)
		return errors.New("cleanup requires a configured restore work root")
	}
	relative, err := filepath.Rel(operationRoot, filepath.Clean(dirPath))
	parent := filepath.Dir(relative)
	inRun := filepath.Dir(parent) == "." && strings.HasPrefix(parent, "restore-run-")
	if err != nil || (parent != "." && !inRun) || !strings.HasPrefix(filepath.Base(relative), restoreTestPrefix+"-") {
		return fmt.Errorf("path %q is outside the configured test-restore root", dirPath)
	}
	return os.RemoveAll(dirPath)
}
