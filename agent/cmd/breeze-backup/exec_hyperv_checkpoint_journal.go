package main

// The Hyper-V backup checkpoint ownership journal and its recovery.
//
// Ownership: this helper deletes a checkpoint only if (a) its GUID is in the
// journal, or (b) the journal holds a create intent for that VM without a
// GUID, the checkpoint's name equals the intent's name exactly, exactly one
// checkpoint of the VM has that name, and its creation time is not earlier
// than the intent's time minus 60 s. Nothing else, whatever its name: an
// operator can create a checkpoint with any name, ours included. Checkpoints
// are never listed by a name pattern.
//
// Liveness: one exclusive OS file lock per VM (hypervVMLockPath), held by a
// run for its whole life. An entry is recovered only by a caller that
// obtains that VM's lock, so a crashed run's entry is recovered by the next
// caller and a live run's entry is never touched (no PID check: PIDs are
// reused, and processAlive cannot tell on Windows).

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
	"github.com/breeze-rmm/agent/internal/config"
)

// hypervCheckpointMergeWait bounds how long a deleted backup checkpoint's
// merge is waited for before its journal entry is left for a later attempt.
const hypervCheckpointMergeWait = 30 * time.Minute

var (
	// checkpointMergeWait is hypervCheckpointMergeWait; tests shorten it.
	checkpointMergeWait = hypervCheckpointMergeWait
	// checkpointMergePollInterval is how often the merge is checked.
	checkpointMergePollInterval = 5 * time.Second
	// checkpointCreateSettleWindow: a create intent whose checkpoint is not
	// found is kept this long after its intent, because Hyper-V can finish a
	// checkpoint after the create script that asked for it was killed. The
	// create script's own timeout plus 20 minutes.
	checkpointCreateSettleWindow = hyperv.CheckpointCreateTimeout + 20*time.Minute
)

const (
	// checkpointCleanupRetryInterval and checkpointCleanupRetryMax: after a
	// failed cleanup, this helper retries every 5 minutes for 2 hours.
	checkpointCleanupRetryInterval = 5 * time.Minute
	checkpointCleanupRetryMax      = 2 * time.Hour
	// hypervCheckpointStartupRecoveryTimeout bounds the start-up recovery
	// (one merge wait plus the PowerShell steps around it).
	hypervCheckpointStartupRecoveryTimeout = 45 * time.Minute
	// checkpointIntentClockTolerance: a checkpoint found by an intent's name
	// may report a creation time up to this much before the intent (the
	// host's and Hyper-V's clocks are read separately).
	checkpointIntentClockTolerance = 60 * time.Second
	// checkpointJournalLockWait bounds the wait for the journal's own lock
	// held by another process.
	checkpointJournalLockWait = 10 * time.Second
	checkpointJournalVersion  = 1
)

// Journal entry states.
const (
	// checkpointStateCreating: the intent is written, the checkpoint may or
	// may not exist; CheckpointID is empty until create reports it.
	checkpointStateCreating = "creating"
	// checkpointStateLive: the checkpoint exists and its GUID is recorded.
	checkpointStateLive = "live"
	// checkpointStateMerging: the checkpoint was deleted (or is gone); the
	// entry lives until the merge is over.
	checkpointStateMerging = "merging"
)

// checkpointJournalEntry is one VM's backup checkpoint of ours. A VM has at
// most one.
type checkpointJournalEntry struct {
	VMID           string `json:"vmId"`
	VMName         string `json:"vmName,omitempty"`
	CheckpointName string `json:"checkpointName"`
	CheckpointID   string `json:"checkpointId,omitempty"`
	// OriginalCheckpointType is the VM's own checkpoint type before the
	// create script changed it. Recovery restores it when the VM's type
	// differs, then clears it, so a later attempt never overrides a change
	// the operator made meanwhile.
	OriginalCheckpointType string    `json:"originalCheckpointType,omitempty"`
	State                  string    `json:"state"`
	IntentAt               time.Time `json:"intentAt"`
	// LeafPaths are the differencing disks the checkpoint created (the live
	// drive paths after it), watched by the merge check.
	LeafPaths []string `json:"leafPaths,omitempty"`
}

type checkpointJournalFile struct {
	Version int                      `json:"version"`
	Entries []checkpointJournalEntry `json:"entries"`
}

