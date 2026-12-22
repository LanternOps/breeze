package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/backupipc"
)

// W06 of #13125: the whole checkpoint restore flow with every Hyper-V seam
// stubbed and the restore journal in a throwaway state folder.

const (
	cpFlowVMName = "APP01-restored"
	cpFlowVMID   = "5d1f9b2e-7a3c-4e8d-9b6a-2c4e6f8a0b1d"
)

type cpFlow struct {
	*cpRestoreHarness
	m       *hyperv.CheckpointManifest
	content cpRestoreContent
	seams   *cpSeams
	state   string
	// import is the plan the import seam last received.
	importMu sync.Mutex
	imported hyperv.CheckpointImportParams
}

func newCPFlow(t *testing.T, id string, mutate func(m *hyperv.CheckpointManifest)) *cpFlow {
	t.Helper()
	f := &cpFlow{cpRestoreHarness: newCPRestoreHarness(t)}
	f.state = useCPRestoreStateDir(t)
	f.seams = stubCheckpointSeams(t)
	f.m, f.content = newCheckpointRestoreManifest(id)
	if mutate != nil {
		mutate(f.m)
	}
	publishCheckpointRestoreSnapshot(t, f.store, id, f.m, f.content, f.m.Files)
	return f
}

func (f *cpFlow) payload(t *testing.T) json.RawMessage {
	t.Helper()
	return cpRestorePayload(t, map[string]any{"snapshotId": f.m.ID, "backupKind": "hyperv_checkpoint", "vmName": cpFlowVMName})
}

func (f *cpFlow) restore(t *testing.T) backupipc.BackupCommandResult {
	t.Helper()
	return execHypervRestore(context.Background(), f.payload(t), f.mgr)
}

// planOf is the plan the import seam received (zero before it was called).
func (f *cpFlow) planOf() hyperv.CheckpointImportParams {
	f.importMu.Lock()
	defer f.importMu.Unlock()
	return f.imported
}

func (f *cpFlow) capture(p hyperv.CheckpointImportParams) {
	f.importMu.Lock()
	f.imported = p
	f.importMu.Unlock()
}

func cpStagingOf(p hyperv.CheckpointImportParams) string {
	return filepath.Dir(filepath.Dir(p.StagingVHD))
}

func cpJournal(t *testing.T) []restoreJournalEntry {
	t.Helper()
	entries, err := restoreJournalEntries()
	if err != nil {
		t.Fatalf("read the restore journal: %v", err)
	}
	return entries
}

func assertCPJournalEmpty(t *testing.T) {
	t.Helper()
	if entries := cpJournal(t); len(entries) != 0 {
		t.Fatalf("restore journal must be empty, got %+v", entries)
	}
}

func assertNoCPStaging(t *testing.T, base string) {
	t.Helper()
	entries, err := os.ReadDir(base)
	if err != nil {
		t.Fatalf("read staging base: %v", err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), restoreStagingPrefix) {
			t.Fatalf("checkpoint restore staging dir %q must be removed from %s", e.Name(), base)
		}
	}
}

func assertCPCalls(t *testing.T, s *cpSeams, want ...string) {
	t.Helper()
	if got := s.callList(); !slices.Equal(got, want) {
		t.Fatalf("seam calls = %v, want exactly %v", got, want)
	}
}

func assertCPExists(t *testing.T, what, p string) {
	t.Helper()
	if _, err := os.Stat(p); err != nil {
		t.Fatalf("%s %s must still exist: %v", what, p, err)
	}
}

func assertCPGone(t *testing.T, what, p string) {
	t.Helper()
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatalf("%s %s must be removed (stat err %v)", what, p, err)
	}
}

