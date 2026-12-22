package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/hyperv"
)

// W06 of #13125: the restore journal that pins a checkpoint restore's folders,
// the cleaners that honour it, and start-up recovery.

const cpJournalVMID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"

// cpJournalEntry is a valid journal entry for folders under base.
func cpJournalEntry(base, name, state string) restoreJournalEntry {
	dest := filepath.Join(base, restoreDestPrefix+name)
	staging := filepath.Join(base, restoreStagingPrefix+name)
	e := restoreJournalEntry{
		SnapshotID: "snap-" + name, Dest: dest, Staging: staging, VMName: "VM-" + name,
		State: state, StartedAt: time.Now().UTC(),
		Import: hyperv.CheckpointImportParams{
			VMName: "VM-" + name, Dest: dest,
			StagingVHD: filepath.Join(staging, "vm", "Virtual Hard Disks"),
		},
	}
	if state == restoreStateImported || state == restoreStatePinned {
		e.VMID = cpJournalVMID
	}
	return e
}

func mustPutCPJournal(t *testing.T, e restoreJournalEntry) {
	t.Helper()
	if err := restoreJournalPut(e); err != nil {
		t.Fatalf("put %s entry %s: %v", e.State, filepath.Base(e.Dest), err)
	}
}

func TestRestoreJournal_PutRemoveAndPins(t *testing.T) {
	useCPRestoreStateDir(t)
	base := t.TempDir()
	prepared := cpJournalEntry(base, "prepared", restoreStatePrepared)
	imported := cpJournalEntry(base, "imported", restoreStateImported)
	pinned := cpJournalEntry(base, "pinned", restoreStatePinned)
	verified := cpJournalEntry(base, "verified", restoreStateVerified)
	for _, e := range []restoreJournalEntry{prepared, imported, pinned, verified} {
		mustPutCPJournal(t, e)
	}

	pins, err := restoreJournalPinned()
	if err != nil {
		t.Fatalf("pins: %v", err)
	}
	for _, e := range []restoreJournalEntry{prepared, imported, pinned} {
		for _, dir := range []string{e.Dest, e.Staging} {
			if !pins[pinKey(dir)] {
				t.Fatalf("a %s entry must pin %s", e.State, dir)
			}
			if !pins[pinKey(strings.ToUpper(dir))] {
				t.Fatalf("pins must compare case-insensitively: %s", strings.ToUpper(dir))
			}
		}
	}
	for _, dir := range []string{verified.Dest, verified.Staging} {
		if pins[pinKey(dir)] {
			t.Fatalf("a verified entry must not pin %s", dir)
		}
	}
	if len(pins) != 6 {
		t.Fatalf("pins = %d folders, want 6 (dest+staging of three unverified entries)", len(pins))
	}

	// Putting the same destination again replaces its entry.
	again := prepared
	again.State = restoreStateImported
	again.VMID = cpJournalVMID
	mustPutCPJournal(t, again)
	if entries := cpJournal(t); len(entries) != 4 {
		t.Fatalf("a second put for one destination must replace the entry, got %d entries", len(entries))
	}

	if err := restoreJournalRemove(imported.Dest); err != nil {
		t.Fatalf("remove: %v", err)
	}
	// A case variant of the destination drops the entry too (Windows paths).
	if err := restoreJournalRemove(strings.ToUpper(pinned.Dest)); err != nil {
		t.Fatalf("remove (case variant): %v", err)
	}
	var left []string
	for _, e := range cpJournal(t) {
		left = append(left, e.Dest)
	}
	slices.Sort(left)
	want := []string{prepared.Dest, verified.Dest}
	slices.Sort(want)
	if !slices.Equal(left, want) {
		t.Fatalf("after removing imported and pinned, want prepared and verified left, got %v", left)
	}
	if err := restoreJournalRemove(filepath.Join(base, restoreDestPrefix+"absent")); err != nil {
		t.Fatalf("removing an absent entry must not fail: %v", err)
	}
}

