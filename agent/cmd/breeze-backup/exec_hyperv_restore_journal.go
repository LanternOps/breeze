package main

// Restore journal of the Hyper-V checkpoint restore (#13125 W06). An entry
// pins a restore's destination folder and staging folder from before the
// first download until the restored VM's chains are verified or the VM is
// removed: a registered VM must never depend on a file a cleaner can delete.
// Both staging cleaners (finishHypervStaging and the start-up orphan sweep)
// skip pinned folders, and start-up recovery resolves entries a killed helper
// left.
//
// The journal lives in the checkpoint state folder (hypervCheckpointStateDir,
// backup.TrustedStateDir rules): it names folders this SYSTEM helper deletes,
// so it is never read from, or written to, a folder that is not private to
// SYSTEM and Administrators, and a journal or lock that is not a regular file
// is refused.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
)

// Restore journal entry states.
const (
	// restoreStatePrepared: folders created or about to be; no import yet
	// (or a killed helper never recorded one).
	restoreStatePrepared = "prepared"
	// restoreStateImported: Import-VM registered VMID; chains not verified.
	restoreStateImported = "imported"
	// restoreStateVerified: chains verified; only staging removal is left.
	// The only state that does not pin.
	restoreStateVerified = "verified"
	// restoreStatePinned: an imported VM failed verification and could not
	// be removed; both folders stay until an operator removes the VM.
	restoreStatePinned = "pinned"
)

const (
	restoreJournalFileName = "restore-journal.json"
	restoreJournalVersion  = 1
	// Restore folder name prefixes (hyperv.NewRestoreDirName and the
	// restore's staging folder), checked on every entry before any path is
	// acted on.
	restoreDestPrefix    = "breeze-restore-"
	restoreStagingPrefix = "breeze-hyperv-checkpoint-restore-"
)

// restoreJournalEntry is one checkpoint restore in flight.
type restoreJournalEntry struct {
	SnapshotID string    `json:"snapshotId"`
	Dest       string    `json:"dest"`
	Staging    string    `json:"staging"`
	VMName     string    `json:"vmName"`
	VMID       string    `json:"vmId,omitempty"`
	State      string    `json:"state"`
	StartedAt  time.Time `json:"startedAt"`
	// Import is the plan the finish script verifies a VM against; recovery
	// re-runs that verification on a VM a killed helper imported.
	Import hyperv.CheckpointImportParams `json:"import"`
}

type restoreJournalFile struct {
	Version int                   `json:"version"`
	Entries []restoreJournalEntry `json:"entries"`
}

func hypervRestoreJournalPath() string {
	return filepath.Join(hypervCheckpointStateDir(), restoreJournalFileName)
}

// hypervRestoreLockPath is the lock a restore holds for its whole run; a
// recovery that cannot take it leaves the entry alone (its run is alive).
func hypervRestoreLockPath(dest string) string {
	return filepath.Join(hypervCheckpointStateDir(), "restore-"+filepath.Base(dest)+".lock")
}

func validateRestoreJournalEntry(e restoreJournalEntry) error {
	switch {
	case !filepath.IsAbs(e.Dest) || filepath.Clean(e.Dest) != e.Dest || !strings.HasPrefix(filepath.Base(e.Dest), restoreDestPrefix):
		return fmt.Errorf("invalid destination %q", e.Dest)
	case !filepath.IsAbs(e.Staging) || filepath.Clean(e.Staging) != e.Staging || !strings.HasPrefix(filepath.Base(e.Staging), restoreStagingPrefix):
		return fmt.Errorf("invalid staging folder %q", e.Staging)
	case e.State != restoreStatePrepared && e.State != restoreStateImported && e.State != restoreStateVerified && e.State != restoreStatePinned:
		return fmt.Errorf("invalid state %q", e.State)
	case e.VMID != "" && !hyperv.ValidGUID(e.VMID):
		return fmt.Errorf("invalid VM id %q", e.VMID)
	case !strings.EqualFold(e.Import.Dest, e.Dest):
		return fmt.Errorf("import plan destination %q is not %q", e.Import.Dest, e.Dest)
	case !strings.HasPrefix(strings.ToLower(e.Import.StagingVHD), strings.ToLower(e.Staging)+string(filepath.Separator)):
		return fmt.Errorf("import plan staging folder %q is not under %q", e.Import.StagingVHD, e.Staging)
	case e.StartedAt.IsZero():
		return errors.New("no start time")
	}
	return nil
}

