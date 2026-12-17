package backup

import (
	"strings"
	"testing"
)

func requireManifestLimit(t *testing.T, j *BackupJob, err error) {
	t.Helper()
	if err == nil || !strings.HasPrefix(err.Error(), "manifest_over_server_cap: ") || !strings.Contains(err.Error(), "update the Breeze server") || j == nil || j.Status != jobStatusFailed || j.Snapshot != nil {
		t.Fatalf("expected manifest limit failure without snapshot, got err=%v", err)
	}
}

func TestManifestLimitOrdinary(t *testing.T) {
	for _, size := range []int64{2147483647, 2147483648, 2147483649} {
		s := newSeriesServer(t, 2)
		s.limits.logicalSize = func(actual int64) int64 {
			if actual <= 0 {
				t.Fatal("empty spool")
			}
			return size
		}
		j, err := s.run(t, 10, "ordinary")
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
	l := manifestLimits{capBytes: 1000}
	if l.project(1100) != nil || l.project(1101) == nil {
		t.Error("expected ten percent tolerance")
	}
	f := backupFile{sourcePath: "a", snapshotPath: "path_0/a"}
	short, err := projectedEntryBytes("snapshots/id", f)
	if err != nil {
		t.Fatal(err)
	}
	f.sourcePath += "&"
	f.snapshotPath += "&"
	long, err := projectedEntryBytes("snapshots/id", f)
	if err != nil || long-short != 12 {
		t.Fatalf("escaped source and object paths added %d bytes, err=%v", long-short, err)
	}
}