func TestExecHypervCheckpointRestore_ImportsAndRemovesStagingAfterVerification(t *testing.T) {
	f := newCPFlow(t, "hv-cpflow-ok", nil)
	f.seams.importFn = func(_ context.Context, p hyperv.CheckpointImportParams) (string, error) {
		f.capture(p)
		for _, file := range f.m.Files {
			var target string
			switch {
			case file.Role == hyperv.RoleDisk && file.NodeID == "d0":
				target = filepath.Join(p.ParentsDir, path.Base(file.SourcePath))
			case file.Role == hyperv.RoleDisk:
				target = filepath.Join(p.StagingVHD, path.Base(file.SourcePath))
			default:
				target = filepath.Join(filepath.Dir(p.ConfigPath), path.Base(file.SourcePath))
			}
			got, err := os.ReadFile(target)
			if err != nil || string(got) != string(f.content[file.SourcePath]) {
				t.Errorf("at import time %s must hold the exact bytes of %s (err %v)", target, file.SourcePath, err)
			}
		}
		entries, err := restoreJournalEntries()
		if err != nil || len(entries) != 1 {
			t.Errorf("at import time the journal must hold exactly one entry, got %+v (err %v)", entries, err)
			return cpFlowVMID, nil
		}
		e := entries[0]
		if e.State != restoreStatePrepared || e.Dest != p.Dest || e.Staging != cpStagingOf(p) {
			t.Errorf("at import time the entry must be prepared and name Dest %q and staging %q, got %+v", p.Dest, cpStagingOf(p), e)
		}
		return cpFlowVMID, nil
	}
	f.seams.finishFn = func(_ context.Context, vmID string, p hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error) {
		entries, err := restoreJournalEntries()
		if err != nil || len(entries) != 1 || entries[0].State != restoreStateImported || entries[0].VMID != cpFlowVMID {
			t.Errorf("at finish time the journal must hold one imported entry with VM id %s, got %+v (err %v)", cpFlowVMID, entries, err)
		}
		if vmID != cpFlowVMID {
			t.Errorf("finish got VM id %q, want %q", vmID, cpFlowVMID)
		}
		return &hyperv.RestoreResult{VMName: p.VMName, NewVMID: vmID, RestorePath: p.Dest, Status: "completed"}, nil
	}

	res := f.restore(t)
	if !res.Success {
		t.Fatalf("restore failed: %s", res.Stderr)
	}
	var out hyperv.RestoreResult
	if err := json.Unmarshal([]byte(res.Stdout), &out); err != nil || out.VMName != cpFlowVMName {
		t.Fatalf("result must decode with VM name %q, got %q (err %v)", cpFlowVMName, res.Stdout, err)
	}
	assertCPCalls(t, f.seams, "import", "finish")
	assertNoCPStaging(t, f.stagingBase)
	assertCPJournalEmpty(t)
	assertCPExists(t, "destination", f.planOf().Dest)
}

func TestExecHypervCheckpointRestore_BadFileNeverReachesImport(t *testing.T) {
	f := newCPFlow(t, "hv-cpflow-bad", nil)
	const bad = "Virtual Hard Disks/data.vhdx"
	corruptCPRestoreObject(t, f.cpRestoreHarness, f.content, cpRestoreFileBySource(t, f.m, bad), func(b []byte) []byte {
		b[0] ^= 0xff
		return b
	})

	res := f.restore(t)
	if res.Success {
		t.Fatal("a corrupt file must fail the restore")
	}
	if !strings.Contains(res.Stderr, bad) || !strings.HasSuffix(res.Stderr, "; nothing was restored") {
		t.Fatalf("Stderr %q must name %q and end %q", res.Stderr, bad, "; nothing was restored")
	}
	assertCPCalls(t, f.seams)
	assertCPDirEmpty(t, "destination root", f.destRoot)
	assertCPDirEmpty(t, "staging base", f.stagingBase)
	assertCPJournalEmpty(t)
}

func TestExecHypervCheckpointRestore_FinishFailureRemovesTheVM(t *testing.T) {
	f := newCPFlow(t, "hv-cpflow-finish", nil)
	f.seams.importFn = func(_ context.Context, p hyperv.CheckpointImportParams) (string, error) {
		f.capture(p)
		return cpFlowVMID, nil
	}
	f.seams.finishFn = func(context.Context, string, hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error) {
		return nil, errors.New("chain of SCSI 0:0 does not match")
	}
	f.seams.removeFn = func(_ context.Context, vmID, dest string) (bool, bool, error) {
		if vmID != cpFlowVMID {
			t.Errorf("remove got VM id %q, want %q", vmID, cpFlowVMID)
		}
		return true, true, os.RemoveAll(dest)
	}

	res := f.restore(t)
	if res.Success {
		t.Fatal("a failed verification must fail the restore")
	}
	if !strings.Contains(res.Stderr, "failed verification") || !strings.HasSuffix(res.Stderr, "; the imported VM was removed") {
		t.Fatalf("Stderr %q must say the VM failed verification and end %q", res.Stderr, "; the imported VM was removed")
	}
	assertCPCalls(t, f.seams, "import", "finish", "remove")
	assertNoCPStaging(t, f.stagingBase)
	assertCPDirEmpty(t, "destination root", f.destRoot)
	assertCPJournalEmpty(t)
}

