package backup

import (
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"testing/fstest"
)

// Windows byte-range locks prevent even the owning process from reading
// these files. The lock dies with the process and carries no recovery data.
type crashStageFS struct{ fs.FS }

func (s crashStageFS) Open(name string) (fs.File, error) {
	if strings.HasSuffix(name, ".lock") {
		return fstest.MapFS{name: &fstest.MapFile{Mode: 0600}}.Open(name)
	}
	return s.FS.Open(name)
}

// Copy before the transport returns. Unwinding flushes the journal, removes
// the flight marker and cleans up spool files that a killed writer leaves.
func (s *seriesServer) crashImage(t *testing.T, flight bool) func() error {
	image := privateStreamStage(t, t.TempDir())
	// CopyFS uses default permissions. Restore the private staging modes
	// before the next manager opens its journal and inventory.
	var captured bool
	s.restart = func() {
		if !captured {
			t.Fatal("transport missed crash point")
		}
		s.stage = image
		var marker, journal, seed, spool bool
		err := filepath.WalkDir(s.stage, func(p string, d os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if p == filepath.Join(s.stage, ".breeze-file-spool", "run", "manifest") {
				spool = true
			}
			if d.IsDir() {
				return os.Chmod(p, 0700)
			}
			if strings.HasSuffix(p, ".jsonl") {
				journal = true
			}
			if d.Name() == "active.json" {
				seed = true
			}
			if err := os.Chmod(p, 0600); err != nil {
				return err
			}
			if d.Name() == "flight" {
				marker = true
			}
			return nil
		})
		if !seed || !spool || !journal {
			t.Fatalf("restart seed=%t spool=%t journal=%t", seed, spool, journal)
		}
		if err != nil || marker != flight {
			t.Fatalf("restart flight=%v want %v: %v", marker, flight, err)
		}
	}
	return func() error {
		if captured {
			return nil
		}
		if err := os.CopyFS(image, crashStageFS{os.DirFS(s.stage)}); err != nil {
			return fmt.Errorf("copy stage: %w", err)
		}
		captured = true
		return nil
	}
}

func TestSeedSeriesLostAck(t *testing.T) {
	for _, ordinal := range []int{1, 2} {
		t.Run(fmt.Sprint(ordinal), func(t *testing.T) {
			n := 2 * (ordinal + 1)
			s := newSeriesServer(t, n)
			var prior *Snapshot
			if ordinal > 1 {
				prior = s.slice(t, 2, "", "")
			}
			dispatch := s.next
			lost, err := s.run(t, 2, "")
			if err != nil || lost == nil || lost.Snapshot == nil || lost.SeedResult == nil || lost.SeedResult.Block == nil || !reflect.DeepEqual(*lost.SeedResult.Block, dispatch) {
				t.Fatalf("lost publication: %v", err)
			}
			if s.writes[path.Join(snapshotRootDir, lost.Snapshot.ID, snapshotManifestKey)] != 1 || !reflect.DeepEqual(s.next, dispatch) {
				t.Fatal("expected published, unpromoted manifest")
			}
			// Drop the result entirely. The next job gets the same stamp and base.
			retry := s.slice(t, 2, "redispatch", "")
			if retry.ID == lost.Snapshot.ID || retry.BaseSnapshotID != lost.Snapshot.BaseSnapshotID || retry.Coverage.Ordinal != ordinal || s.promoted[ordinal] != retry.ID {
				t.Fatal("retry did not promote the redispatched ordinal")
			}
			last := s.slice(t, 2, "", "")
			if len(s.writes) != n+ordinal+2 || len(last.Files) != n || len(s.promoted) != ordinal+1 {
				t.Fatalf("files=%d promotions=%v", len(last.Files), s.promoted)
			}
			// Only the promoted base is reusable. At ordinal one both objects
			// are orphaned. Later dispatches carry every prior base path unchanged
			// and repeat just the two PUTs from the unacknowledged slice.
			for i, f := range last.Files {
				name := fmt.Sprintf("f%03d", i)
				want := 1
				if i >= n-4 && i < n-2 {
					want = 2
				}
				if f.SourcePath != filepath.Join(s.root, name) || string(s.store.files[f.BackupPath]) != strings.Repeat("x", i+1) || s.writes[name+".gz"] != want {
					t.Fatalf("%s want %d PUTs, got %v entry %+v", name, want, s.writes, f)
				}
				if i < len(retry.Files) && f.BackupPath != retry.Files[i].BackupPath {
					t.Fatal("next slice discarded retry", f)
				}
				if prior != nil && i < len(prior.Files) && f.BackupPath != prior.Files[i].BackupPath {
					t.Fatal("did not reuse base", f)
				}
			}
		})
	}
}
