package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/volinfo"
)

// What a checkpoint backup's job message says its cleanup achieved: only
// what is known to have happened.

// stopOnFirstDisk makes the first disk upload stop the run and wait for the
// stop to land.
func stopOnFirstDisk(h *cpHarness, cancel context.CancelFunc) {
	h.provider = &hookProvider{LocalProvider: h.local, onUpload: func(c context.Context, _, remote string) error {
		if strings.Contains(remote, "/Virtual Hard Disks/") {
			cancel()
			<-c.Done()
			return c.Err()
		}
		return nil
	}}
}

// A merge whose status could not be read is not "still merging": the job
// says the end of the merge could not be confirmed, and why.
func TestExecHypervCheckpointBackup_MergeNotConfirmedIsNotStillMerging(t *testing.T) {
	reason := func(h *cpHarness) string {
		return `could not tell whether the merge after deleting backup checkpoint "` + h.firstName() + `" (` + cpID1 + `) of VM ` + cpVMID + ` is over: stub: Get-VM failed`
	}
	t.Run("success warning", func(t *testing.T) {
		h := newCPHarness(t)
		h.host.mergeErr = errors.New("stub: Get-VM failed\nAt line:2 char:1")
		ok, stdout, stderr := h.run(context.Background(), nil)
		if !ok {
			t.Fatalf("expected success, got %q", stderr)
		}
		want := `the backup checkpoint "` + h.firstName() + `" of VM "Accounting VM" was deleted, but the end of the merge could not be confirmed (` + reason(h) + `); the agent keeps checking`
		if got := decodeCPResult(t, stdout).Warning; got != want {
			t.Fatalf("warning\n%q\nwant\n%q", got, want)
		}
		h.retrier.wait()
		if got := h.journal(); len(got) != 1 || got[0].State != checkpointStateMerging {
			t.Fatalf("journal %+v, want the entry kept as merging", got)
		}
	})
	t.Run("stop", func(t *testing.T) {
		h := newCPHarness(t)
		h.host.mergeErr = errors.New("stub: Get-VM failed")
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		stopOnFirstDisk(h, cancel)
		ok, _, stderr := h.run(ctx, nil)
		want := `backup stopped: the Hyper-V checkpoint backup of VM "Accounting VM" was cancelled. The backup checkpoint was deleted and the partial upload was removed; the end of the merge could not be confirmed (` + reason(h) + `); the agent keeps checking.`
		if ok || stderr != want {
			t.Fatalf("got success=%v\n%q\nwant\n%q", ok, stderr, want)
		}
	})
	t.Run("guard trip", func(t *testing.T) {
		h := newCPHarness(t)
		h.host.mergeErr = errors.New("stub: Get-VM failed")
		tripGuardOnFirstDisk(h)
		ok, _, stderr := h.run(context.Background(), nil)
		want := `staging_volume_low: the checkpoint backup of VM "Accounting VM" was stopped because free space on /D (the volume holding its virtual disks) fell to 3.0 GiB, below the 10.0 GiB floor.` +
			` The backup checkpoint was deleted; the end of the merge could not be confirmed (` + reason(h) + `); the agent keeps checking. Free up space on /D now.`
		if ok || stderr != want {
			t.Fatalf("got success=%v\n%q\nwant\n%q", ok, stderr, want)
		}
	})
}

// cleanupFailProvider is a hookProvider whose List or Delete fails.
type cleanupFailProvider struct {
	*hookProvider
	listErr, deleteErr error
}

func (p *cleanupFailProvider) List(prefix string) ([]string, error) {
	if p.listErr != nil {
		return nil, p.listErr
	}
	return p.hookProvider.List(prefix)
}

func (p *cleanupFailProvider) Delete(key string) error {
	if p.deleteErr != nil {
		return p.deleteErr
	}
	return p.hookProvider.Delete(key)
}

