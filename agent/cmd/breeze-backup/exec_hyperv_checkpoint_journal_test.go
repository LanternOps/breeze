package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/config"
)

const (
	jVMA = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
	jVMB = "0f0e0d0c-0b0a-4908-8706-050403020100"
	jCPA = "85d69e56-1f2a-4b3c-9d4e-5f6a7b8c9d0e"
)

func jName(n int) string {
	return fmt.Sprintf("%s%032x", hyperv.CheckpointNamePrefix, n)
}

// stubCheckpoint is one checkpoint on the fake host.
type stubCheckpoint struct {
	vmID, id, name string
	created        time.Time
}

// checkpointHost fakes the Hyper-V side of the checkpoint lifecycle seams and
// records every call.
type checkpointHost struct {
	mu          sync.Mutex
	checkpoints []stubCheckpoint
	findCalls   []string
	deleteCalls []string
	deleteErrs  []error // consumed in order; nil entries succeed
	restores    []string
	restoreErr  error
	mergeCalls  int
	mergeLeaves [][]string
	merging     func(call int) bool
	mergeErr    error
}

func (h *checkpointHost) find(_ context.Context, vmID, name string) (hyperv.CheckpointCandidate, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.findCalls = append(h.findCalls, vmID+"/"+name)
	c := hyperv.CheckpointCandidate{VMFound: true}
	for _, cp := range h.checkpoints {
		// Like the script's -ceq: exact, case-sensitive.
		if strings.EqualFold(cp.vmID, vmID) && cp.name == name {
			if c.Count == 0 {
				c.CheckpointID, c.Name, c.CreationTime = cp.id, cp.name, cp.created
			}
			c.Count++
		}
	}
	return c, nil
}

// del is the delete script: by GUID, and only when the checkpoint is on vmID,
// named exactly name, created no earlier than notBefore; otherwise the
// script's mismatch, and nothing is deleted.
func (h *checkpointHost) del(_ context.Context, vmID, cpID, name string, notBefore time.Time) (hyperv.CheckpointDeletion, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.deleteCalls = append(h.deleteCalls, vmID+"/"+cpID)
	if len(h.deleteErrs) > 0 {
		err := h.deleteErrs[0]
		h.deleteErrs = h.deleteErrs[1:]
		if err != nil {
			return hyperv.CheckpointDeletion{}, err
		}
	}
	if notBefore.IsZero() || !hyperv.ValidBackupCheckpointName(name) {
		return hyperv.CheckpointDeletion{}, errors.New("stub: delete without a name or a creation-time bound")
	}
	for i, cp := range h.checkpoints {
		if strings.EqualFold(cp.id, cpID) {
			switch {
			case !strings.EqualFold(cp.vmID, vmID):
				return hyperv.CheckpointDeletion{}, &hyperv.CheckpointNotOursError{Mismatch: "vm"}
			case cp.name != name:
				return hyperv.CheckpointDeletion{}, &hyperv.CheckpointNotOursError{Mismatch: "name"}
			case cp.created.Before(notBefore):
				return hyperv.CheckpointDeletion{}, &hyperv.CheckpointNotOursError{Mismatch: "creationTime"}
			}
			h.checkpoints = append(h.checkpoints[:i], h.checkpoints[i+1:]...)
			return hyperv.CheckpointDeletion{Deleted: true}, nil
		}
	}
	return hyperv.CheckpointDeletion{Absent: true}, nil
}

func (h *checkpointHost) restore(_ context.Context, vmID, typ string) (hyperv.CheckpointTypeRestore, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.restores = append(h.restores, vmID+"="+typ)
	if h.restoreErr != nil {
		return hyperv.CheckpointTypeRestore{}, h.restoreErr
	}
	return hyperv.CheckpointTypeRestore{VMFound: true, Changed: true, Previous: "ProductionOnly"}, nil
}

