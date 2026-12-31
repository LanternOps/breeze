package backup

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// Fail one local operation, optionally losing the workspace for the ordinary pass too.
type trialFault struct {
	probe, state, journal             int
	permission, memory, stopOnRelease bool
	at                                time.Time
}

func (f *trialFault) install(run *streamRun, p *fuzzProvider, cancel context.CancelFunc) func() {
	oldFree, oldState := fileSpoolFreeSpace, checkSeedSpace
	if f.stopOnRelease {
		p.shadows.onRelease = cancel
	}
	var mu sync.Mutex
	var probes, states, commits int
	fileSpoolFreeSpace = func(dir string) (uint64, uint64, error) {
		mu.Lock()
		defer mu.Unlock()
		// Final manifest staging has its own failure contract and test.
		if strings.HasPrefix(filepath.Base(dir), "breeze-manifest-") {
			return 90 << 30, 100 << 30, nil
		}
		probes++
		if probes == f.probe || (f.memory && p.disabled) {
			if f.permission {
				return 0, 0, os.ErrPermission
			}
			return 0, 100 << 30, nil
		}
		return 90 << 30, 100 << 30, nil
	}
	checkSeedSpace = func(*os.Root, uint64) error {
		mu.Lock()
		defer mu.Unlock()
		states++
		if states == f.state {
			if f.permission {
				return os.ErrPermission
			}
			return localWriteError(syscall.ENOSPC)
		}
		return nil
	}
	if f.journal != 0 {
		run.result.checkpoint = func(saved bool, _ SnapshotFile) error {
			if !saved {
				commits++
				if commits == f.journal {
					f.at = time.Now()
					return localWriteError(syscall.ENOSPC)
				}
			}
			return nil
		}
	}
	return func() { fileSpoolFreeSpace, checkSeedSpace = oldFree, oldState }
}

func newTrialWorld(t *testing.T, roots ...string) *fuzzWorld {
	t.Helper()
	w := &fuzzWorld{t: t, roots: roots, stage: privateStreamStage(t, t.TempDir()), store: newMockProvider()}
	is := newFakeIssuer("snapshot-20261128T101500Z-ffffffffffffffffffffffff")
	is.backing = w.store
	m := seedFixtureManager(&fuzzProvider{fakeIssuer: is, quota: -1}, roots[0], w.stage, "job-base")
	m.config.Paths = roots
	j, err := m.RunBackupContext(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	w.base = j.Snapshot.ID
	w.att = attestationOfStored(t, w.store, w.base)
	return w
}

func fallbackFixture(t *testing.T) (*fuzzWorld, fuzzOpts) {
	t.Helper()
	t.Cleanup(SetUploadRetryDelaysForTest(0))
	root := t.TempDir()
	settledFile(t, root, "same", "same")
	w := newTrialWorld(t, root)
	for _, name := range []string{"a", "b", "c", "d"} {
		settledFile(t, root, name, "0123456789")
	}
	return w, fuzzOpts{job: "11111111-2222-3333-4444-000000000001", auto: true, quota: -1, workers: 1, budget: 4096, planner: true}
}

func TestAutoSliceFallbackTakeover(t *testing.T) {
	for _, first := range []string{"ordinary", "fit", "checkpoint"} {
		for _, memory := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/memory=%t", first, memory), func(t *testing.T) {
				w, o := fallbackFixture(t)
				prev := o
				prev.auto, prev.lostAck = first != "ordinary", true
				if first == "checkpoint" {
					prev.quota = 1
				}
				_, _, old, err := w.run(prev)
				if err == nil || !old.published {
					t.Fatalf("expected lost acknowledgement: %v", err)
				}
				newFile := settledFile(t, w.roots[0], "new", "important")
				changed := settledFile(t, w.roots[0], "same", "changed since yesterday")
				o.takeover, o.job, o.fault = true, "11111111-2222-3333-4444-000000000002", &trialFault{journal: 1, memory: memory}
				j, s, p, err := w.run(o)
				if err != nil || s == nil || j.SeedDecline == nil || j.SeedResult.Fit || s.CoverageKind != "" || s.ID != old.SnapshotID() || !p.published || p.memoryPass != memory || len(s.Files) != 6 || !slices.Contains(autoNames(s), ":"+newFile) || !slices.Contains(autoNames(s), ":"+changed) {
					t.Fatalf("expected today's ordinary snapshot, published=%t job=%+v err=%v", p.published, j, err)
				}
				for _, f := range s.Files {
					if journalEntryKey(f) == changed && string(w.store.files[f.BackupPath]) != "changed since yesterday" {
						t.Fatal("old content for changed file")
					}
				}
			})
		}
	}
}