// The job says the partial upload was removed only when it was.
func TestExecHypervCheckpointBackup_PartialUploadRemovalReportedTruthfully(t *testing.T) {
	t.Run("stop, the uploaded objects cannot be listed", func(t *testing.T) {
		h := newCPHarness(t)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		stopOnFirstDisk(h, cancel)
		h.provider = &cleanupFailProvider{hookProvider: h.provider.(*hookProvider), listErr: errors.New("stub: list refused")}
		ok, _, stderr := h.run(ctx, nil)
		const want = `backup stopped: the Hyper-V checkpoint backup of VM "Accounting VM" was cancelled. The backup checkpoint was deleted and its changes merged back into the VM's disks. The partial upload could not be removed (could not list the uploaded objects: stub: list refused).`
		if ok || stderr != want {
			t.Fatalf("got success=%v\n%q\nwant\n%q", ok, stderr, want)
		}
	})
	t.Run("guard trip, the uploaded objects cannot be listed", func(t *testing.T) {
		h := newCPHarness(t)
		tripGuardOnFirstDisk(h)
		h.provider = &cleanupFailProvider{hookProvider: h.provider.(*hookProvider), listErr: errors.New("stub: list refused")}
		ok, _, stderr := h.run(context.Background(), nil)
		const want = `staging_volume_low: the checkpoint backup of VM "Accounting VM" was stopped because free space on /D (the volume holding its virtual disks) fell to 3.0 GiB, below the 10.0 GiB floor.` +
			` The backup checkpoint was deleted and its changes merged back into the VM's disks. Free up space on /D, or back this VM up with the export method.` +
			` The partial upload could not be removed (could not list the uploaded objects: stub: list refused).`
		if ok || stderr != want {
			t.Fatalf("got success=%v\n%q\nwant\n%q", ok, stderr, want)
		}
	})
	t.Run("failure after the uploads, the deletes fail", func(t *testing.T) {
		h := newCPHarness(t)
		h.provider = &cleanupFailProvider{hookProvider: &hookProvider{LocalProvider: h.local}, deleteErr: errors.New("stub: delete refused\nAt line:1 char:1")}
		// A job id the attestation cannot carry fails the run after every
		// object, the manifest included, is stored.
		res := execHypervBackup(context.Background(), cpPayload(t, map[string]any{"jobId": `job "quoted"`}), h.manager(attestTestAgentID))
		stored := len(h.storedKeys())
		if stored == 0 {
			t.Fatal("control: nothing was uploaded, so nothing had to be removed")
		}
		want := fmt.Sprintf(" The partial upload could not be removed (could not delete %d of %d uploaded objects: stub: delete refused).", stored, stored)
		if res.Success || !strings.HasPrefix(res.Stderr, "snapshot could not be attested: ") || !strings.HasSuffix(res.Stderr, want) {
			t.Fatalf("got success=%v %q, want a suffix %q", res.Success, res.Stderr, want)
		}
	})
	t.Run("stop, removal works", func(t *testing.T) {
		h := newCPHarness(t)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		stopOnFirstDisk(h, cancel)
		ok, _, stderr := h.run(ctx, nil)
		if ok || !strings.HasSuffix(stderr, ", and the partial upload was removed.") || strings.Contains(stderr, "could not be removed") {
			t.Fatalf("got success=%v %q", ok, stderr)
		}
	})
}

// The checkpoint's guard stops the run when the volume of its differencing
// disks can no longer be read (they keep growing there unwatched).
func TestExecHypervCheckpointBackup_GuardStopsWhenTheVolumeCannotBeRead(t *testing.T) {
	h := newCPHarness(t)
	prevKey := hypervVolumeKey
	t.Cleanup(func() { hypervVolumeKey = prevKey })
	hypervVolumeKey = func(string) string { return "/D" }
	var unreadable atomic.Bool
	readable := hypervVolumeSpace
	hypervVolumeSpace = func(dir string) (volinfo.Info, error) {
		if unreadable.Load() {
			return volinfo.Info{}, errors.New("stub: the device is not ready")
		}
		return readable(dir)
	}
	h.provider = &hookProvider{LocalProvider: h.local, onUpload: func(ctx context.Context, _, remote string) error {
		if strings.Contains(remote, "/Virtual Hard Disks/") {
			unreadable.Store(true)
			<-ctx.Done()
			return ctx.Err()
		}
		return nil
	}}
	ok, _, stderr := h.run(context.Background(), nil)
	const want = `staging_volume_low: the checkpoint backup of VM "Accounting VM" was stopped because free space on /D (the volume holding its virtual disks) could not be read (stub: the device is not ready).` +
		` The backup checkpoint was deleted and its changes merged back into the VM's disks. Free up space on /D, or back this VM up with the export method.`
	if ok || stderr != want {
		t.Fatalf("got success=%v\n%q\nwant\n%q", ok, stderr, want)
	}
	if keys := h.storedKeys(); len(keys) != 0 {
		t.Fatalf("uploaded objects left behind: %v", keys)
	}
	if got := h.journal(); len(got) != 0 {
		t.Fatalf("journal not cleared: %+v", got)
	}
}