func TestRestoreJournal_RefusesInvalidEntries(t *testing.T) {
	base := t.TempDir()
	cases := []struct {
		name   string
		mutate func(e *restoreJournalEntry)
	}{
		{"relative destination", func(e *restoreJournalEntry) { e.Dest = restoreDestPrefix + "x"; e.Import.Dest = e.Dest }},
		{"destination without the breeze-restore- prefix", func(e *restoreJournalEntry) {
			e.Dest = filepath.Join(base, "Windows")
			e.Import.Dest = e.Dest
		}},
		{"relative staging", func(e *restoreJournalEntry) { e.Staging = restoreStagingPrefix + "x" }},
		{"export staging prefix", func(e *restoreJournalEntry) {
			e.Staging = filepath.Join(base, "breeze-hyperv-restore-x")
			e.Import.StagingVHD = filepath.Join(e.Staging, "vm", "Virtual Hard Disks")
		}},
		{"unknown state", func(e *restoreJournalEntry) { e.State = "weird" }},
		{"bad VM id", func(e *restoreJournalEntry) { e.VMID = "not-a-guid" }},
		{"import plan destination mismatch", func(e *restoreJournalEntry) { e.Import.Dest = filepath.Join(base, restoreDestPrefix+"other") }},
		{"import plan staging not under staging", func(e *restoreJournalEntry) {
			e.Import.StagingVHD = filepath.Join(base, "elsewhere", "Virtual Hard Disks")
		}},
		{"no start time", func(e *restoreJournalEntry) { e.StartedAt = time.Time{} }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			useCPRestoreStateDir(t)
			e := cpJournalEntry(base, "x", restoreStatePrepared)
			tc.mutate(&e)
			if err := restoreJournalPut(e); err == nil {
				t.Fatal("an invalid entry must be refused, got nil error")
			}
			if _, err := os.Stat(hypervRestoreJournalPath()); !os.IsNotExist(err) {
				t.Fatalf("nothing may be written for a refused entry (stat err %v)", err)
			}
		})
	}

	t.Run("a journal holding an invalid entry is unreadable and pins every restore staging folder", func(t *testing.T) {
		useCPRestoreStateDir(t)
		mustPutCPJournal(t, cpJournalEntry(base, "good", restoreStatePrepared)) // creates the private state folder
		bad := cpJournalEntry(base, "bad", restoreStatePrepared)
		bad.Dest = restoreDestPrefix + "relative"
		data, err := json.Marshal(restoreJournalFile{Version: restoreJournalVersion, Entries: []restoreJournalEntry{bad}})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(hypervRestoreJournalPath(), data, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := restoreJournalEntries(); err == nil {
			t.Fatal("a journal with an invalid entry must be refused, got nil error")
		}
		if !hypervStagingDirPinned(filepath.Join(base, restoreStagingPrefix+"x")) {
			t.Fatal("with the journal unreadable, a checkpoint restore staging folder must count as pinned")
		}
		if hypervStagingDirPinned(filepath.Join(base, "breeze-hyperv-restore-x")) {
			t.Fatal("an export restore staging folder must not be pinned just because the journal is unreadable")
		}
	})
}