func (h *checkpointHost) merge(_ context.Context, vmID string, leaves []string) (hyperv.CheckpointMergeStatus, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.mergeCalls++
	h.mergeLeaves = append(h.mergeLeaves, append([]string(nil), leaves...))
	if h.mergeErr != nil {
		return hyperv.CheckpointMergeStatus{}, h.mergeErr
	}
	m := h.merging != nil && h.merging(h.mergeCalls)
	return hyperv.CheckpointMergeStatus{Merging: m, VMFound: true}, nil
}

func (h *checkpointHost) calls() (finds, deletes, restores []string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string(nil), h.findCalls...), append([]string(nil), h.deleteCalls...), append([]string(nil), h.restores...)
}

// installCheckpointHost points the checkpoint state folder at a private temp
// dir and the lifecycle seams at h, with a short merge wait.
func installCheckpointHost(t *testing.T, h *checkpointHost) string {
	t.Helper()
	// t.TempDir() is 0755 under the usual umask; the state folder must be
	// private, as the agent creates it.
	dir := filepath.Join(t.TempDir(), "hyperv-checkpoints")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	oldStateDir := hypervCheckpointStateDir
	oldFind, oldDel, oldRestore, oldMerge := findOwnedCheckpoint, deleteBackupCheckpoint, restoreCheckpointType, checkpointMerging
	oldWait, oldPoll := checkpointMergeWait, checkpointMergePollInterval
	hypervCheckpointStateDir = func() string { return dir }
	findOwnedCheckpoint = h.find
	deleteBackupCheckpoint = h.del
	restoreCheckpointType = h.restore
	checkpointMerging = h.merge
	checkpointMergeWait = 200 * time.Millisecond
	checkpointMergePollInterval = 5 * time.Millisecond
	t.Cleanup(func() {
		hypervCheckpointStateDir = oldStateDir
		findOwnedCheckpoint, deleteBackupCheckpoint, restoreCheckpointType, checkpointMerging = oldFind, oldDel, oldRestore, oldMerge
		checkpointMergeWait, checkpointMergePollInterval = oldWait, oldPoll
	})
	return dir
}

func mustPut(t *testing.T, e checkpointJournalEntry) {
	t.Helper()
	if err := journalPut(e); err != nil {
		t.Fatalf("journalPut: %v", err)
	}
}

func TestCheckpointJournal_PutGetRemoveRoundTrip(t *testing.T) {
	installCheckpointHost(t, &checkpointHost{})
	if _, ok, err := journalGet(jVMA); err != nil || ok {
		t.Fatalf("empty journal: ok=%v err=%v", ok, err)
	}
	intent := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	a := checkpointJournalEntry{VMID: jVMA, VMName: "APP01", CheckpointName: jName(1), OriginalCheckpointType: "Production",
		State: checkpointStateCreating, IntentAt: intent}
	mustPut(t, a)
	mustPut(t, checkpointJournalEntry{VMID: jVMB, VMName: "DB01", CheckpointName: jName(2), State: checkpointStateCreating, IntentAt: intent})

	got, ok, err := journalGet(strings.ToUpper(jVMA))
	if err != nil || !ok {
		t.Fatalf("journalGet: ok=%v err=%v", ok, err)
	}
	if got.CheckpointName != a.CheckpointName || got.OriginalCheckpointType != "Production" || !got.IntentAt.Equal(intent) || got.State != checkpointStateCreating {
		t.Fatalf("round trip: %+v", got)
	}

	// One entry per VM: a second put replaces it.
	a.State, a.CheckpointID, a.LeafPaths = checkpointStateLive, jCPA, []string{`C:\VMs\APP01\APP01_X.avhdx`}
	mustPut(t, a)
	entries, err := journalEntries()
	if err != nil || len(entries) != 2 {
		t.Fatalf("entries = %+v, %v; want 2", entries, err)
	}
	got, _, _ = journalGet(jVMA)
	if got.State != checkpointStateLive || got.CheckpointID != jCPA || len(got.LeafPaths) != 1 {
		t.Fatalf("replaced entry: %+v", got)
	}

	if runtime.GOOS != "windows" {
		fi, err := os.Stat(hypervCheckpointJournalPath())
		if err != nil {
			t.Fatal(err)
		}
		if perm := fi.Mode().Perm(); perm != 0o600 {
			t.Fatalf("journal mode = %o, want 0600", perm)
		}
	}
	// No temp files are left beside the journal.
	matches, _ := filepath.Glob(filepath.Join(filepath.Dir(hypervCheckpointJournalPath()), "*.tmp"))
	if len(matches) != 0 {
		t.Fatalf("temp files left: %v", matches)
	}

	if err := journalRemove(jVMA); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := journalGet(jVMA); ok {
		t.Fatal("entry still present after remove")
	}
	if err := journalRemove(jVMA); err != nil {
		t.Fatalf("removing an absent entry: %v", err)
	}
	if _, ok, _ := journalGet(jVMB); !ok {
		t.Fatal("the other VM's entry was removed")
	}

	for _, bad := range []checkpointJournalEntry{
		{VMID: "not-a-guid", CheckpointName: jName(3), State: checkpointStateCreating, IntentAt: intent},
		{VMID: jVMA, CheckpointName: "nightly", State: checkpointStateCreating, IntentAt: intent},
		{VMID: jVMA, CheckpointName: jName(3), State: "done", IntentAt: intent},
		{VMID: jVMA, CheckpointName: jName(3), State: checkpointStateCreating},
		{VMID: jVMA, CheckpointName: jName(3), CheckpointID: "x", State: checkpointStateLive, IntentAt: intent},
	} {
		if err := journalPut(bad); err == nil {
			t.Fatalf("journalPut(%+v): want an error", bad)
		}
	}
}