// A stop whose cleanup could not put the VM's checkpoint type back says so,
// like every other failure.
func TestExecHypervCheckpointBackup_StopReportsTypeRestoreFailure(t *testing.T) {
	h := newCPHarness(t)
	h.host.restoreErr = errors.New("stub: Set-VM failed\nAt line:4 char:1")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	h.createFn = func(hyperv.CheckpointRequest, int) (hyperv.CreatedCheckpoint, error) {
		cancel()
		return hyperv.CreatedCheckpoint{}, errors.New(cpRefusal)
	}
	ok, _, stderr := h.run(ctx, nil)
	const want = `backup stopped: the Hyper-V checkpoint backup of VM "Accounting VM" was cancelled before a checkpoint was taken. The checkpoint type of the VM could not be put back (stub: Set-VM failed); the agent retries.`
	if ok || stderr != want {
		t.Fatalf("got success=%v\n%q\nwant\n%q", ok, stderr, want)
	}
	h.retrier.wait()
	if got := h.journal(); len(got) != 1 || got[0].OriginalCheckpointType != "Production" {
		t.Fatalf("journal %+v, want the entry kept with the type to restore", got)
	}
}

// breakJournalLock makes the journal's own lock unobtainable: a non-empty
// directory where its lock file goes.
func breakJournalLock(t *testing.T) {
	t.Helper()
	lock := hypervCheckpointJournalPath() + ".lock"
	if err := os.MkdirAll(filepath.Join(lock, "occupied"), 0o700); err != nil {
		t.Fatal(err)
	}
}

// An intent that cannot be journaled means no create: nothing on the host
// could be proved ours later.
func TestExecHypervCheckpointBackup_IntentNotJournaledMeansNoCreate(t *testing.T) {
	h := newCPHarness(t)
	// Broken after the run's state check (which would refuse it before the
	// probe, TestExecHypervCheckpointBackup_UntrustedStateRefusesBeforeProbing),
	// so the intent itself is what cannot be journaled.
	probe := probeCheckpointVM // newCPHarness puts the seam back
	probeCheckpointVM = func(ctx context.Context, name string) (hyperv.CheckpointProbe, error) {
		breakJournalLock(t)
		return probe(ctx, name)
	}
	ok, _, stderr := h.run(context.Background(), nil)
	if ok || !strings.HasPrefix(stderr, `the checkpoint backup of VM "Accounting VM" did not start: lock the Hyper-V checkpoint journal: `) {
		t.Fatalf("got success=%v %q", ok, stderr)
	}
	if h.createCount() != 0 {
		t.Fatal("a checkpoint was created without a journaled intent")
	}
	if keys := h.storedKeys(); len(keys) != 0 {
		t.Fatalf("objects uploaded: %v", keys)
	}
	if finds, deletes, _ := h.host.calls(); len(finds)+len(deletes) != 0 {
		t.Fatalf("finds %v deletes %v after a refused intent", finds, deletes)
	}
}