func TestExecHypervCheckpointRestore_RemoveVMFailurePinsEverything(t *testing.T) {
	f := newCPFlow(t, "hv-cpflow-pin", nil)
	f.seams.importFn = func(_ context.Context, p hyperv.CheckpointImportParams) (string, error) {
		f.capture(p)
		return cpFlowVMID, nil
	}
	f.seams.finishFn = func(context.Context, string, hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error) {
		return nil, errors.New("chain of SCSI 0:0 does not match")
	}
	f.seams.removeFn = func(context.Context, string, string) (bool, bool, error) {
		return false, false, errors.New("Remove-VM : the VM is in use")
	}

	res := f.restore(t)
	plan := f.planOf()
	dest, staging := plan.Dest, cpStagingOf(plan)
	if res.Success {
		t.Fatal("a VM that cannot be removed must fail the restore")
	}
	for _, want := range []string{cpFlowVMName, cpFlowVMID, dest, staging, "was not confirmed"} {
		if !strings.Contains(res.Stderr, want) {
			t.Fatalf("Stderr %q must name %q", res.Stderr, want)
		}
	}
	assertCPExists(t, "staging", staging)
	assertCPExists(t, "destination", dest)
	entries := cpJournal(t)
	if len(entries) != 1 || entries[0].State != restoreStatePinned || entries[0].VMID != cpFlowVMID {
		t.Fatalf("journal must hold one pinned entry for VM %s, got %+v", cpFlowVMID, entries)
	}
	// No cleaner may delete what a registered VM still uses.
	if n := sweepOrphanedHypervStaging([]string{f.stagingBase}, 0, 0); n != 0 {
		t.Fatalf("the orphan sweep removed %d dirs, want 0 (pinned staging must stay)", n)
	}
	assertCPExists(t, "staging after the sweep", staging)
	finishRes := backupipc.BackupCommandResult{}
	finishHypervStaging(&finishRes, staging)
	assertCPExists(t, "staging after finishHypervStaging", staging)
}

func TestExecHypervCheckpointRestore_RemovedVMButFolderKept(t *testing.T) {
	f := newCPFlow(t, "hv-cpflow-folderkept", nil)
	f.seams.importFn = func(_ context.Context, p hyperv.CheckpointImportParams) (string, error) {
		f.capture(p)
		return cpFlowVMID, nil
	}
	f.seams.finishFn = func(context.Context, string, hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error) {
		return nil, errors.New("chain of SCSI 0:0 does not match")
	}
	f.seams.removeFn = func(context.Context, string, string) (bool, bool, error) { return true, false, nil }

	res := f.restore(t)
	plan := f.planOf()
	if res.Success {
		t.Fatal("a failed verification must fail the restore")
	}
	if !strings.Contains(res.Stderr, "could not be removed yet") {
		t.Fatalf("Stderr %q must say the folder could not be removed yet", res.Stderr)
	}
	assertCPCalls(t, f.seams, "import", "finish", "remove")
	assertCPGone(t, "staging", cpStagingOf(plan))
	assertCPExists(t, "destination", plan.Dest)
	if entries := cpJournal(t); len(entries) != 1 || entries[0].State != restoreStatePinned {
		t.Fatalf("journal must hold one pinned entry, got %+v", entries)
	}
}