func TestAutoSliceFallbackTotals(t *testing.T) {
	for _, memory := range []bool{false, true} {
		t.Run(fmt.Sprintf("memory=%t", memory), func(t *testing.T) {
			w, o := fallbackFixture(t)
			o.fault = &trialFault{journal: 3, memory: memory}
			j, s, p, err := w.run(o)
			if err != nil || s == nil || p.shadows.createCalls != 2 || p.memoryPass != memory || len(s.Files) != 5 {
				t.Fatalf("expected two passes: %+v %v", j, err)
			}
			if p.retryProgress == nil || *p.retryProgress < 30 {
				t.Error("retry progress lost the first three uploads")
			}
			if j.StartedAt.After(o.fault.at) {
				t.Errorf("start %v after first pass fault %v", j.StartedAt, o.fault.at)
			}
			if p.uploaded < 40 || *j.UploadedBytes != p.uploaded || p.deliveredBytes != p.uploaded || p.progressBytes != p.uploaded {
				t.Errorf("stored %d bytes, result %d, delivered %d, progress %d", p.uploaded, *j.UploadedBytes, p.deliveredBytes, p.progressBytes)
			}
		})
	}
}

func TestAutoSliceFallbackDisablesBudget(t *testing.T) {
	w, o := fallbackFixture(t)
	o.quota, o.fault = 1, &trialFault{journal: 1}
	j, s, p, err := w.run(o)
	if err != nil || !p.disabled || s == nil || len(s.Files) != 5 || j.ErrorCount != 0 || j.SeedDecline == nil {
		t.Fatalf("budget disabled=%t job=%+v err=%v", p.disabled, j, err)
	}
}

func TestAutoSliceFallbackAdoptsSameJob(t *testing.T) {
	w, o := fallbackFixture(t)
	o.lostAck = true
	_, _, old, err := w.run(o)
	if err == nil || !old.published {
		t.Fatalf("expected lost acknowledgement: %v", err)
	}
	o.lostAck, o.fault = false, &trialFault{probe: 1}
	j, s, p, err := w.run(o)
	if err != nil || s == nil || s.ID != old.SnapshotID() || p.published || p.shadows.createCalls != 0 || j.SeedDecline == nil || j.SeedResult.Fit {
		t.Fatalf("expected adoption after decline: %+v %v", j, err)
	}
}

func TestAutoSliceFallbackStopDuringCleanup(t *testing.T) {
	w, o := fallbackFixture(t)
	o.fault = &trialFault{journal: 2, stopOnRelease: true}
	j, s, p, err := w.run(o)
	if s != nil || p.published || p.shadows.releaseCalls != 1 || !errors.Is(err, errBackupStopped) || !errors.Is(j.Error, errBackupStopped) || j.Status != jobStatusStopped || p.deliveredStatus != jobStatusStopped {
		t.Errorf("status %s delivered %s err %v", j.Status, p.deliveredStatus, err)
	}
	o.fault = nil
	j, s, _, err = w.run(o)
	if err != nil || s == nil || len(s.Files) != 5 || !j.SeedResult.Fit || *j.UploadedBytes >= 40 {
		t.Fatalf("expected resume: %+v %v", j, err)
	}
}

func TestAutoSliceManifestStagingFailure(t *testing.T) {
	m, w, _ := autoLastManager(t)
	m.config.Provider = w.checkpointSession
	old := fileSpoolFreeSpace
	defer func() { fileSpoolFreeSpace = old }()
	fileSpoolFreeSpace = func(dir string) (uint64, uint64, error) {
		if strings.HasPrefix(filepath.Base(dir), "breeze-manifest-") {
			return 0, 0, os.ErrPermission
		}
		return 90 << 30, 100 << 30, nil
	}
	j, err := m.RunBackupContext(t.Context(), nil)
	if !errors.Is(err, os.ErrPermission) || j.Status != jobStatusFailed || j.SeedDecline != nil || strings.Contains(err.Error(), "will continue") || !strings.Contains(err.Error(), "not published") {
		t.Fatalf("staging: %v", err)
	}
}