func TestCheckpointJournal_MalformedFileIsNeverOverwritten(t *testing.T) {
	installCheckpointHost(t, &checkpointHost{})
	if err := os.WriteFile(hypervCheckpointJournalPath(), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := journalPut(checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), State: checkpointStateCreating, IntentAt: time.Now()}); err == nil {
		t.Fatal("journalPut over a malformed journal: want an error")
	}
	if b, _ := os.ReadFile(hypervCheckpointJournalPath()); string(b) != "{not json" {
		t.Fatalf("malformed journal was overwritten: %q", b)
	}
	if _, err := recoverCheckpointJournal(context.Background()); err == nil {
		t.Fatal("recovery of a malformed journal: want an error")
	}
}

func TestRecoverCheckpointJournal_RecoversWhenLockObtained(t *testing.T) {
	h := &checkpointHost{checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: jName(1), created: time.Now()}}}
	calls := 0
	h.merging = func(int) bool { calls++; return calls < 3 } // merging twice, then over
	installCheckpointHost(t, h)
	leaves := []string{`C:\VMs\APP01\APP01_85D69E56.avhdx`}
	mustPut(t, checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateLive,
		IntentAt: time.Now().Add(-time.Hour), LeafPaths: leaves})

	n, err := recoverCheckpointJournal(context.Background())
	if err != nil || n != 1 {
		t.Fatalf("recover = %d, %v; want 1, nil", n, err)
	}
	finds, deletes, restores := h.calls()
	if len(finds) != 0 {
		t.Fatalf("a GUID entry must not look checkpoints up by name: %v", finds)
	}
	if len(deletes) != 1 || deletes[0] != jVMA+"/"+jCPA {
		t.Fatalf("deletes = %v, want the journaled GUID", deletes)
	}
	if len(restores) != 0 {
		t.Fatalf("no original type journaled, yet restored: %v", restores)
	}
	if h.mergeCalls != 3 || len(h.mergeLeaves[0]) != 1 || h.mergeLeaves[0][0] != leaves[0] {
		t.Fatalf("merge polled %d times with %v; want 3 with the journaled leaf paths", h.mergeCalls, h.mergeLeaves)
	}
	if _, ok, _ := journalGet(jVMA); ok {
		t.Fatal("entry kept after the merge ended")
	}
}