func TestExecHypervCheckpointRestore_ImportFailure(t *testing.T) {
	const otherID = "7e8f9a0b-1c2d-4e3f-8a4b-5c6d7e8f9a0b"
	cases := []struct {
		name        string
		find        func(context.Context, string) ([]string, error)
		remove      func(context.Context, string, string) (bool, bool, error)
		wantCalls   []string
		wantContain []string
		wantSuffix  string
		pinned      bool
	}{
		{
			name:        "no VM registered: nothing was restored",
			find:        func(context.Context, string) ([]string, error) { return nil, nil },
			wantCalls:   []string{"import", "find"},
			wantContain: []string{"importing the VM failed"},
			wantSuffix:  "; nothing was restored",
		},
		{
			name: "imported VM is removed",
			find: func(context.Context, string) ([]string, error) { return []string{otherID}, nil },
			remove: func(_ context.Context, _, dest string) (bool, bool, error) {
				return true, true, os.RemoveAll(dest)
			},
			wantCalls:   []string{"import", "find", "remove"},
			wantContain: []string{"importing the VM failed"},
			wantSuffix:  "; the imported VM was removed",
		},
		{
			name: "a VM whose removal fails pins both folders",
			find: func(context.Context, string) ([]string, error) { return []string{otherID}, nil },
			remove: func(context.Context, string, string) (bool, bool, error) {
				return false, false, errors.New("Remove-VM : the VM is in use")
			},
			wantCalls:   []string{"import", "find", "remove"},
			wantContain: []string{"importing the VM failed", "was not confirmed", otherID},
			pinned:      true,
		},
		{
			name: "every VM is removed even when the first removal leaves its folder",
			find: func(context.Context, string) ([]string, error) { return []string{otherID, cpFlowVMID}, nil },
			remove: func() func(context.Context, string, string) (bool, bool, error) {
				n := 0
				return func(_ context.Context, _, dest string) (bool, bool, error) {
					n++
					if n == 1 {
						return true, false, nil
					}
					return true, true, os.RemoveAll(dest)
				}
			}(),
			wantCalls:   []string{"import", "find", "remove", "remove"},
			wantContain: []string{"importing the VM failed"},
			wantSuffix:  "; the imported VM was removed",
		},
		{
			name:        "lookup failure pins both folders",
			find:        func(context.Context, string) ([]string, error) { return nil, errors.New("Get-VM timed out") },
			wantCalls:   []string{"import", "find"},
			wantContain: []string{"could not check whether a VM was registered"},
			pinned:      true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newCPFlow(t, "hv-cpflow-impfail", nil)
			f.seams.importFn = func(_ context.Context, p hyperv.CheckpointImportParams) (string, error) {
				f.capture(p)
				return "", errors.New("Import-VM : timed out")
			}
			f.seams.findFn = tc.find
			f.seams.removeFn = tc.remove

			res := f.restore(t)
			plan := f.planOf()
			if res.Success {
				t.Fatal("a failed import must fail the restore")
			}
			for _, want := range tc.wantContain {
				if !strings.Contains(res.Stderr, want) {
					t.Fatalf("Stderr %q must contain %q", res.Stderr, want)
				}
			}
			if tc.wantSuffix != "" && !strings.HasSuffix(res.Stderr, tc.wantSuffix) {
				t.Fatalf("Stderr %q must end %q", res.Stderr, tc.wantSuffix)
			}
			assertCPCalls(t, f.seams, tc.wantCalls...)
			if tc.pinned {
				assertCPExists(t, "destination", plan.Dest)
				assertCPExists(t, "staging", cpStagingOf(plan))
				if entries := cpJournal(t); len(entries) != 1 || entries[0].State != restoreStatePinned {
					t.Fatalf("journal must hold one pinned entry, got %+v", entries)
				}
				return
			}
			assertCPGone(t, "destination", plan.Dest)
			assertCPGone(t, "staging", cpStagingOf(plan))
			assertCPJournalEmpty(t)
		})
	}
}

// cpBlockedDownloadProvider holds the download of one key until its context
// ends, signalling started when it begins to wait.
type cpBlockedDownloadProvider struct {
	*downloadRecorder
	blockKey string
	started  chan struct{}
	once     sync.Once
}

func (p *cpBlockedDownloadProvider) DownloadContext(ctx context.Context, remote, local string) error {
	if remote == p.blockKey {
		p.once.Do(func() { close(p.started) })
		<-ctx.Done()
		return ctx.Err()
	}
	return p.downloadRecorder.DownloadContext(ctx, remote, local)
}

// newBlockedCPFlow publishes a snapshot and gives the restore a manager whose
// download of data.vhdx blocks until the run is stopped.
func newBlockedCPFlow(t *testing.T, id string) (*cpFlow, *cpBlockedDownloadProvider) {
	t.Helper()
	f := newCPFlow(t, id, nil)
	fastHypervGuard(t)
	bp := &cpBlockedDownloadProvider{
		downloadRecorder: f.store,
		blockKey:         cpRestoreFileBySource(t, f.m, "Virtual Hard Disks/data.vhdx").BackupPath,
		started:          make(chan struct{}),
	}
	f.mgr = backup.NewBackupManager(backup.BackupConfig{Provider: bp, StagingDir: f.stagingBase, AgentID: "agent-1"})
	return f, bp
}

