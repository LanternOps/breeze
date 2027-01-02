package backup

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

func requireManifestLimit(t *testing.T, j *BackupJob, err error) {
	t.Helper()
	if !errors.Is(err, errManifestOverCap) || strings.ContainsAny(err.Error(), "\r\n") || !strings.HasPrefix(err.Error(), "manifest_over_server_cap: ") || !strings.Contains(err.Error(), "update the Breeze server") || j == nil || j.Status != jobStatusFailed || j.Snapshot != nil {
		t.Fatalf("expected manifest limit failure without snapshot, got err=%v", err)
	}
}

// A folder or a server disk has no session that could offer the segmented
// format, and nothing the operator could update. Those runs publish as before.
func TestManifestLimitDirectDestination(t *testing.T) {
	root := t.TempDir()
	createTempFile(t, root, "new", "abc")
	for _, memory := range []bool{false, true} {
		p := newMockProvider()
		m := NewBackupManager(BackupConfig{Provider: p, Paths: []string{root}, StagingDir: privateStreamStage(t, t.TempDir())})
		m.limits = manifestLimits{capBytes: 1, threshold: 1}
		run := &streamRun{result: streamResult{limits: m.limits}}
		if memory {
			run = nil
		}
		j, err := m.runWithPass(t.Context(), nil, run)
		if err != nil || j.Snapshot == nil || j.Metadata != nil {
			t.Fatalf("memory=%t: %v", memory, err)
		}
		if _, format := readStoredManifest(t, p, j.Snapshot.ID, 0); format != "single" {
			t.Fatal(format)
		}
	}
}

func TestManifestLimitSeedBoundary(t *testing.T) {
	for _, size := range []int64{2147483647, 2147483648, 2147483649} {
		s := newSeriesServer(t, 2)
		s.limits.logicalSize = func(actual int64) int64 {
			if actual <= 0 {
				t.Fatal("empty spool")
			}
			return size
		}
		j, err := s.run(t, 10, "")
		if size > 2147483648 {
			requireManifestLimit(t, j, err)
			for k := range s.store.files {
				if isManifestPath(k) {
					t.Fatal(k)
				}
			}
			continue
		}
		if err != nil || j.Snapshot == nil {
			t.Fatalf("size %d: %v", size, err)
		}
		attestationOfStored(t, s.store, j.Snapshot.ID)
	}
}

func TestManifestLimitSeedProjection(t *testing.T) {
	s := newSeriesServer(t, 6)
	s.limits.capBytes = 1000
	j, err := s.run(t, 10, "")
	if len(s.writes) != 0 {
		t.Fatalf("uploads before projection failure: %v", s.writes)
	}
	requireManifestLimit(t, j, err)
}

func TestManifestLimitReconcile(t *testing.T) {
	s := newSeriesServer(t, 2)
	s.slice(t, 10, "", "")
	s.next.SliceKind = "reconcile"
	s.limits.logicalSize = func(int64) int64 { return 2147483649 }
	j, err := s.run(t, 10, "")
	requireManifestLimit(t, j, err)
}

func TestManifestLimitCheckpoint(t *testing.T) {
	s := newSeriesServer(t, 4)
	s.slice(t, 1, "", "objects")
	key := s.att.ManifestKey
	base := string(s.store.files[key])
	s.limits.logicalSize = func(int64) int64 { return 2147483649 }
	j, err := s.run(t, 10, "")
	requireManifestLimit(t, j, err)
	if base == "" || string(s.store.files[key]) != base || s.writes[key] != 1 {
		t.Fatal("promoted manifest changed")
	}
	for k := range s.store.files {
		if isManifestPath(k) && k != key {
			t.Fatal(k)
		}
	}
	// Simulate a retry with a manifest that now fits. The journal must
	// reuse every acknowledged payload from the unpublished checkpoint.
	s.limits.logicalSize = func(int64) int64 { return 2147483648 }
	s.slice(t, 10, "resume", "")
	s.once(t, 4)
}

func TestManifestLimitProjectionMargin(t *testing.T) {
	p := (manifestLimits{capBytes: 1000}).projection(newFakeIssuer("id"), nil, nil)
	for size, want := range map[int64]error{1100: nil, 1101: errManifestOverCap} {
		if p.bytes = size; p.check() != want {
			t.Error("expected ten percent tolerance", size)
		}
	}
	f := backupFile{sourcePath: "a", snapshotPath: "path_0/a"}
	short, err := projectedEntryBytes("snapshots/id", f, true)
	if err != nil {
		t.Fatal(err)
	}
	f.sourcePath += "&"
	f.snapshotPath += "&"
	long, err := projectedEntryBytes("snapshots/id", f, true)
	if err != nil || long-short != 12 {
		t.Fatalf("escaped source and object paths added %d bytes, err=%v", long-short, err)
	}
}

func TestManifestLimitScanErrors(t *testing.T) {
	m, _, _ := checkpointManager(t)
	run := &streamRun{}
	a, b := errors.New("3 file(s) could not be read"), errors.New("disk_full: path\nstaging_volume_low")
	run.recordScan(errors.Join(a, b))
	run.result.limits.logicalSize = func(int64) int64 { return 2147483649 }
	j, err := m.runWithPass(t.Context(), nil, run)
	requireManifestLimit(t, j, err)
	if !errors.Is(err, a) || !errors.Is(err, b) || j.Error.Error() != err.Error() {
		t.Fatal(err)
	}
	t.Log(err)
}

func TestManifestLimitSourceLoss(t *testing.T) {
	detail := errors.Join(errSourceSnapshotGone, errors.New("staging_volume_low\npermission denied"))
	snapshot, err := failedPartialManifest(&Snapshot{}, detail, errManifestOverCap)
	if snapshot != nil || !errors.Is(err, errSourceSnapshotGone) || !errors.Is(err, errManifestOverCap) || strings.ContainsAny(err.Error(), "\r\n") || !strings.HasPrefix(err.Error(), "manifest_over_server_cap: ") {
		t.Fatal(snapshot, err)
	}
	t.Log(err)
	other := errors.New("publish failed")
	original := &Snapshot{}
	snapshot, err = failedPartialManifest(original, detail, other)
	if snapshot != original || err.Error() != detail.Error()+"\n"+other.Error() {
		t.Fatal(snapshot, err)
	}
}

func TestManifestLimitIncompleteInventory(t *testing.T) {
	m, _, root := checkpointManager(t)
	run := &streamRun{}
	run.result.limits = manifestLimits{capBytes: 1, logicalSize: func(int64) int64 { return 1 }}
	run.source = func(w *walkSink) error {
		run.seed.coverage.InventoryComplete = false
		return w.add(backupFile{sourcePath: filepath.Join(root, "new"), snapshotPath: "path_0/new", size: 3})
	}
	j, err := m.runWithPass(t.Context(), nil, run)
	if err != nil || j.Snapshot == nil || j.FilesBackedUp != 1 {
		t.Fatalf("partial inventory: %+v %v", j, err)
	}
}

func TestManifestLimitSeparator(t *testing.T) {
	f := backupFile{kind: KindSymlink, sourcePath: "link", snapshotPath: "path_0/link"}
	entry := contentlessEntry(f)
	stampSeedEntry(&entry, f)
	data, err := json.Marshal(entry)
	if err != nil {
		t.Fatal(err)
	}
	n, err := projectedEntryBytes("snapshots/id", f, true)
	if err != nil || n != int64(len(data)+1) {
		t.Fatalf("projected %d for %d bytes plus comma: %v", n, len(data), err)
	}
}