func TestRecoverCheckpointJournal_SkipsWhenLockBusy(t *testing.T) {
	h := &checkpointHost{checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: jName(1), created: time.Now()}}}
	installCheckpointHost(t, h)
	mustPut(t, checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateLive, IntentAt: time.Now()})

	// A live run of that VM holds its lock.
	release, err := backup.AcquireFileLock(hypervVMLockPath(jVMA))
	if err != nil {
		t.Fatal(err)
	}
	defer release()

	n, err := recoverCheckpointJournal(context.Background())
	if err != nil || n != 0 {
		t.Fatalf("recover = %d, %v; want 0, nil", n, err)
	}
	if _, deletes, _ := h.calls(); len(deletes) != 0 {
		t.Fatalf("deleted while the owner holds the lock: %v", deletes)
	}
	if _, ok, _ := journalGet(jVMA); !ok {
		t.Fatal("entry removed while the owner holds the lock")
	}
}

func TestRecoverCheckpointJournal_IntentWithoutGUIDNeedsExactNameAndCreationTime(t *testing.T) {
	// Past checkpointCreateSettleWindow: a checkpoint not found is not coming.
	intent := time.Now().Add(-time.Hour).UTC().Truncate(time.Second)
	name := jName(7)
	for _, tc := range []struct {
		desc        string
		checkpoints []stubCheckpoint
		wantDelete  string
		wantErr     bool
		wantKept    bool
	}{
		{desc: "one exact match created after the intent", checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: name, created: intent.Add(2 * time.Second)}},
			wantDelete: jVMA + "/" + jCPA},
		{desc: "one exact match created 30 s before the intent (clock tolerance)", checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: name, created: intent.Add(-30 * time.Second)}},
			wantDelete: jVMA + "/" + jCPA},
		{desc: "created two minutes before the intent", checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: name, created: intent.Add(-2 * time.Minute)}},
			wantErr: true, wantKept: true},
		{desc: "two checkpoints with the name", checkpoints: []stubCheckpoint{
			{vmID: jVMA, id: jCPA, name: name, created: intent.Add(time.Second)},
			{vmID: jVMA, id: "11111111-2222-4333-8444-555555555555", name: name, created: intent.Add(2 * time.Second)},
		}, wantErr: true, wantKept: true},
		{desc: "same name in other case", checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: strings.ToUpper(name), created: intent.Add(time.Second)}}},
		{desc: "no checkpoint was created", checkpoints: nil},
		{desc: "exact name on another VM only", checkpoints: []stubCheckpoint{{vmID: jVMB, id: jCPA, name: name, created: intent.Add(time.Second)}}},
	} {
		t.Run(tc.desc, func(t *testing.T) {
			h := &checkpointHost{checkpoints: tc.checkpoints}
			installCheckpointHost(t, h)
			mustPut(t, checkpointJournalEntry{VMID: jVMA, CheckpointName: name, State: checkpointStateCreating, IntentAt: intent})

			n, err := recoverCheckpointJournal(context.Background())
			if tc.wantErr != (err != nil) {
				t.Fatalf("recover = %d, %v; wantErr %v", n, err, tc.wantErr)
			}
			_, deletes, _ := h.calls()
			if tc.wantDelete == "" && len(deletes) != 0 {
				t.Fatalf("deleted %v; the checkpoint is not provably ours", deletes)
			}
			if tc.wantDelete != "" && (len(deletes) != 1 || deletes[0] != tc.wantDelete) {
				t.Fatalf("deletes = %v, want [%s]", deletes, tc.wantDelete)
			}
			_, ok, _ := journalGet(jVMA)
			if ok != tc.wantKept {
				t.Fatalf("entry kept = %v, want %v", ok, tc.wantKept)
			}
			if tc.wantErr && !strings.Contains(err.Error(), name) {
				t.Fatalf("error %q does not name the checkpoint", err)
			}
		})
	}
}