func restoreWithin(t *testing.T, f *cpFlow, ctx context.Context, limit time.Duration) backupipc.BackupCommandResult {
	t.Helper()
	done := make(chan backupipc.BackupCommandResult, 1)
	go func() { done <- execHypervRestore(ctx, f.payload(t), f.mgr) }()
	select {
	case r := <-done:
		return r
	case <-time.After(limit):
		t.Fatalf("the restore did not return within %s", limit)
		return backupipc.BackupCommandResult{}
	}
}

func assertCPAbandoned(t *testing.T, f *cpFlow) {
	t.Helper()
	assertCPCalls(t, f.seams)
	assertCPDirEmpty(t, "destination root", f.destRoot)
	assertCPDirEmpty(t, "staging base", f.stagingBase)
	assertCPJournalEmpty(t)
}

func TestExecHypervCheckpointRestore_StopDuringDownloadReportsBackupStopped(t *testing.T) {
	f, bp := newBlockedCPFlow(t, "hv-cpflow-stop")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		<-bp.started
		cancel()
	}()

	res := restoreWithin(t, f, ctx, 10*time.Second)
	if res.Success || !strings.HasPrefix(res.Stderr, "backup stopped:") {
		t.Fatalf("want a failure starting %q, got success=%t stderr=%q", "backup stopped:", res.Success, res.Stderr)
	}
	assertCPAbandoned(t, f)
}

