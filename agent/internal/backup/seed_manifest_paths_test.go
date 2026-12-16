package backup

import (
	"bytes"
	"path/filepath"
	"slices"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

func TestCheckpointLiveDirectories(t *testing.T) {
	shadow, live := t.TempDir(), filepath.Join(t.TempDir(), "live")
	roots := []string{shadow, filepath.Join(shadow, "missing"), createTempFile(t, shadow, "single", "abc")}
	m := NewBackupManager(BackupConfig{Paths: roots})
	dir := testSpoolAt(t, filepath.Join(t.TempDir(), "spool"))
	c := newSeedCheckpoint(dir, 128, roots, nil)
	defer closeDecisionTest(t, c.entries)
	err := m.collectInventory(&inventoryRequest{ctx: t.Context(), checkpoint: c, stateDir: filepath.Join(t.TempDir(), "state"), layout: "L", filter: "F", shadows: map[string]string{live: shadow}, visit: func(seedinventory.Record) error { return nil }})
	if err != nil {
		t.Fatal(err)
	}
	c.pending(backupFile{sourcePath: roots[2], originalPath: filepath.Join(live, "single"), snapshotPath: "path_2/single"})
	c.pending(backupFile{snapshotPath: "path_0/a/b/c/file"})
	c.pending(backupFile{snapshotPath: "path_0/file"})
	if !slices.Equal(c.coverage.PendingRoots, []string{live, filepath.Join(live, "a", "b")}) || !slices.Equal(c.coverage.UnknownSubtrees, []string{filepath.Join(live, "missing")}) {
		t.Fatalf("pending=%v unknown=%v", c.coverage.PendingRoots, c.coverage.UnknownSubtrees)
	}
}

func TestCheckpointOrdinaryReplay(t *testing.T) {
	src := createTempFile(t, t.TempDir(), "file", "abc")
	j := resumeJournal(t)
	entry := digestEntry(j, src)
	entry.BackupPath = "snapshots/" + j.snapshotID + "/files/path_0/file.gz"
	render := func(e SnapshotFile) string {
		t.Helper()
		if err := j.recordDigestUpload(e, "B", abcMD5); err != nil {
			t.Fatal(err)
		}
		_, pass, walk := resumeWalk(t, j, []backupFile{{sourcePath: src, size: e.Size, modTime: e.ModTime}})
		j = pass.journal
		pass.provider = &digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), t: t, match: true}
		decisions, err := pass.join(t.Context(), walk, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer closeDecisionTest(t, decisions)
		var buf bytes.Buffer
		s := &Snapshot{ID: j.snapshotID, Size: e.Size}
		sink, err := newManifestSink(&buf, s)
		if err != nil {
			t.Fatal(err)
		}
		err = decisions.emit(t.Context(), func(d fileDecision) error {
			if d.kind != slotResumed {
				t.Fatal("expected resume")
			}
			return sink.Append(d.entry)
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := sink.Finish(s); err != nil || sink.count != 1 {
			t.Fatal(err, sink.count)
		}
		return buf.String()
	}
	defer func() { j.Abandon() }()
	want := render(entry)
	entry.CapturedLive, entry.SeedRoot = true, "path_0"
	if got := render(entry); got != want {
		t.Fatalf("seed journal changed ordinary manifest: %s vs %s", got, want)
	}
}