func TestRecoverCheckpointJournal_NeverDeletesUnjournaledCheckpoints(t *testing.T) {
	now := time.Now()
	var host []stubCheckpoint
	for i, age := range []time.Duration{0, time.Minute, time.Hour, 24 * time.Hour, 90 * 24 * time.Hour, -time.Hour} {
		host = append(host,
			stubCheckpoint{vmID: jVMA, id: fmt.Sprintf("aaaaaaaa-0000-4000-8000-%012d", i), name: jName(100 + i), created: now.Add(-age)},
			stubCheckpoint{vmID: jVMB, id: fmt.Sprintf("bbbbbbbb-0000-4000-8000-%012d", i), name: jName(200 + i), created: now.Add(-age)},
		)
	}

	t.Run("empty journal", func(t *testing.T) {
		h := &checkpointHost{checkpoints: append([]stubCheckpoint(nil), host...)}
		installCheckpointHost(t, h)
		n, err := recoverCheckpointJournal(context.Background())
		if err != nil || n != 0 {
			t.Fatalf("recover = %d, %v", n, err)
		}
		finds, deletes, restores := h.calls()
		if len(finds)+len(deletes)+len(restores) != 0 || h.mergeCalls != 0 {
			t.Fatalf("an empty journal touched the host: finds %v deletes %v restores %v merges %d", finds, deletes, restores, h.mergeCalls)
		}
	})

	t.Run("journal names other checkpoints", func(t *testing.T) {
		h := &checkpointHost{checkpoints: append([]stubCheckpoint(nil), host...)}
		installCheckpointHost(t, h)
		// VM A: an intent whose checkpoint was never created (past the
		// settle window); VM B: a GUID that no longer exists. Neither may
		// lead to another checkpoint.
		mustPut(t, checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(999), State: checkpointStateCreating, IntentAt: now.Add(-time.Hour)})
		mustPut(t, checkpointJournalEntry{VMID: jVMB, CheckpointName: jName(998), CheckpointID: "cccccccc-0000-4000-8000-000000000000", State: checkpointStateLive, IntentAt: now})
		n, err := recoverCheckpointJournal(context.Background())
		if err != nil || n != 2 {
			t.Fatalf("recover = %d, %v; want 2, nil", n, err)
		}
		_, deletes, _ := h.calls()
		for _, d := range deletes {
			if d != jVMB+"/cccccccc-0000-4000-8000-000000000000" {
				t.Fatalf("deleted %s, which no journal entry names", d)
			}
		}
		h.mu.Lock()
		left := len(h.checkpoints)
		h.mu.Unlock()
		if left != len(host) {
			t.Fatalf("host has %d checkpoints after recovery, want all %d", left, len(host))
		}
	})
}

func TestRecoverCheckpointJournal_RestoresOriginalType(t *testing.T) {
	h := &checkpointHost{}
	installCheckpointHost(t, h)
	// A crash between Set-VM and its finally: intent journaled with the VM's
	// own type, no checkpoint created (past the settle window).
	mustPut(t, checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), OriginalCheckpointType: "Production",
		State: checkpointStateCreating, IntentAt: time.Now().Add(-time.Hour)})
	n, err := recoverCheckpointJournal(context.Background())
	if err != nil || n != 1 {
		t.Fatalf("recover = %d, %v", n, err)
	}
	if _, _, restores := h.calls(); len(restores) != 1 || restores[0] != jVMA+"=Production" {
		t.Fatalf("restores = %v, want [%s=Production]", restores, jVMA)
	}
	if _, ok, _ := journalGet(jVMA); ok {
		t.Fatal("entry kept after recovery")
	}

	// A failed restore keeps the entry and names what failed.
	h2 := &checkpointHost{restoreErr: errors.New("Set-VM failed")}
	installCheckpointHost(t, h2)
	mustPut(t, checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), OriginalCheckpointType: "Standard",
		State: checkpointStateCreating, IntentAt: time.Now()})
	if _, err := recoverCheckpointJournal(context.Background()); err == nil || !strings.Contains(err.Error(), "checkpoint type") {
		t.Fatalf("recover with a failing restore = %v; want an error naming the checkpoint type", err)
	}
	if e, ok, _ := journalGet(jVMA); !ok || e.OriginalCheckpointType != "Standard" {
		t.Fatalf("entry after a failed restore: %+v ok=%v", e, ok)
	}
}