// A stop that arrives once the import has started must not reach the import,
// the verification or the removal: each seam gets a live context.
func TestExecHypervCheckpointRestore_StopDoesNotReachImportVerifyOrRemove(t *testing.T) {
	f := newCPFlow(t, "hv-cpflow-stopimport", nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	seen := map[string]error{}
	note := func(seam string, c context.Context) {
		mu.Lock()
		seen[seam] = c.Err()
		mu.Unlock()
	}
	f.seams.importFn = func(c context.Context, p hyperv.CheckpointImportParams) (string, error) {
		f.capture(p)
		cancel() // the stop lands while the import runs
		note("import", c)
		return cpFlowVMID, nil
	}
	f.seams.finishFn = func(c context.Context, _ string, _ hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error) {
		note("finish", c)
		return nil, errors.New("chain of SCSI 0:0 does not match")
	}
	f.seams.removeFn = func(c context.Context, _, dest string) (bool, bool, error) {
		note("remove", c)
		return true, true, os.RemoveAll(dest)
	}

	res := execHypervRestore(ctx, f.payload(t), f.mgr)
	if res.Success || !strings.HasSuffix(res.Stderr, "; the imported VM was removed") {
		t.Fatalf("want the failed verification removed, got success=%t stderr=%q", res.Success, res.Stderr)
	}
	assertCPCalls(t, f.seams, "import", "finish", "remove")
	mu.Lock()
	defer mu.Unlock()
	for _, seam := range []string{"import", "finish", "remove"} {
		if err, ok := seen[seam]; !ok || err != nil {
			t.Fatalf("the %s seam must get a context that is not cancelled, got err %v (called %t)", seam, err, ok)
		}
	}
	assertNoCPStaging(t, f.stagingBase)
	assertCPJournalEmpty(t)
}

// cpCancelAfterLastProvider cancels the run once every file has downloaded.
type cpCancelAfterLastProvider struct {
	*downloadRecorder
	total  int
	done   int
	mu     sync.Mutex
	cancel context.CancelFunc
}

func (p *cpCancelAfterLastProvider) DownloadContext(ctx context.Context, remote, local string) error {
	err := p.downloadRecorder.DownloadContext(ctx, remote, local)
	if err == nil && !strings.HasSuffix(remote, "/manifest.json") {
		p.mu.Lock()
		p.done++
		last := p.done == p.total
		p.mu.Unlock()
		if last {
			p.cancel()
		}
	}
	return err
}

func TestExecHypervCheckpointRestore_StopAfterLastFileKeepsImportFromStarting(t *testing.T) {
	f := newCPFlow(t, "hv-cpflow-stoplast", nil)
	fastHypervGuard(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bp := &cpCancelAfterLastProvider{downloadRecorder: f.store, total: len(f.m.Files), cancel: cancel}
	f.mgr = backup.NewBackupManager(backup.BackupConfig{Provider: bp, StagingDir: f.stagingBase, AgentID: "agent-1"})

	res := restoreWithin(t, f, ctx, 10*time.Second)
	if res.Success || !strings.HasPrefix(res.Stderr, "backup stopped:") {
		t.Fatalf("want a failure starting %q, got success=%t stderr=%q", "backup stopped:", res.Success, res.Stderr)
	}
	bp.mu.Lock()
	done := bp.done
	bp.mu.Unlock()
	if done != len(f.m.Files) {
		t.Fatalf("test setup: %d of %d files downloaded before the stop", done, len(f.m.Files))
	}
	assertCPAbandoned(t, f)
}

func TestExecHypervCheckpointRestore_GuardAbortsDownload(t *testing.T) {
	f, bp := newBlockedCPFlow(t, "hv-cpflow-guard")
	spaceTripsAfter(t, bp.started)

	res := restoreWithin(t, f, context.Background(), 10*time.Second)
	if res.Success || !strings.HasPrefix(res.Stderr, "staging_volume_low:") {
		t.Fatalf("want a failure starting %q, got success=%t stderr=%q", "staging_volume_low:", res.Success, res.Stderr)
	}
	if !strings.Contains(res.Stderr, "fell to 3.0 GiB") {
		t.Fatalf("Stderr %q must say the free space fell to 3.0 GiB", res.Stderr)
	}
	assertCPAbandoned(t, f)
}

func TestExecHypervCheckpointRestore_VTPMWarning(t *testing.T) {
	for _, vtpm := range []bool{true, false} {
		name := "vTPM"
		if !vtpm {
			name = "no vTPM"
		}
		t.Run(name, func(t *testing.T) {
			f := newCPFlow(t, "hv-cpflow-vtpm", func(m *hyperv.CheckpointManifest) { m.VTPM = vtpm })
			f.seams.importFn = func(_ context.Context, p hyperv.CheckpointImportParams) (string, error) {
				f.capture(p)
				return cpFlowVMID, nil
			}
			f.seams.finishFn = func(_ context.Context, vmID string, p hyperv.CheckpointImportParams) (*hyperv.RestoreResult, error) {
				return &hyperv.RestoreResult{VMName: p.VMName, NewVMID: vmID, RestorePath: p.Dest, Status: "completed"}, nil
			}
			res := f.restore(t)
			if !res.Success {
				t.Fatalf("restore failed: %s", res.Stderr)
			}
			var out hyperv.RestoreResult
			if err := json.Unmarshal([]byte(res.Stdout), &out); err != nil {
				t.Fatalf("decode result %q: %v", res.Stdout, err)
			}
			found := false
			for _, w := range out.Warnings {
				found = found || w == checkpointRestoreVTPMWarning
			}
			if found != vtpm {
				t.Fatalf("vTPM warning present = %t, want %t (warnings %v)", found, vtpm, out.Warnings)
			}
		})
	}
}

func TestExecHypervCheckpointRestore_UntrustedStateFolderRefused(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the 0777 folder is a unix permission case")
	}
	f := newCPFlow(t, "hv-cpflow-untrusted", nil)
	loose := filepath.Join(t.TempDir(), "loose")
	if err := os.Mkdir(loose, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(loose, 0o777); err != nil {
		t.Fatal(err)
	}
	hypervCheckpointStateDir = func() string { return loose } // useCPRestoreStateDir restores the seam

	res := f.restore(t)
	const prefix = "Hyper-V restore: the agent's Hyper-V checkpoint state folder"
	if res.Success || !strings.HasPrefix(res.Stderr, prefix) {
		t.Fatalf("want a refusal starting %q, got success=%t stderr=%q", prefix, res.Success, res.Stderr)
	}
	if d := f.store.downloads(); len(d) != 0 {
		t.Fatalf("downloads %v, want none", d)
	}
	assertCPCalls(t, f.seams)
	assertCPDirEmpty(t, "staging base", f.stagingBase)
	assertCPDirEmpty(t, "destination root", f.destRoot)
}