// hypervCheckpointStateDir is the folder that holds every state file of the
// checkpoint backup, and nothing else: the journal (journal.json), the
// journal's lock (journal.json.lock) and temp files, and the per-VM locks
// (vm-<vmId>.lock). It must be private to SYSTEM and Administrators
// (backup.TrustedStateDir): the journal is what lets this SYSTEM helper delete
// a checkpoint and set a VM's checkpoint type. Seam for tests.
//
// The checkpoint method has not been released, so files at the paths an
// earlier build of this wave used (<dataDir>/backup/hyperv-checkpoint-
// journal.json, hyperv-vm-*.lock) are not migrated.
var hypervCheckpointStateDir = defaultHypervCheckpointStateDir

func defaultHypervCheckpointStateDir() string {
	return filepath.Join(config.GetDataDir(), "backup", "hyperv-checkpoints")
}

// checkpointJournalFileName is the journal's name in hypervCheckpointStateDir.
const checkpointJournalFileName = "journal.json"

// hypervCheckpointJournalPath is the journal file.
func hypervCheckpointJournalPath() string {
	return filepath.Join(hypervCheckpointStateDir(), checkpointJournalFileName)
}

// hypervVMLockFileName names a VM's lock file.
func hypervVMLockFileName(vmID string) string {
	return "vm-" + strings.ToLower(vmID) + ".lock"
}

// hypervVMLockPath is the per-VM lock file. Callers pass only a
// hyperv.ValidGUID id.
func hypervVMLockPath(vmID string) string {
	return filepath.Join(hypervCheckpointStateDir(), hypervVMLockFileName(vmID))
}

// Seams over the Hyper-V lifecycle runners and the lock, for tests.
var (
	createBackupCheckpoint = hyperv.CreateBackupCheckpoint
	findOwnedCheckpoint    = hyperv.FindOwnedCheckpoint
	captureCheckpoint      = hyperv.CaptureCheckpoint
	deleteBackupCheckpoint = hyperv.DeleteBackupCheckpoint
	checkpointMerging      = hyperv.CheckpointMerging
	restoreCheckpointType  = hyperv.RestoreCheckpointType
	probeCheckpointVM      = hyperv.ProbeCheckpointVM
	acquireFileLock        = backup.AcquireFileLock
)

func normalizeCheckpointJournalEntry(e checkpointJournalEntry) checkpointJournalEntry {
	e.VMID = strings.ToLower(e.VMID)
	e.CheckpointID = strings.ToLower(e.CheckpointID)
	e.IntentAt = e.IntentAt.UTC()
	e.LeafPaths = append([]string(nil), e.LeafPaths...)
	return e
}

func validateCheckpointJournalEntry(e checkpointJournalEntry) error {
	switch {
	case !hyperv.ValidGUID(e.VMID):
		return fmt.Errorf("invalid VM id %q", e.VMID)
	case !hyperv.ValidBackupCheckpointName(e.CheckpointName):
		return fmt.Errorf("invalid backup checkpoint name %q", e.CheckpointName)
	case e.CheckpointID != "" && !hyperv.ValidGUID(e.CheckpointID):
		return fmt.Errorf("invalid checkpoint id %q", e.CheckpointID)
	case e.State != checkpointStateCreating && e.State != checkpointStateLive && e.State != checkpointStateMerging:
		return fmt.Errorf("invalid state %q", e.State)
	case e.IntentAt.IsZero():
		return errors.New("no intent time")
	case e.OriginalCheckpointType != "" && !hyperv.ValidRestoreCheckpointType(e.OriginalCheckpointType):
		return fmt.Errorf("invalid original checkpoint type %q", e.OriginalCheckpointType)
	}
	for _, p := range e.LeafPaths {
		if strings.TrimSpace(p) == "" {
			return errors.New("empty leaf path")
		}
	}
	return nil
}

// trustCheckpointStateFile is the check before any read, write, lock or temp
// file of the checkpoint state: the folder holding path is private
// (backup.TrustedStateDir creates it private when missing and only verifies,
// never repairs, one that exists) and path is a regular file or missing.
// Every refusal wraps backup.ErrUntrustedStateDir, and nothing at the path is
// changed.
func trustCheckpointStateFile(path string) error {
	if _, err := backup.TrustedStateDir(filepath.Dir(path)); err != nil {
		return err
	}
	_, err := backup.LstatRegularOrMissing(path)
	return err
}