// cpOldStagingDir makes a staging dir whose alive marker is 2 hours old.
func cpOldStagingDir(t *testing.T, base, name string) string {
	t.Helper()
	dir := filepath.Join(base, name)
	if err := os.MkdirAll(filepath.Join(dir, "vm"), 0o755); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * time.Hour)
	marker := filepath.Join(dir, hypervStagingAliveMarker)
	if err := os.WriteFile(marker, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(marker, old, old); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(dir, old, old); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestSweepOrphanedHypervStaging_SkipsPinnedDirs(t *testing.T) {
	t.Run("a pinned checkpoint restore dir survives and an unpinned one is removed", func(t *testing.T) {
		useCPRestoreStateDir(t)
		base := t.TempDir()
		pinnedDir := cpOldStagingDir(t, base, restoreStagingPrefix+"pinned")
		otherDir := cpOldStagingDir(t, base, restoreStagingPrefix+"other")
		e := cpJournalEntry(base, "pinned", restoreStatePrepared)
		if e.Staging != pinnedDir {
			t.Fatalf("test setup: entry staging %q != %q", e.Staging, pinnedDir)
		}
		mustPutCPJournal(t, e)

		if n := sweepOrphanedHypervStaging([]string{base}, time.Hour, 24*time.Hour); n != 1 {
			t.Fatalf("removed %d dirs, want 1 (only the unpinned one)", n)
		}
		assertCPExists(t, "pinned staging dir", pinnedDir)
		assertCPGone(t, "unpinned staging dir", otherDir)
	})

	t.Run("with an unreadable journal an export dir is removed and a checkpoint restore dir is kept", func(t *testing.T) {
		useCPRestoreStateDir(t)
		base := t.TempDir()
		mustPutCPJournal(t, cpJournalEntry(base, "seed", restoreStatePrepared)) // creates the state folder
		if err := os.WriteFile(hypervRestoreJournalPath(), []byte("{ this is not json"), 0o600); err != nil {
			t.Fatal(err)
		}
		exportDir := cpOldStagingDir(t, base, "breeze-hyperv-restore-old")
		cpDir := cpOldStagingDir(t, base, restoreStagingPrefix+"unpinned")

		if n := sweepOrphanedHypervStaging([]string{base}, time.Hour, 24*time.Hour); n != 1 {
			t.Fatalf("removed %d dirs, want 1 (the export dir only)", n)
		}
		assertCPGone(t, "old export staging dir", exportDir)
		assertCPExists(t, "checkpoint restore staging dir (journal unreadable)", cpDir)
	})
}

func TestRecoverRestoreJournal_ImportedButUnverified(t *testing.T) {
	const foundID, otherID = "11111111-2222-4333-8444-555555555555", "66666666-7777-4888-9999-aaaaaaaaaaaa"
	removeDest := func(_ context.Context, _, dest string) (bool, bool, error) {
		return true, true, os.RemoveAll(dest)
	}
	cases := []struct {
		name      string
		state     string
		find      func(context.Context, string) ([]string, error)
		finish    func(context.Context, string, hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error)
		remove    func(context.Context, string, string) (bool, bool, error)
		holdLock  bool
		wantCalls []string
		wantN     int
		wantErr   bool
		wantDest  bool   // destination still on disk
		wantStage bool   // staging still on disk
		wantState string // journal entry state afterwards, "" when dropped
	}{
		{
			name: "no VM keeps files: both folders removed", state: restoreStateImported,
			find:      func(context.Context, string) ([]string, error) { return []string{}, nil },
			wantCalls: []string{"find"}, wantN: 1,
		},
		{
			name: "the VM verifies: destination kept, staging removed", state: restoreStateImported,
			find: func(context.Context, string) ([]string, error) { return []string{foundID}, nil },
			finish: func(context.Context, string, hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error) {
				return &hyperv.RestoreResult{}, nil
			},
			wantCalls: []string{"find", "finish"}, wantN: 1, wantDest: true,
		},
		{
			name: "the VM fails verification and is removed", state: restoreStateImported,
			find: func(context.Context, string) ([]string, error) { return []string{foundID}, nil },
			finish: func(context.Context, string, hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error) {
				return nil, &hyperv.CheckpointMismatchError{VMID: foundID, Reasons: "x", State: "Off", Checkpoints: 0}
			},
			remove:    removeDest,
			wantCalls: []string{"find", "finish", "remove"}, wantN: 1,
		},
		{
			name: "the VM fails verification and cannot be removed: pinned", state: restoreStateImported,
			find: func(context.Context, string) ([]string, error) { return []string{foundID}, nil },
			finish: func(context.Context, string, hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error) {
				return nil, &hyperv.CheckpointMismatchError{VMID: foundID, Reasons: "x", State: "Off", Checkpoints: 0}
			},
			remove: func(context.Context, string, string) (bool, bool, error) {
				return false, false, errors.New("Remove-VM : in use")
			},
			wantCalls: []string{"find", "finish", "remove"}, wantErr: true, wantDest: true, wantStage: true, wantState: restoreStatePinned,
		},
		{
			name: "a plain finish error pins and never removes", state: restoreStateImported,
			find: func(context.Context, string) ([]string, error) { return []string{foundID}, nil },
			finish: func(context.Context, string, hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error) {
				return nil, errors.New("timed out")
			},
			wantCalls: []string{"find", "finish"}, wantErr: true, wantDest: true, wantStage: true, wantState: restoreStatePinned,
		},
		{
			name: "a mismatch on a running VM pins and never removes", state: restoreStateImported,
			find: func(context.Context, string) ([]string, error) { return []string{foundID}, nil },
			finish: func(context.Context, string, hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error) {
				return nil, &hyperv.CheckpointMismatchError{VMID: foundID, Reasons: "x", State: "Running", Checkpoints: 0}
			},
			wantCalls: []string{"find", "finish"}, wantErr: true, wantDest: true, wantStage: true, wantState: restoreStatePinned,
		},
		{
			name: "a mismatch on a VM with a checkpoint pins and never removes", state: restoreStateImported,
			find: func(context.Context, string) ([]string, error) { return []string{foundID}, nil },
			finish: func(context.Context, string, hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error) {
				return nil, &hyperv.CheckpointMismatchError{VMID: foundID, Reasons: "x", State: "Off", Checkpoints: 1}
			},
			wantCalls: []string{"find", "finish"}, wantErr: true, wantDest: true, wantStage: true, wantState: restoreStatePinned,
		},
		{
			name: "the VM is removed but its folder is not: staging removed, entry pinned", state: restoreStateImported,
			find: func(context.Context, string) ([]string, error) { return []string{foundID}, nil },
			finish: func(context.Context, string, hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error) {
				return nil, &hyperv.CheckpointMismatchError{VMID: foundID, Reasons: "x", State: "Off", Checkpoints: 0}
			},
			remove:    func(context.Context, string, string) (bool, bool, error) { return true, false, nil },
			wantCalls: []string{"find", "finish", "remove"}, wantErr: true, wantDest: true, wantStage: false, wantState: restoreStatePinned,
		},
		{
			name: "a pinned entry whose VM is still there is never re-verified", state: restoreStatePinned,
			find:      func(context.Context, string) ([]string, error) { return []string{foundID}, nil },
			wantCalls: []string{"find"}, wantErr: true, wantDest: true, wantStage: true, wantState: restoreStatePinned,
		},
		{
			name: "a pinned entry whose VM is gone: both folders removed", state: restoreStatePinned,
			find:      func(context.Context, string) ([]string, error) { return []string{}, nil },
			wantCalls: []string{"find"}, wantN: 1,
		},
		{
			name: "the lookup fails: pinned", state: restoreStateImported,
			find:      func(context.Context, string) ([]string, error) { return nil, errors.New("Get-VM timed out") },
			wantCalls: []string{"find"}, wantErr: true, wantDest: true, wantStage: true, wantState: restoreStatePinned,
		},
		{
			name: "two VMs keep files: pinned", state: restoreStateImported,
			find:      func(context.Context, string) ([]string, error) { return []string{foundID, otherID}, nil },
			wantCalls: []string{"find"}, wantErr: true, wantDest: true, wantStage: true, wantState: restoreStatePinned,
		},
		{
			name: "verified entry: staging removed without a lookup", state: restoreStateVerified,
			wantCalls: nil, wantN: 1, wantDest: true,
		},
		{
			name: "a live run holds the lock: entry untouched", state: restoreStateImported, holdLock: true,
			wantCalls: nil, wantDest: true, wantStage: true, wantState: restoreStateImported,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			useCPRestoreStateDir(t)
			s := stubCheckpointSeams(t)
			s.findFn, s.finishFn, s.removeFn = tc.find, tc.finish, tc.remove
			base := t.TempDir()
			e := cpJournalEntry(base, "rec", tc.state)
			for _, dir := range []string{e.Dest, e.Staging} {
				if err := os.MkdirAll(filepath.Join(dir, "sub"), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			mustPutCPJournal(t, e)
			if tc.holdLock {
				release, err := acquireRestoreLock(e.Dest)
				if err != nil {
					t.Fatalf("test setup: take the restore lock: %v", err)
				}
				defer release()
			}

			n, err := recoverRestoreJournal(context.Background())
			if n != tc.wantN || (err != nil) != tc.wantErr {
				t.Fatalf("recover = (%d, %v), want n=%d error=%t", n, err, tc.wantN, tc.wantErr)
			}
			assertCPCalls(t, s, tc.wantCalls...)
			if tc.wantDest {
				assertCPExists(t, "destination", e.Dest)
			} else {
				assertCPGone(t, "destination", e.Dest)
			}
			if tc.wantStage {
				assertCPExists(t, "staging", e.Staging)
			} else {
				assertCPGone(t, "staging", e.Staging)
			}
			entries := cpJournal(t)
			if tc.wantState == "" {
				if len(entries) != 0 {
					t.Fatalf("the entry must be dropped, journal = %+v", entries)
				}
				return
			}
			if len(entries) != 1 || entries[0].State != tc.wantState {
				t.Fatalf("journal must hold one %s entry, got %+v", tc.wantState, entries)
			}
		})
	}
}