// A created checkpoint whose GUID cannot be journaled is deleted by that
// GUID at once; nothing is uploaded.
func TestExecHypervCheckpointBackup_LiveNotJournaledDeletesByGUID(t *testing.T) {
	h := newCPHarness(t)
	const broken = "{not json"
	h.createFn = func(r hyperv.CheckpointRequest, n int) (hyperv.CreatedCheckpoint, error) {
		c, err := h.defaultCreate(r, n)
		if werr := os.WriteFile(hypervCheckpointJournalPath(), []byte(broken), 0o600); werr != nil {
			t.Error(werr)
		}
		return c, err
	}
	ok, _, stderr := h.run(context.Background(), nil)
	if ok || !strings.HasPrefix(stderr, `the backup checkpoint of VM "Accounting VM" could not be recorded, so nothing was uploaded: `) ||
		!strings.Contains(stderr, "malformed") || strings.Contains(stderr, "could not be deleted") {
		t.Fatalf("got success=%v %q", ok, stderr)
	}
	if _, deletes, _ := h.host.calls(); len(deletes) != 1 || deletes[0] != cpVMID+"/"+cpID1 {
		t.Fatalf("deletes %v, want the created checkpoint by GUID", deletes)
	}
	if h.captures != 0 {
		t.Fatalf("captures %d after an unrecorded checkpoint", h.captures)
	}
	if keys := h.storedKeys(); len(keys) != 0 {
		t.Fatalf("objects uploaded: %v", keys)
	}
	h.retrier.wait()
	if b, _ := os.ReadFile(hypervCheckpointJournalPath()); string(b) != broken {
		t.Fatalf("the malformed journal was overwritten: %q", b)
	}
}