// checkCheckpointState is a checkpoint backup's check before it probes or
// locks anything: the state folder (created private when missing), the
// journal and the journal's lock.
func checkCheckpointState() error {
	journal := hypervCheckpointJournalPath()
	for _, p := range []string{journal, journal + ".lock"} {
		if err := trustCheckpointStateFile(p); err != nil {
			return err
		}
	}
	return nil
}

// checkpointStateRecoverable is recovery's check before it acts: a missing
// state folder holds nothing to recover (and is not created); an existing one
// must be private, with a regular (or no) journal and journal lock.
func checkpointStateRecoverable() error {
	if _, err := os.Lstat(hypervCheckpointStateDir()); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return checkCheckpointState()
}

// checkpointStateReason is why an untrusted-state error refused: the reason
// alone when the folder was refused, the file's name and reason when a file
// in it was.
func checkpointStateReason(err error) string {
	se, ok := errors.AsType[*backup.StateDirError](err)
	if !ok {
		return err.Error()
	}
	if filepath.Clean(se.Path) == filepath.Clean(hypervCheckpointStateDir()) {
		return se.Reason
	}
	return filepath.Base(se.Path) + ": " + se.Reason
}

// checkpointStateRefusal is a checkpoint backup's refusal when the state
// folder or a file in it cannot be trusted.
func checkpointStateRefusal(err error) string {
	return fmt.Sprintf(checkpointStateUntrustedFormat, hypervCheckpointStateDir(), checkpointStateReason(err))
}

// acquireVMLock takes VM vmID's lock after checking the state folder and the
// lock file (never following or removing a non-regular one).
func acquireVMLock(vmID string) (func(), error) {
	path := hypervVMLockPath(vmID)
	if err := trustCheckpointStateFile(path); err != nil {
		return nil, err
	}
	return acquireFileLock(path)
}

// checkpointJournalMu serializes this process's journal updates; the file
// lock beside the journal serializes them with other processes.
var checkpointJournalMu sync.Mutex