var restoreJournalMu sync.Mutex

func readRestoreJournal(path string) ([]restoreJournalEntry, error) {
	if err := trustCheckpointStateFile(path); err != nil {
		return nil, fmt.Errorf("read the Hyper-V restore journal: %w", err)
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read the Hyper-V restore journal: %w", err)
	}
	var f restoreJournalFile
	if err := json.Unmarshal(data, &f); err != nil {
		return nil, fmt.Errorf("the Hyper-V restore journal %s is malformed (left as is): %w", path, err)
	}
	if f.Version != restoreJournalVersion {
		return nil, fmt.Errorf("the Hyper-V restore journal %s has unknown version %d (left as is)", path, f.Version)
	}
	for _, e := range f.Entries {
		if err := validateRestoreJournalEntry(e); err != nil {
			return nil, fmt.Errorf("the Hyper-V restore journal %s has an invalid entry (left as is): %w", path, err)
		}
	}
	return f.Entries, nil
}

// updateRestoreJournal runs fn on the entries under the process mutex and the
// journal's file lock and writes back what it returns.
func updateRestoreJournal(fn func([]restoreJournalEntry) []restoreJournalEntry) error {
	restoreJournalMu.Lock()
	defer restoreJournalMu.Unlock()
	path := hypervRestoreJournalPath()
	release, err := lockCheckpointJournal(path)
	if err != nil {
		return fmt.Errorf("lock the Hyper-V restore journal: %w", err)
	}
	defer release()
	entries, err := readRestoreJournal(path)
	if err != nil {
		return err
	}
	out := fn(entries)
	if out == nil {
		out = []restoreJournalEntry{}
	}
	data, err := json.MarshalIndent(restoreJournalFile{Version: restoreJournalVersion, Entries: out}, "", "  ")
	if err != nil {
		return err
	}
	return writeHypervStateFile(path, data, "the Hyper-V restore journal")
}

// restoreJournalPut records e as the only entry for its destination.
func restoreJournalPut(e restoreJournalEntry) error {
	if err := validateRestoreJournalEntry(e); err != nil {
		return fmt.Errorf("refusing to journal a Hyper-V restore: %w", err)
	}
	return updateRestoreJournal(func(entries []restoreJournalEntry) []restoreJournalEntry {
		out := make([]restoreJournalEntry, 0, len(entries)+1)
		for _, x := range entries {
			if !strings.EqualFold(x.Dest, e.Dest) {
				out = append(out, x)
			}
		}
		return append(out, e)
	})
}

// restoreJournalRemove drops the entry for dest; an absent entry is no error.
func restoreJournalRemove(dest string) error {
	return updateRestoreJournal(func(entries []restoreJournalEntry) []restoreJournalEntry {
		out := make([]restoreJournalEntry, 0, len(entries))
		for _, x := range entries {
			if !strings.EqualFold(x.Dest, dest) {
				out = append(out, x)
			}
		}
		return out
	})
}

// restoreJournalEntries reads the journal under its locks. A missing state
// folder or journal is empty and nothing is created.
func restoreJournalEntries() ([]restoreJournalEntry, error) {
	restoreJournalMu.Lock()
	defer restoreJournalMu.Unlock()
	path := hypervRestoreJournalPath()
	if _, err := os.Lstat(filepath.Dir(path)); errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err := trustCheckpointStateFile(path); err != nil {
		return nil, fmt.Errorf("read the Hyper-V restore journal: %w", err)
	}
	if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	release, err := lockCheckpointJournal(path)
	if err != nil {
		return nil, fmt.Errorf("lock the Hyper-V restore journal: %w", err)
	}
	defer release()
	return readRestoreJournal(path)
}

// pinKey is how a pinned folder is compared (Windows paths are
// case-insensitive).
func pinKey(dir string) string { return strings.ToLower(filepath.Clean(dir)) }