func TestRecoverCheckpointJournal_KeepsEntryUntilMergeEnds(t *testing.T) {
	h := &checkpointHost{checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: jName(1), created: time.Now()}}}
	h.merging = func(int) bool { return true }
	installCheckpointHost(t, h)
	mustPut(t, checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, OriginalCheckpointType: "Production",
		State: checkpointStateLive, IntentAt: time.Now(), LeafPaths: []string{`C:\a.avhdx`}})

	if _, err := recoverCheckpointJournal(context.Background()); err == nil || !strings.Contains(err.Error(), "merg") {
		t.Fatalf("recover with a merge still running = %v; want an error about the merge", err)
	}
	e, ok, err := journalGet(jVMA)
	if err != nil || !ok {
		t.Fatalf("entry removed while the merge runs: ok=%v err=%v", ok, err)
	}
	if e.State != checkpointStateMerging {
		t.Fatalf("entry state = %q, want merging", e.State)
	}
	// The type was restored once; a later retry must not override a change
	// the operator makes in between.
	if e.OriginalCheckpointType != "" {
		t.Fatalf("OriginalCheckpointType = %q after a successful restore; want it cleared", e.OriginalCheckpointType)
	}
	if e.CheckpointID != jCPA || len(e.LeafPaths) != 1 {
		t.Fatalf("entry lost its checkpoint facts: %+v", e)
	}

	// The next attempt, once the merge is over, removes it.
	h.merging = func(int) bool { return false }
	if n, err := recoverCheckpointJournal(context.Background()); err != nil || n != 1 {
		t.Fatalf("second recover = %d, %v", n, err)
	}
	if _, ok, _ := journalGet(jVMA); ok {
		t.Fatal("entry kept after the merge ended")
	}
	if _, _, restores := h.calls(); len(restores) != 1 {
		t.Fatalf("restores = %v; want exactly one", restores)
	}
}

func TestRecoverCheckpointJournal_ReportsDeleteError(t *testing.T) {
	h := &checkpointHost{
		checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: jName(1), created: time.Now()}},
		deleteErrs:  []error{errors.New("Remove-VMSnapshot: the operation failed")},
	}
	installCheckpointHost(t, h)
	want := checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateLive, IntentAt: time.Now().UTC().Truncate(time.Second)}
	mustPut(t, want)

	_, err := recoverCheckpointJournal(context.Background())
	if err == nil || !strings.Contains(err.Error(), "delete") || !strings.Contains(err.Error(), jCPA) || !strings.Contains(err.Error(), "Remove-VMSnapshot") {
		t.Fatalf("recover = %v; want an error naming the failed delete of %s", err, jCPA)
	}
	got, ok, _ := journalGet(jVMA)
	if !ok || got.State != checkpointStateLive || got.CheckpointID != jCPA {
		t.Fatalf("entry after a failed delete: %+v ok=%v", got, ok)
	}
	if h.mergeCalls != 0 {
		t.Fatal("waited for a merge although the delete failed")
	}
}

func TestRecoverCheckpointEntry_AbsentCheckpointIsAlreadyGone(t *testing.T) {
	h := &checkpointHost{}
	installCheckpointHost(t, h)
	e := checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateMerging, IntentAt: time.Now()}
	mustPut(t, e)
	if err := recoverCheckpointEntry(context.Background(), e); err != nil {
		t.Fatalf("recover an entry whose checkpoint is gone: %v", err)
	}
	if _, ok, _ := journalGet(jVMA); ok {
		t.Fatal("entry kept")
	}
}

func TestRecoverCheckpointEntry_MergeCheckErrorKeepsEntry(t *testing.T) {
	h := &checkpointHost{mergeErr: errors.New("Get-VM failed")}
	installCheckpointHost(t, h)
	e := checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateLive, IntentAt: time.Now()}
	mustPut(t, e)
	if err := recoverCheckpointEntry(context.Background(), e); err == nil || !strings.Contains(err.Error(), "Get-VM failed") {
		t.Fatalf("recover = %v", err)
	}
	if got, ok, _ := journalGet(jVMA); !ok || got.State != checkpointStateMerging {
		t.Fatalf("entry after a failed merge check: %+v ok=%v", got, ok)
	}
}