// lockCheckpointJournal takes the journal's own file lock, waiting briefly
// for another process to release it.
func lockCheckpointJournal(path string) (func(), error) {
	if err := trustCheckpointStateFile(path + ".lock"); err != nil {
		return nil, fmt.Errorf("lock the Hyper-V checkpoint journal: %w", err)
	}
	deadline := time.Now().Add(checkpointJournalLockWait)
	for {
		release, err := backup.AcquireFileLock(path + ".lock")
		if err == nil {
			return release, nil
		}
		if !errors.Is(err, backup.ErrLockBusy) || !time.Now().Before(deadline) {
			return nil, fmt.Errorf("lock the Hyper-V checkpoint journal: %w", err)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

// readCheckpointJournal reads the journal; a missing file is empty. A file
// that does not parse is an error and is never overwritten: it may hold the
// only proof that a checkpoint is ours. A journal that is not a regular file,
// or in a folder that is not private, is refused (untrusted-state error) and
// never read.
func readCheckpointJournal(path string) ([]checkpointJournalEntry, error) {
	if err := trustCheckpointStateFile(path); err != nil {
		return nil, fmt.Errorf("read the Hyper-V checkpoint journal: %w", err)
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read the Hyper-V checkpoint journal: %w", err)
	}
	var f checkpointJournalFile
	if err := json.Unmarshal(data, &f); err != nil {
		return nil, fmt.Errorf("the Hyper-V checkpoint journal %s is malformed (left as is): %w", path, err)
	}
	if f.Version != checkpointJournalVersion {
		return nil, fmt.Errorf("the Hyper-V checkpoint journal %s has unknown version %d (left as is)", path, f.Version)
	}
	return f.Entries, nil
}

// writeCheckpointJournal replaces the journal through a 0600 temp file and a
// rename, so a crash leaves the old or the new journal, never half of one.
func writeCheckpointJournal(path string, entries []checkpointJournalEntry) error {
	if entries == nil {
		entries = []checkpointJournalEntry{}
	}
	data, err := json.MarshalIndent(checkpointJournalFile{Version: checkpointJournalVersion, Entries: entries}, "", "  ")
	if err != nil {
		return err
	}
	return writeHypervStateFile(path, data, "the Hyper-V checkpoint journal")
}

// writeHypervStateFile replaces path, a file in the private checkpoint state
// folder, with data through a 0600 temp file in the same folder and a rename,
// so a crash leaves the old or the new file, never half of one. what names
// the file in errors.
func writeHypervStateFile(path string, data []byte, what string) error {
	// The folder is created private, or verified, before the temp file.
	if err := trustCheckpointStateFile(path); err != nil {
		return fmt.Errorf("write %s: %w", what, err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".journal-*.tmp")
	if err != nil {
		return fmt.Errorf("write %s: %w", what, err)
	}
	tmpName := tmp.Name()
	fail := func(err error) error {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return fmt.Errorf("write %s: %w", what, err)
	}
	if err := tmp.Chmod(0o600); err != nil && runtime.GOOS != "windows" {
		return fail(err)
	}
	if _, err := tmp.Write(data); err != nil {
		return fail(err)
	}
	if err := tmp.Sync(); err != nil {
		return fail(err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("write %s: %w", what, err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("replace %s: %w", what, err)
	}
	return nil
}

// updateCheckpointJournal runs fn on the journal's entries under both locks
// and writes back what it returns.
func updateCheckpointJournal(fn func([]checkpointJournalEntry) []checkpointJournalEntry) error {
	checkpointJournalMu.Lock()
	defer checkpointJournalMu.Unlock()
	path := hypervCheckpointJournalPath()
	release, err := lockCheckpointJournal(path)
	if err != nil {
		return err
	}
	defer release()
	entries, err := readCheckpointJournal(path)
	if err != nil {
		return err
	}
	return writeCheckpointJournal(path, fn(entries))
}

// readCheckpointJournalLocked reads the journal under both locks. A journal
// that does not exist is read without creating its lock file, and a state
// folder that does not exist is not created.
func readCheckpointJournalLocked() ([]checkpointJournalEntry, error) {
	checkpointJournalMu.Lock()
	defer checkpointJournalMu.Unlock()
	path := hypervCheckpointJournalPath()
	if _, err := os.Lstat(filepath.Dir(path)); errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err := trustCheckpointStateFile(path); err != nil {
		return nil, fmt.Errorf("read the Hyper-V checkpoint journal: %w", err)
	}
	if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	release, err := lockCheckpointJournal(path)
	if err != nil {
		return nil, err
	}
	defer release()
	return readCheckpointJournal(path)
}

// journalPut records e as its VM's only entry, replacing any earlier one.
func journalPut(e checkpointJournalEntry) error {
	e = normalizeCheckpointJournalEntry(e)
	if err := validateCheckpointJournalEntry(e); err != nil {
		return fmt.Errorf("refusing to journal a Hyper-V backup checkpoint: %w", err)
	}
	return updateCheckpointJournal(func(entries []checkpointJournalEntry) []checkpointJournalEntry {
		out := make([]checkpointJournalEntry, 0, len(entries)+1)
		for _, x := range entries {
			if !strings.EqualFold(x.VMID, e.VMID) {
				out = append(out, x)
			}
		}
		return append(out, e)
	})
}

// journalRemove drops the VM's entry; removing an absent entry is not an
// error.
func journalRemove(vmID string) error {
	return updateCheckpointJournal(func(entries []checkpointJournalEntry) []checkpointJournalEntry {
		out := make([]checkpointJournalEntry, 0, len(entries))
		for _, x := range entries {
			if !strings.EqualFold(x.VMID, vmID) {
				out = append(out, x)
			}
		}
		return out
	})
}

// journalGet returns the VM's entry.
func journalGet(vmID string) (checkpointJournalEntry, bool, error) {
	entries, err := readCheckpointJournalLocked()
	if err != nil {
		return checkpointJournalEntry{}, false, err
	}
	for _, x := range entries {
		if strings.EqualFold(x.VMID, vmID) {
			return normalizeCheckpointJournalEntry(x), true, nil
		}
	}
	return checkpointJournalEntry{}, false, nil
}

// journalEntries returns every entry.
func journalEntries() ([]checkpointJournalEntry, error) {
	entries, err := readCheckpointJournalLocked()
	if err != nil {
		return nil, err
	}
	out := make([]checkpointJournalEntry, 0, len(entries))
	for _, x := range entries {
		out = append(out, normalizeCheckpointJournalEntry(x))
	}
	return out, nil
}

// checkpointOwnedByIntent applies ownership rule (b) to what
// findOwnedCheckpoint saw for an entry without a GUID. It returns why not
// when the checkpoint is not provably ours.
func checkpointOwnedByIntent(e checkpointJournalEntry, c hyperv.CheckpointCandidate) (bool, string) {
	switch {
	case c.Count == 0:
		return false, "no checkpoint has that name"
	case c.Count != 1:
		return false, fmt.Sprintf("%d checkpoints have that name", c.Count)
	case c.Name != e.CheckpointName:
		return false, fmt.Sprintf("its name %q is not exactly %q", c.Name, e.CheckpointName)
	case !hyperv.ValidGUID(c.CheckpointID):
		return false, fmt.Sprintf("it reported an invalid id %q", c.CheckpointID)
	case e.IntentAt.IsZero() || c.CreationTime.IsZero():
		return false, "its creation time or the intent's time is unknown"
	case c.CreationTime.Before(e.IntentAt.Add(-checkpointIntentClockTolerance)):
		return false, fmt.Sprintf("it was created at %s, before this helper set out to create it at %s",
			c.CreationTime.UTC().Format(time.RFC3339), e.IntentAt.UTC().Format(time.RFC3339))
	}
	return true, ""
}

// deleteJournaledCheckpoint deletes e's checkpoint by its GUID, and only if
// Hyper-V still reports it on e's VM, named exactly e.CheckpointName, created
// no earlier than e's intent minus checkpointIntentClockTolerance: a journal
// entry alone is never enough to delete a checkpoint. A mismatch, and an
// entry without an intent time (no script runs), is a
// *hyperv.CheckpointNotOursError.
func deleteJournaledCheckpoint(ctx context.Context, e checkpointJournalEntry) (hyperv.CheckpointDeletion, error) {
	if e.IntentAt.IsZero() {
		return hyperv.CheckpointDeletion{}, &hyperv.CheckpointNotOursError{Mismatch: "creationTime"}
	}
	return deleteBackupCheckpoint(ctx, e.VMID, e.CheckpointID, e.CheckpointName, e.IntentAt.Add(-checkpointIntentClockTolerance))
}

// checkpointLabel names an entry's checkpoint in messages.
func checkpointLabel(e checkpointJournalEntry) string {
	if e.CheckpointID != "" {
		return fmt.Sprintf("%q (%s)", e.CheckpointName, e.CheckpointID)
	}
	return fmt.Sprintf("%q", e.CheckpointName)
}

// checkpointStillMergingError: the merge wait ended with Hyper-V still
// reporting the merge running (as opposed to a merge status that could not
// be read).
type checkpointStillMergingError struct{ msg string }

func (e *checkpointStillMergingError) Error() string { return e.msg }

// waitForCheckpointMerge polls checkpointMerging until the merge after a
// delete is over, for up to checkpointMergeWait.
func waitForCheckpointMerge(ctx context.Context, e checkpointJournalEntry) error {
	deadline := time.Now().Add(checkpointMergeWait)
	for {
		st, err := checkpointMerging(ctx, e.VMID, e.LeafPaths)
		if err != nil {
			return fmt.Errorf("could not tell whether the merge after deleting backup checkpoint %s of VM %s is over: %w", checkpointLabel(e), e.VMID, err)
		}
		if !st.Merging {
			return nil
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return &checkpointStillMergingError{msg: fmt.Sprintf("the merge after deleting backup checkpoint %s of VM %s was still running after %s (VM status %q)", checkpointLabel(e), e.VMID, checkpointMergeWait, st.Status)}
		}
		t := time.NewTimer(min(checkpointMergePollInterval, remaining))
		select {
		case <-ctx.Done():
			t.Stop()
			return fmt.Errorf("stopped waiting for the merge after deleting backup checkpoint %s of VM %s: %w", checkpointLabel(e), e.VMID, context.Cause(ctx))
		case <-t.C:
		}
	}
}

// checkpointNotProvableError is recoverCheckpointEntry's error when its only
// failure is a checkpoint with the intent's name that is not provably this
// helper's (Why says why): no retry can delete it until someone else does.
type checkpointNotProvableError struct {
	Name, VMID, Why string
}

func (e *checkpointNotProvableError) Error() string {
	// "this helper's" is an argument so the format holds no apostrophe: the
	// PowerShell literal guard reads one as an opening quote (no script here).
	return fmt.Sprintf("backup checkpoint %q of VM %s is not provably %s (%s), so it was left in place; delete it in Hyper-V Manager if it is not needed", e.Name, e.VMID, "this helper's", e.Why)
}

// recoverCheckpointEntry cleans up after one journaled backup checkpoint. The
// caller must hold the VM's lock (hypervVMLockPath). An error whose only
// cause is a checkpoint that is not provably this helper's is a
// *checkpointNotProvableError.
//
// Order: delete our checkpoint (by the journaled GUID, or the one the intent
// proves ours; an absent checkpoint is already gone) → restore the VM's
// original checkpoint type when one is journaled → record the entry as
// merging → wait for the merge → remove the entry. Any failure keeps the
// entry (with whatever was learned: a proven GUID, a restored type) and
// returns an error naming what failed.
func recoverCheckpointEntry(ctx context.Context, e checkpointJournalEntry) error {
	e = normalizeCheckpointJournalEntry(e)
	if err := validateCheckpointJournalEntry(e); err != nil {
		return fmt.Errorf("the Hyper-V checkpoint journal entry of VM %s is invalid: %w", e.VMID, err)
	}
	var failures []error
	var notProvable *checkpointNotProvableError

	deletable := true
	if e.CheckpointID == "" {
		c, err := findOwnedCheckpoint(ctx, e.VMID, e.CheckpointName)
		switch {
		case err != nil:
			deletable = false
			failures = append(failures, fmt.Errorf("could not look up backup checkpoint %q of VM %s: %w", e.CheckpointName, e.VMID, err))
		case c.Count == 0 && e.State == checkpointStateCreating && time.Since(e.IntentAt) < checkpointCreateSettleWindow:
			// Hyper-V may still finish a create whose script was killed.
			deletable = false
			failures = append(failures, fmt.Errorf("backup checkpoint %q of VM %s is not there yet but may still be appearing (its creation began at %s); the agent checks again",
				e.CheckpointName, e.VMID, e.IntentAt.Format(time.RFC3339)))
		case c.Count == 0:
			// Never created, or already gone.
		default:
			if owned, why := checkpointOwnedByIntent(e, c); owned {
				e.CheckpointID = strings.ToLower(c.CheckpointID)
			} else {
				deletable = false
				slog.Warn("hyperv: left a checkpoint that is not provably this helper's", "vmId", e.VMID, "checkpointName", e.CheckpointName, "reason", why)
				notProvable = &checkpointNotProvableError{Name: e.CheckpointName, VMID: e.VMID, Why: why}
				failures = append(failures, errors.New(notProvable.Error()))
			}
		}
	}
	if deletable && e.CheckpointID != "" {
		res, err := deleteJournaledCheckpoint(ctx, e)
		notOurs, isNotOurs := errors.AsType[*hyperv.CheckpointNotOursError](err)
		switch {
		case isNotOurs:
			// The checkpoint with the journaled id does not match the entry:
			// exactly the not-provable outcome of rule (b).
			slog.Warn("hyperv: left a checkpoint that is not provably this helper's", "vmId", e.VMID, "checkpointId", e.CheckpointID, "reason", notOurs.Reason())
			notProvable = &checkpointNotProvableError{Name: e.CheckpointName, VMID: e.VMID, Why: notOurs.Reason()}
			failures = append(failures, errors.New(notProvable.Error()))
		case err != nil:
			failures = append(failures, fmt.Errorf("could not delete backup checkpoint %s of VM %s: %w", checkpointLabel(e), e.VMID, err))
		case res.Deleted:
			slog.Info("hyperv: deleted a backup checkpoint", "vmId", e.VMID, "checkpointId", e.CheckpointID)
		}
	}

	if e.OriginalCheckpointType != "" {
		res, err := restoreCheckpointType(ctx, e.VMID, e.OriginalCheckpointType)
		if err != nil {
			failures = append(failures, fmt.Errorf("could not restore the checkpoint type of VM %s to %s: %w", e.VMID, e.OriginalCheckpointType, err))
		} else {
			if res.Changed {
				slog.Info("hyperv: restored a VM's checkpoint type", "vmId", e.VMID, "checkpointType", e.OriginalCheckpointType, "was", res.Previous)
			}
			e.OriginalCheckpointType = ""
		}
	}

	if len(failures) > 0 {
		if err := journalPut(e); err != nil {
			failures = append(failures, err)
		}
		if notProvable != nil && len(failures) == 1 {
			return notProvable
		}
		return errors.Join(failures...)
	}

	e.State = checkpointStateMerging
	if err := journalPut(e); err != nil {
		return err
	}
	if err := waitForCheckpointMerge(ctx, e); err != nil {
		return err
	}
	if err := journalRemove(e.VMID); err != nil {
		return fmt.Errorf("the backup checkpoint of VM %s is cleaned up, but its journal entry could not be removed: %w", e.VMID, err)
	}
	return nil
}

// recoverCheckpointJournal recovers every journal entry whose VM lock it
// obtains; an entry whose lock is held belongs to a live run and is skipped.
// The entry is re-read under the lock (its run may have finished meanwhile).
func recoverCheckpointJournal(ctx context.Context) (recovered int, err error) {
	entries, err := journalEntries()
	if err != nil {
		return 0, err
	}
	var failures []error
	for _, e := range entries {
		if ctx.Err() != nil {
			failures = append(failures, context.Cause(ctx))
			break
		}
		if !hyperv.ValidGUID(e.VMID) {
			failures = append(failures, fmt.Errorf("the Hyper-V checkpoint journal holds an entry with an invalid VM id %q", e.VMID))
			continue
		}
		release, lerr := acquireVMLock(e.VMID)
		if errors.Is(lerr, backup.ErrLockBusy) {
			continue
		}
		if lerr != nil {
			failures = append(failures, fmt.Errorf("VM %s: %w", e.VMID, lerr))
			continue
		}
		cur, ok, gerr := journalGet(e.VMID)
		switch {
		case gerr != nil:
			failures = append(failures, gerr)
		case !ok:
			// Its run finished between the listing and the lock.
		default:
			if rerr := recoverCheckpointEntry(ctx, cur); rerr != nil {
				failures = append(failures, rerr)
			} else {
				recovered++
			}
		}
		release()
	}
	return recovered, errors.Join(failures...)
}

// checkpointCleanupRetrier retries a failed cleanup in this process: every
// interval, for up to maxDuration, at most one goroutine per VM. Each attempt
// takes the VM's lock (skipping the attempt while another holder has it) and
// holds no lock between attempts. It stops when the entry is gone or
// recovered, at the cap, or when its context ends (helper exit).
type checkpointCleanupRetrier struct {
	interval    time.Duration
	maxDuration time.Duration

	mu     sync.Mutex
	active map[string]bool
	wg     sync.WaitGroup
}

func newCheckpointCleanupRetrier(interval, maxDuration time.Duration) *checkpointCleanupRetrier {
	return &checkpointCleanupRetrier{interval: interval, maxDuration: maxDuration, active: map[string]bool{}}
}

// checkpointCleanupRetries is the helper's retrier.
var checkpointCleanupRetries = newCheckpointCleanupRetrier(checkpointCleanupRetryInterval, checkpointCleanupRetryMax)

// start begins retrying the VM's cleanup; false when a retrier for it is
// already running (or the id is invalid).
func (r *checkpointCleanupRetrier) start(ctx context.Context, vmID string) bool {
	if !hyperv.ValidGUID(vmID) {
		return false
	}
	key := strings.ToLower(vmID)
	r.mu.Lock()
	if r.active[key] {
		r.mu.Unlock()
		return false
	}
	r.active[key] = true
	r.wg.Add(1)
	r.mu.Unlock()
	go r.run(ctx, key)
	return true
}

// wait blocks until every running retrier has stopped (tests).
func (r *checkpointCleanupRetrier) wait() { r.wg.Wait() }

func (r *checkpointCleanupRetrier) run(ctx context.Context, vmID string) {
	defer func() {
		r.mu.Lock()
		delete(r.active, vmID)
		r.mu.Unlock()
		r.wg.Done()
	}()
	end := time.Now().Add(r.maxDuration)
	for {
		t := time.NewTimer(r.interval)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-t.C:
		}
		done, err := r.attempt(ctx, vmID)
		if done {
			slog.Info("hyperv: backup checkpoint cleanup finished", "vmId", vmID)
			return
		}
		if errors.Is(err, backup.ErrUntrustedStateDir) {
			// Nothing in an untrusted folder is acted on, so retrying only
			// repeats the refusal: say so once and stop.
			slog.Error("hyperv: the checkpoint state folder is not private to SYSTEM and Administrators or holds a state file that is not a regular file; stopped retrying a backup checkpoint cleanup",
				"vmId", vmID, "folder", hypervCheckpointStateDir(), "reason", checkpointStateReason(err))
			return
		}
		if err != nil {
			slog.Warn("hyperv: backup checkpoint cleanup failed; will retry", "vmId", vmID, "error", err.Error())
		}
		if !time.Now().Before(end) {
			slog.Error("hyperv: gave up retrying a backup checkpoint cleanup in this process; the next run of the VM or the next helper start retries it", "vmId", vmID, "after", r.maxDuration.String())
			return
		}
	}
}

// attempt reports done when the VM has no entry left.
func (r *checkpointCleanupRetrier) attempt(ctx context.Context, vmID string) (bool, error) {
	release, err := acquireVMLock(vmID)
	if errors.Is(err, backup.ErrLockBusy) {
		return false, nil // a run of this VM holds it
	}
	if err != nil {
		return false, err
	}
	defer release()
	e, ok, err := journalGet(vmID)
	if err != nil {
		return false, err
	}
	if !ok {
		return true, nil
	}
	if err := recoverCheckpointEntry(ctx, e); err != nil {
		return false, err
	}
	return true, nil
}

// runStartupCheckpointRecovery recovers the journal once and hands every
// entry still there (failed, or held by a live run) to the retrier. retrying
// is true when entries are left and every one of them has a retrier; it is
// false when the journal could not be read afterwards or an entry left has
// no valid VM id. A state folder or journal that cannot be trusted is acted
// on not at all: the untrusted-state error, no retrier.
func runStartupCheckpointRecovery(ctx context.Context, r *checkpointCleanupRetrier) (n int, retrying bool, err error) {
	if err := checkpointStateRecoverable(); err != nil {
		return 0, false, err
	}
	n, err = recoverCheckpointJournal(ctx)
	left, lerr := journalEntries()
	if lerr != nil {
		return n, false, errors.Join(err, lerr)
	}
	retrying = len(left) > 0
	for _, e := range left {
		if !hyperv.ValidGUID(e.VMID) {
			retrying = false
			continue
		}
		// false means a retrier for the VM is already running.
		r.start(context.Background(), e.VMID)
	}
	return n, retrying, err
}

// startHypervCheckpointRecoveryAtStartup recovers, in the background, the
// backup checkpoints a killed run of this helper left behind. Windows only.
func startHypervCheckpointRecoveryAtStartup(log *slog.Logger) {
	if runtime.GOOS != "windows" {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), hypervCheckpointStartupRecoveryTimeout)
		defer cancel()
		recoverHypervCheckpointsAtStartup(ctx, log, checkpointCleanupRetries)
	}()
}

// recoverHypervCheckpointsAtStartup runs the start-up recovery and logs what
// it achieved. It runs once per helper process; a state folder that cannot be
// trusted is logged once, at Error, and nothing is acted on.
func recoverHypervCheckpointsAtStartup(ctx context.Context, log *slog.Logger, r *checkpointCleanupRetrier) {
	if err := checkpointStateRecoverable(); err != nil {
		log.Error("Hyper-V checkpoint state folder is not private to SYSTEM and Administrators or holds a state file that is not a regular file; checkpoint recovery acts on nothing until it is",
			"folder", hypervCheckpointStateDir(), "reason", checkpointStateReason(err))
		return
	}
	n, retrying, err := runStartupCheckpointRecovery(ctx, r)
	if n > 0 {
		log.Info("recovered Hyper-V backup checkpoints left by an earlier run", "count", n)
	}
	switch {
	case err == nil:
	case retrying:
		log.Warn("Hyper-V backup checkpoint recovery incomplete; retrying in the background", "recovered", n, "error", err.Error())
	default:
		log.Error("Hyper-V backup checkpoint recovery failed and no retry is scheduled; the checkpoint journal needs attention",
			"recovered", n, "journal", hypervCheckpointJournalPath(), "error", err.Error())
	}
}