// restoreJournalPinned returns the destination and staging folders of every
// entry not yet verified, keyed by pinKey. An error means the pins are
// unknown: callers must then treat every restore folder as pinned.
func restoreJournalPinned() (map[string]bool, error) {
	entries, err := restoreJournalEntries()
	if err != nil {
		return nil, err
	}
	pinned := map[string]bool{}
	for _, e := range entries {
		if e.State == restoreStateVerified {
			continue
		}
		pinned[pinKey(e.Dest)] = true
		pinned[pinKey(e.Staging)] = true
	}
	return pinned, nil
}

// hypervStagingDirPinned reports whether a staging cleaner must leave dir: it
// is pinned by the restore journal, or it is a restore staging folder and the
// pins cannot be read.
func hypervStagingDirPinned(dir string) bool {
	pinned, err := restoreJournalPinned()
	if err != nil {
		if strings.HasPrefix(filepath.Base(dir), restoreStagingPrefix) {
			slog.Warn("hyperv: restore journal unreadable; keeping restore staging folder", "dir", dir, "error", err.Error())
			return true
		}
		return false
	}
	return pinned[pinKey(dir)]
}

// acquireRestoreLock takes the per-restore lock for dest after checking the
// state folder and the lock file.
func acquireRestoreLock(dest string) (func(), error) {
	path := hypervRestoreLockPath(dest)
	if err := trustCheckpointStateFile(path); err != nil {
		return nil, err
	}
	return acquireFileLock(path)
}

// removeRestoreFolder removes a folder the journal named (destination or
// staging), retrying like every staging removal.
var removeRestoreFolder = removeHypervStagingDir

// recoverRestoreJournal resolves the entries a killed restore left, for each
// entry whose per-restore lock it obtains (a busy lock is a live run):
//   - verified: remove staging, drop the entry.
//   - no VM keeps a file under the destination: remove both folders, drop.
//   - exactly one VM there and the entry is pinned: keep waiting (never
//     re-judged; the operator was told to remove it).
//   - exactly one VM there otherwise: re-run the finish verification. It
//     passes: keep the VM (a restore completed but was never reported),
//     remove staging, drop. It returns a mismatch verdict on a VM that is
//     Off with no checkpoints: remove the VM; removed with its folder:
//     remove staging, drop; otherwise pin. Anything else (a failed command,
//     a timeout, a started or protected VM): pin, keep everything.
//   - several VMs there, or the lookup fails: keep and pin.
//
// It returns how many entries it dropped. Errors are joined; an entry that
// failed stays.
func recoverRestoreJournal(ctx context.Context) (int, error) {
	entries, err := restoreJournalEntries()
	if err != nil {
		return 0, err
	}
	done := 0
	var errs []error
	for _, e := range entries {
		release, err := acquireRestoreLock(e.Dest)
		if err != nil {
			if !errors.Is(err, backup.ErrLockBusy) {
				errs = append(errs, fmt.Errorf("restore %s: %w", e.Dest, err))
			}
			continue
		}
		dropped, err := recoverRestoreEntry(ctx, e)
		release()
		if err != nil {
			errs = append(errs, fmt.Errorf("restore %s: %w", e.Dest, err))
		}
		if dropped {
			done++
		}
	}
	return done, errors.Join(errs...)
}