// A journal that does not parse refuses the run before any create and is
// never rewritten: it may hold the only proof that a checkpoint is ours.
func TestExecHypervCheckpointBackup_MalformedJournalRefusesTheRun(t *testing.T) {
	for _, tc := range []struct{ name, content string }{
		{"not json", "{not json"},
		{"empty file", ""},
		{"unknown version", `{"version":99}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newCPHarness(t)
			if err := os.WriteFile(hypervCheckpointJournalPath(), []byte(tc.content), 0o600); err != nil {
				t.Fatal(err)
			}
			ok, _, stderr := h.run(context.Background(), nil)
			if ok || !strings.HasPrefix(stderr, `the checkpoint backup of VM "Accounting VM" did not start: the Hyper-V checkpoint journal `) {
				t.Fatalf("got success=%v %q", ok, stderr)
			}
			if h.createCount() != 0 {
				t.Fatal("a checkpoint was created over a malformed journal")
			}
			if b, err := os.ReadFile(hypervCheckpointJournalPath()); err != nil || string(b) != tc.content {
				t.Fatalf("journal = %q, %v; want it unchanged", b, err)
			}
		})
	}
}

// The cleanup's secondary failures leave the entry for the retrier.
func TestCheckpointCleanup_SecondaryFailuresAreNotSettled(t *testing.T) {
	newRun := func(e checkpointJournalEntry) *checkpointRun {
		return &checkpointRun{ctx: context.Background(), p: hypervBackupPayload{VMName: checkpointTestVM}, vmID: cpVMID, entry: e}
	}
	t.Run("the checkpoint type cannot be put back", func(t *testing.T) {
		h := newCPHarness(t)
		h.host.restoreErr = errors.New("stub: Set-VM failed")
		e := checkpointJournalEntry{VMID: cpVMID, CheckpointName: jName(3), OriginalCheckpointType: "Production", State: checkpointStateCreating, IntentAt: time.Now().Add(-time.Hour)}
		mustPut(t, e)
		cl := newRun(e).cleanup(true)
		if cl.TypeErr == nil || cl.Settled || cl.DeleteErr != nil {
			t.Fatalf("cleanup = %+v, want a type error, not settled", cl)
		}
		h.retrier.wait()
		if got := h.journal(); len(got) != 1 || got[0].OriginalCheckpointType != "Production" {
			t.Fatalf("journal %+v, want the entry kept with the type to restore", got)
		}
		if _, _, restores := h.host.calls(); len(restores) < 2 {
			t.Fatalf("restores %v: the retrier did not try again", restores)
		}
	})
	t.Run("the settled entry cannot be removed", func(t *testing.T) {
		logs := captureLog(t)
		h := newCPHarness(t)
		h.host.checkpoints = []stubCheckpoint{{vmID: cpVMID, id: cpID1, name: jName(4), created: time.Now()}}
		h.host.merging = func(int) bool {
			if err := os.WriteFile(hypervCheckpointJournalPath(), []byte("{not json"), 0o600); err != nil {
				t.Error(err)
			}
			return false
		}
		e := checkpointJournalEntry{VMID: cpVMID, CheckpointName: jName(4), CheckpointID: cpID1, State: checkpointStateLive, IntentAt: time.Now()}
		mustPut(t, e)
		cl := newRun(e).cleanup(false)
		if !cl.Deleted || !cl.Merged || cl.DeleteErr != nil || cl.Settled {
			t.Fatalf("cleanup = %+v, want deleted and merged but not settled", cl)
		}
		h.retrier.wait()
		out := logs.String()
		for _, want := range []string{"could not remove a settled backup checkpoint's journal entry", "backup checkpoint cleanup failed; will retry"} {
			if !strings.Contains(out, want) {
				t.Fatalf("log does not contain %q:\n%s", want, out)
			}
		}
	})
}

// addForeignCheckpoint puts a checkpoint with name on the host, created long
// before any intent: never provably this helper's.
func addForeignCheckpoint(h *cpHarness, name string) {
	h.host.mu.Lock()
	h.host.checkpoints = append(h.host.checkpoints, stubCheckpoint{vmID: cpVMID, id: cpID2, name: name, created: time.Now().Add(-3 * time.Hour)})
	h.host.mu.Unlock()
}

// A checkpoint with the intent's name that is not provably this helper's is
// never deleted, so no message promises a retry and no retrier starts: the
// customer deletes it, and the VM's next backup waits until it is gone.
func TestExecHypervCheckpointBackup_NotProvableLeftoverPromisesNoRetry(t *testing.T) {
	const deleteIt = "). Delete it in Hyper-V Manager; this VM's next backup waits until it is gone."
	t.Run("stop during the create", func(t *testing.T) {
		h := newCPHarness(t)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		h.createFn = func(r hyperv.CheckpointRequest, _ int) (hyperv.CreatedCheckpoint, error) {
			addForeignCheckpoint(h, r.Name)
			cancel()
			return hyperv.CreatedCheckpoint{}, errors.New(cpRefusal)
		}
		ok, _, stderr := h.run(ctx, nil)
		prefix := `backup stopped: the Hyper-V checkpoint backup of VM "Accounting VM" was cancelled. The partial upload was removed, but the backup checkpoint "` + h.firstName() + `" was left in place (a checkpoint with its name exists but is not provably this helper's: it was created at `
		if ok || !strings.HasPrefix(stderr, prefix) || !strings.HasSuffix(stderr, deleteIt) || strings.Contains(stderr, "retries") {
			t.Fatalf("got success=%v %q", ok, stderr)
		}
		h.retrier.wait()
		if finds, deletes, _ := h.host.calls(); len(finds) != 1 || len(deletes) != 0 {
			t.Fatalf("finds %v deletes %v: want the run's lookup only (no retrier)", finds, deletes)
		}
	})
	t.Run("leftover of an earlier run", func(t *testing.T) {
		h := newCPHarness(t)
		name := jName(9)
		addForeignCheckpoint(h, name)
		if err := journalPut(checkpointJournalEntry{VMID: cpVMID, VMName: checkpointTestVM, CheckpointName: name, State: checkpointStateCreating, IntentAt: time.Now().Add(-time.Hour)}); err != nil {
			t.Fatal(err)
		}
		ok, _, stderr := h.run(context.Background(), nil)
		prefix := `the previous backup checkpoint "` + name + `" of VM "Accounting VM" was left in place because it is not provably this helper's (it was created at `
		if ok || !strings.HasPrefix(stderr, prefix) || !strings.HasSuffix(stderr, deleteIt) || strings.Contains(stderr, "retries") || strings.Contains(stderr, "still being cleaned up") {
			t.Fatalf("got success=%v %q", ok, stderr)
		}
		if h.createCount() != 0 {
			t.Fatal("a checkpoint was created while the leftover is unresolved")
		}
		h.retrier.wait()
		if finds, deletes, _ := h.host.calls(); len(finds) != 1 || len(deletes) != 0 {
			t.Fatalf("finds %v deletes %v: want the run's lookup only (no retrier)", finds, deletes)
		}
		if got := h.journal(); len(got) != 1 || got[0].CheckpointName != name {
			t.Fatalf("journal %+v, want the intent kept", got)
		}
	})
}