func TestCheckpointCleanupRetrier_RetriesUntilRecoveredOnePerVM(t *testing.T) {
	h := &checkpointHost{
		checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: jName(1), created: time.Now()}},
		deleteErrs:  []error{errors.New("busy 1"), errors.New("busy 2")},
	}
	installCheckpointHost(t, h)
	mustPut(t, checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateLive, IntentAt: time.Now()})

	r := newCheckpointCleanupRetrier(5*time.Millisecond, 5*time.Second)
	if !r.start(context.Background(), jVMA) {
		t.Fatal("first start refused")
	}
	if r.start(context.Background(), strings.ToUpper(jVMA)) {
		t.Fatal("a second retrier for the same VM started")
	}
	r.wait()
	if _, ok, _ := journalGet(jVMA); ok {
		t.Fatal("entry kept after the retrier succeeded")
	}
	if _, deletes, _ := h.calls(); len(deletes) != 3 {
		t.Fatalf("delete attempts = %d, want 3 (two failures, then success)", len(deletes))
	}
	// Done: a new retrier for the VM may start again.
	if !r.start(context.Background(), jVMA) {
		t.Fatal("retrier could not start again after finishing")
	}
	r.wait()
}

func TestCheckpointCleanupRetrier_SkipsAttemptWhileLockBusyAndGivesUpAtCap(t *testing.T) {
	h := &checkpointHost{checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: jName(1), created: time.Now()}}}
	installCheckpointHost(t, h)
	mustPut(t, checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateLive, IntentAt: time.Now()})
	release, err := backup.AcquireFileLock(hypervVMLockPath(jVMA))
	if err != nil {
		t.Fatal(err)
	}
	defer release()

	r := newCheckpointCleanupRetrier(5*time.Millisecond, 60*time.Millisecond)
	start := time.Now()
	r.start(context.Background(), jVMA)
	r.wait()
	if time.Since(start) > 5*time.Second {
		t.Fatal("retrier did not stop at its cap")
	}
	if _, deletes, _ := h.calls(); len(deletes) != 0 {
		t.Fatalf("retrier deleted while another holder had the VM lock: %v", deletes)
	}
	if _, ok, _ := journalGet(jVMA); !ok {
		t.Fatal("entry removed")
	}
}

func TestCheckpointCleanupRetrier_StopsWhenEntryGone(t *testing.T) {
	h := &checkpointHost{}
	installCheckpointHost(t, h)
	r := newCheckpointCleanupRetrier(5*time.Millisecond, 5*time.Second)
	r.start(context.Background(), jVMA)
	r.wait()
	if finds, deletes, _ := h.calls(); len(finds)+len(deletes) != 0 {
		t.Fatalf("retrier touched the host with no entry: %v %v", finds, deletes)
	}
}

func TestStartupCheckpointRecovery_StartsRetrierForFailures(t *testing.T) {
	h := &checkpointHost{
		checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: jName(1), created: time.Now()}},
		deleteErrs:  []error{errors.New("busy")},
	}
	installCheckpointHost(t, h)
	mustPut(t, checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateLive, IntentAt: time.Now()})
	r := newCheckpointCleanupRetrier(5*time.Millisecond, 5*time.Second)
	n, _, err := runStartupCheckpointRecovery(context.Background(), r)
	if err == nil || n != 0 {
		t.Fatalf("startup recovery = %d, %v; want 0 and the delete error", n, err)
	}
	r.wait()
	if _, ok, _ := journalGet(jVMA); ok {
		t.Fatal("the retrier did not finish the cleanup")
	}
}