func recoverRestoreEntry(ctx context.Context, e restoreJournalEntry) (dropped bool, err error) {
	drop := func(removeDest bool) (bool, error) {
		if removeDest {
			if err := removeRestoreFolder(e.Dest); err != nil {
				return false, err
			}
		}
		if err := removeRestoreFolder(e.Staging); err != nil {
			return false, err
		}
		return true, restoreJournalRemove(e.Dest)
	}
	pin := func(cause error) (bool, error) {
		e.State = restoreStatePinned
		if err := restoreJournalPut(e); err != nil {
			return false, errors.Join(cause, err)
		}
		return false, cause
	}
	if e.State == restoreStateVerified {
		return drop(false)
	}
	ids, err := findVMsUnder(ctx, e.Dest)
	if err != nil {
		return pin(err)
	}
	switch len(ids) {
	case 0:
		return drop(true)
	case 1:
	default:
		return pin(fmt.Errorf("%d VMs keep files under %s; remove the ones that are not the restored VM in Hyper-V Manager", len(ids), e.Dest))
	}
	vmID := ids[0]
	// A pinned entry's VM already failed (or could not be checked) and the
	// operator was told to remove it: it is never re-judged, only waited for.
	if e.State == restoreStatePinned {
		return false, fmt.Errorf("the restored VM %s still uses files in %s; remove it in Hyper-V Manager and the agent removes both folders when its backup component next starts", vmID, e.Dest)
	}
	_, verr := finishCheckpointImport(ctx, vmID, e.Import)
	if verr == nil {
		slog.Warn("hyperv: a checkpoint restore completed but was not reported (the helper stopped); the restored VM is kept",
			"vmId", vmID, "vmName", e.VMName, "snapshotId", e.SnapshotID, "dest", e.Dest)
		return drop(false)
	}
	// Only a verdict on a VM nobody has touched (Off, no checkpoints) removes
	// it. A failed command, a timeout, or a VM that was started or protected
	// since is kept with both folders: it may already be in use.
	mismatch, ok := errors.AsType[*hyperv.CheckpointMismatchError](verr)
	if !ok || !mismatch.Untouched() {
		return pin(fmt.Errorf("the restored VM %s could not be verified (%v); it is kept with both folders, because the agent removes a restored VM automatically only when it is Off, has no checkpoints and does not match the backup", vmID, verr))
	}
	vmRemoved, destRemoved, rerr := removeImportedVM(ctx, vmID, e.Dest)
	switch {
	case rerr == nil && vmRemoved && destRemoved:
		slog.Warn("hyperv: removed a restored VM that a stopped helper left and that does not match the backup", "vmId", vmID, "dest", e.Dest, "reason", verr.Error())
		return drop(false)
	case rerr == nil && vmRemoved:
		// The VM is gone, so staging is no longer depended on; the folder
		// stays pinned until a later recovery finds no VM there.
		if err := removeRestoreFolder(e.Staging); err != nil {
			slog.Warn("hyperv: restore staging not removed", "dir", e.Staging, "error", err.Error())
		}
		return pin(fmt.Errorf("the restored VM %s did not match the backup and was removed, but its folder %s could not be removed yet", vmID, e.Dest))
	}
	return pin(errors.Join(fmt.Errorf("the restored VM %s does not match the backup (%v) and its removal was not confirmed", vmID, verr), rerr))
}

// hypervRestoreStartupRecoveryTimeout bounds start-up recovery of the
// restore journal (each finish verification or removal has its own timeout).
const hypervRestoreStartupRecoveryTimeout = 2 * time.Hour

// startHypervRestoreRecoveryAtStartup recovers, in the background, the
// checkpoint restores a killed run of this helper left. Windows only. The
// start-up sweep runs first but skips every pinned folder, so the order does
// not matter for safety.
func startHypervRestoreRecoveryAtStartup(log *slog.Logger) {
	if runtime.GOOS != "windows" {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), hypervRestoreStartupRecoveryTimeout)
		defer cancel()
		recoverHypervRestoresAtStartup(ctx, log)
	}()
}

func recoverHypervRestoresAtStartup(ctx context.Context, log *slog.Logger) {
	if err := checkpointStateRecoverable(); err != nil {
		log.Error("Hyper-V checkpoint state folder is not private to SYSTEM and Administrators or holds a state file that is not a regular file; restore recovery acts on nothing until it is",
			"folder", hypervCheckpointStateDir(), "reason", checkpointStateReason(err))
		return
	}
	n, err := recoverRestoreJournal(ctx)
	if n > 0 {
		log.Info("resolved Hyper-V checkpoint restores left by an earlier run", "count", n)
	}
	if err != nil {
		log.Error("Hyper-V checkpoint restore recovery left entries in the restore journal; their folders stay pinned",
			"journal", hypervRestoreJournalPath(), "error", err.Error())
	}
}