func TestCheckpointRecoveryDefaults(t *testing.T) {
	if checkpointMergeWait != hypervCheckpointMergeWait || hypervCheckpointMergeWait != 30*time.Minute {
		t.Fatalf("merge wait = %s (const %s), want 30m", checkpointMergeWait, hypervCheckpointMergeWait)
	}
	if checkpointCleanupRetries.interval != 5*time.Minute || checkpointCleanupRetries.maxDuration != 2*time.Hour {
		t.Fatalf("retrier = every %s for %s, want every 5m for 2h", checkpointCleanupRetries.interval, checkpointCleanupRetries.maxDuration)
	}
	// Every state file lives in its own private folder under the data dir.
	if got, want := defaultHypervCheckpointStateDir(), filepath.Join(config.GetDataDir(), "backup", "hyperv-checkpoints"); got != want {
		t.Fatalf("state folder = %q, want %q", got, want)
	}
	if got := hypervVMLockFileName(strings.ToUpper(jVMA)); got != "vm-"+jVMA+".lock" {
		t.Fatalf("VM lock file = %q", got)
	}
	dir := hypervCheckpointStateDir()
	if got := hypervCheckpointJournalPath(); got != filepath.Join(dir, "journal.json") {
		t.Fatalf("journal = %q, want journal.json in %s", got, dir)
	}
	if got := hypervVMLockPath(jVMA); got != filepath.Join(dir, "vm-"+jVMA+".lock") {
		t.Fatalf("VM lock = %q, want it in %s", got, dir)
	}
}

// A creating intent whose checkpoint is not found is kept while Hyper-V could
// still finish it (checkpointCreateSettleWindow after the intent), then
// removed. A checkpoint that appears meanwhile and is provably ours is
// deleted.
func TestRecoverCheckpointEntry_CreatingIntentWaitsOutTheSettleWindow(t *testing.T) {
	if want := hyperv.CheckpointCreateTimeout + 20*time.Minute; checkpointCreateSettleWindow != want {
		t.Fatalf("settle window = %s, want the create timeout + 20m (%s)", checkpointCreateSettleWindow, want)
	}
	if checkpointCreateSettleWindow != 30*time.Minute {
		t.Fatalf("settle window = %s, want 30m", checkpointCreateSettleWindow)
	}
	name := jName(5)
	for _, tc := range []struct {
		desc       string
		age        time.Duration
		appeared   bool
		wantErr    string
		wantKept   bool
		wantDelete bool
	}{
		{desc: "within the window, not found", age: 5 * time.Minute, wantErr: "may still be appearing", wantKept: true},
		{desc: "after the window, not found", age: 31 * time.Minute},
		{desc: "within the window, found and owned", age: 5 * time.Minute, appeared: true, wantDelete: true},
	} {
		t.Run(tc.desc, func(t *testing.T) {
			intent := time.Now().Add(-tc.age).UTC()
			h := &checkpointHost{}
			if tc.appeared {
				h.checkpoints = []stubCheckpoint{{vmID: jVMA, id: jCPA, name: name, created: intent.Add(time.Minute)}}
			}
			installCheckpointHost(t, h)
			e := checkpointJournalEntry{VMID: jVMA, CheckpointName: name, State: checkpointStateCreating, IntentAt: intent}
			mustPut(t, e)
			err := recoverCheckpointEntry(context.Background(), e)
			if tc.wantErr == "" && err != nil {
				t.Fatalf("recover = %v, want nil", err)
			}
			if tc.wantErr != "" && (err == nil || !strings.Contains(err.Error(), tc.wantErr) || !strings.Contains(err.Error(), name)) {
				t.Fatalf("recover = %v, want an error naming %s and containing %q", err, name, tc.wantErr)
			}
			got, ok, _ := journalGet(jVMA)
			if ok != tc.wantKept {
				t.Fatalf("entry kept = %v (%+v), want %v", ok, got, tc.wantKept)
			}
			if ok && (got.State != checkpointStateCreating || got.CheckpointID != "" || !got.IntentAt.Equal(intent)) {
				t.Fatalf("kept entry %+v, want the intent unchanged", got)
			}
			finds, deletes, _ := h.calls()
			if len(finds) != 1 {
				t.Fatalf("finds %v, want one lookup by the intent's name", finds)
			}
			if tc.wantDelete != (len(deletes) == 1 && deletes[0] == jVMA+"/"+jCPA) || !tc.wantDelete && len(deletes) != 0 {
				t.Fatalf("deletes %v, wantDelete %v", deletes, tc.wantDelete)
			}
		})
	}
}
