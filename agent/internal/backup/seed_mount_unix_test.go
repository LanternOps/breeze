//go:build unix

package backup

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Rewrite only queue volume fields, leaving the live filesystem untouched.
func changeRecordedVolume(t *testing.T, stage, rel string) {
	t.Helper()
	found := false
	err := filepath.WalkDir(stage, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.Name() != "directories" {
			return err
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		for b := data; len(b) > 0; {
			n := 33 + int(binary.LittleEndian.Uint32(b[4:]))
			if string(b[33:n]) == rel {
				b[8] ^= 1
				found = true
			}
			b = b[n:]
		}
		return os.WriteFile(p, data, 0600)
	})
	if err != nil || !found {
		t.Fatalf("inject %q: %v", rel, err)
	}
}

type mountInfo struct{ os.FileInfo }

func (i mountInfo) Sys() any {
	st := *i.FileInfo.Sys().(*syscall.Stat_t)
	st.Dev ^= 1
	return &st
}

func TestSeedSeriesMount(t *testing.T) {
	for _, tc := range []string{"empty", "stray", "missing", "remount", "unchanged", "ordinary", "root", "link", "dirlink", "file", "clock"} {
		for _, fresh := range []bool{false, true} {
			if fresh && (tc == "file" || tc == "ordinary" || tc == "clock" || tc == "root") {
				continue
			}
			label := tc
			if fresh {
				label += "-fresh"
			}
			t.Run(label, func(t *testing.T) {
				s := newSeriesServer(t, 1)
				must := func(err error) {
					t.Helper()
					if err != nil {
						t.Fatal(err)
					}
				}
				rel := "parent/mount"
				if tc == "root" {
					rel = ""
				}
				dir := filepath.Join(s.root, rel)
				must(os.MkdirAll(dir, 0755))
				old := settledFile(t, dir, "old", "original")
				if tc == "root" || tc == "remount" {
					settledFile(t, dir, "edit", "before")
				}
				if tc == "dirlink" {
					link := s.root + "-link"
					must(os.Symlink(filepath.Base(s.root), link))
					s.extraRoots = []string{link}
				}
				if tc == "link" {
					link := s.root + "-link"
					must(os.Symlink(filepath.Join(s.root, "f000"), link))
					s.extraRoots = []string{link}
				}
				s.slice(t, 20, "", "inventory_exhausted")
				if tc == "link" {
					settledFile(t, s.root, "f000", "updated target")
				}
				s.next.SliceKind = "reconcile"
				gap := false
				switch tc {
				case "clock":
					s.seedNow = func() time.Time { return time.Now().Add(-time.Hour) }
				case "unchanged":
					changeRecordedVolume(t, s.stage, rel)
					observed := false
					s.mountStat = func(path string) (os.FileInfo, error) {
						info, err := os.Lstat(path)
						if path == dir {
							observed = true
							return mountInfo{info}, err
						}
						return info, err
					}
					defer func() {
						if observed == fresh {
							t.Errorf("mount observed %v, fresh %v", observed, fresh)
						}
					}()
				case "link", "dirlink":
				default:
					must(os.Remove(old))
					switch tc {
					case "file":
						must(os.Remove(dir))
						must(os.WriteFile(dir, []byte("other"), 0600))
					case "missing":
						must(os.Remove(dir))
					case "stray":
						settledFile(t, dir, "stray", "local")
					case "root", "remount":
						settledFile(t, dir, "new", "new")
						settledFile(t, dir, "edit", "after change")
					}
					if tc != "ordinary" {
						changeRecordedVolume(t, s.stage, rel)
						gap = !fresh || tc == "empty" || tc == "missing"
					}
				}
				if tc == "stray" && !fresh {
					ordinary, err := s.run(t, 20, "ordinary")
					must(err)
					if ordinary.Status != jobStatusCompleted {
						t.Fatal(ordinary.Status)
					}
				}
				if fresh {
					s.stage = privateStreamStage(t, t.TempDir())
				}
				j, err := s.run(t, 20, "")
				must(err)
				wire := s.promote(t, j)
				if wire == nil || wire.CoverageKind != selectionComplete {
					t.Fatalf("rejected %+v", j.SeedResult)
				}
				wantStatus := jobStatusCompleted
				gaps := []string{}
				if gap {
					wantStatus = jobStatusPartial
					gaps = []string{dir}
					if fresh && tc == "missing" {
						gaps[0] = filepath.Dir(dir)
					}
				}
				if j.Status != wantStatus || !reflect.DeepEqual(wire.Coverage.UnknownSubtrees, gaps) {
					t.Errorf("status %s gaps %v want %s %v", j.Status, wire.Coverage.UnknownSubtrees, wantStatus, gaps)
				}
				out := t.TempDir()
				result, err := RestoreFromSnapshot(s.store, RestoreConfig{SnapshotID: wire.ID, TargetPath: out, WorkRoot: t.TempDir()}, nil)
				must(err)
				if result.FilesFailed != 0 {
					t.Fatal(result)
				}
				if tc == "link" {
					data, err := os.ReadFile(filepath.Join(out, RestoreKey(SnapshotFile{SourcePath: s.extraRoots[0]})))
					must(err)
					if string(data) != "updated target" {
						t.Fatalf("link target %q", data)
					}
				}
				if tc == "dirlink" {
					target, err := os.Readlink(filepath.Join(out, RestoreKey(SnapshotFile{SourcePath: s.extraRoots[0]})))
					must(err)
					if target != filepath.Base(s.root) {
						t.Fatal(target)
					}
				}
				if gap && (tc == "root" || tc == "remount") {
					ordinary, err := s.run(t, 20, "ordinary")
					must(err)
					if ordinary.Status != jobStatusCompleted || ordinary.Snapshot == nil || ordinary.Snapshot.BaseSnapshotID != wire.ID {
						t.Fatalf("ordinary follow-up %+v", ordinary)
					}
					next := t.TempDir()
					restored, err := RestoreFromSnapshot(s.store, RestoreConfig{SnapshotID: ordinary.Snapshot.ID, TargetPath: next, WorkRoot: t.TempDir()}, nil)
					must(err)
					if restored.FilesFailed != 0 || !reflect.DeepEqual(seriesTree(t, s.root, false), seriesTree(t, filepath.Join(next, RestoreKey(SnapshotFile{SourcePath: s.root})), false)) {
						t.Fatal("ordinary restore did not settle the changed volume")
					}
				}
				if tc == "file" {
					must(os.Remove(dir))
				}
				if gap {
					must(os.MkdirAll(dir, 0755))
					settledFile(t, dir, "old", "original")
				}
				want := seriesTree(t, s.root, false)
				got := seriesTree(t, filepath.Join(out, RestoreKey(SnapshotFile{SourcePath: s.root})), false)
				if !reflect.DeepEqual(got, want) {
					t.Fatalf("restored %v want %v", got, want)
				}
			})
		}
	}
}

func TestAutoSliceVolumeBoundary(t *testing.T) {
	s := newSeriesServer(t, 1)
	series := s.next.SeriesID
	dir := filepath.Join(s.root, "volume")
	old := createTempFileIn(t, dir, "old", "old")
	autoTrial(t, s)
	s.mountStat = func(name string) (os.FileInfo, error) {
		info, err := os.Lstat(name)
		if name == dir && err == nil {
			return mountInfo{info}, nil
		}
		return info, err
	}
	settledFile(t, s.root, "new1", "x")
	settledFile(t, s.root, "new2", "y")
	j, err := s.run(t, 1, "")
	if err != nil || s.promote(t, j) == nil {
		t.Fatal(err)
	}
	s.next.AutoSlice, s.next.SeriesID, s.next.SliceKind = false, series, "reconcile"
	s.mountStat = nil
	if err := os.Remove(old); err != nil {
		t.Fatal(err)
	}
	settledFile(t, dir, "stray", "local")
	j, err = s.run(t, 100, "")
	got := autoManifest(t, s, j, err)
	if j.SeedResult.UnknownSubtrees != 1 || entryFor(t, got, old).Size != 3 {
		t.Fatalf("missing volume: %+v", j.SeedResult)
	}
}

func TestAutoSliceEmptyRootChangedVolume(t *testing.T) {
	s := newSeriesServer(t, 24)
	s.autoEnabled = true
	series := s.next.SeriesID
	root := t.TempDir()
	s.extraRoots = []string{root}
	child := settledFile(t, root, "old", "previous")
	autoTrial(t, s)
	settledFile(t, s.root, "new1", "x")
	settledFile(t, s.root, "new2", "y")
	j, err := s.run(t, 1, "")
	if err != nil || s.promote(t, j) == nil {
		t.Fatal(err)
	}
	s.next.AutoSlice, s.next.SeriesID = false, series
	if err := os.Remove(child); err != nil {
		t.Fatal(err)
	}
	// Both selected volumes change. Only the second is empty.
	changeRecordedVolume(t, s.stage, "")
	j, err = s.run(t, 100, "")
	closed := autoManifest(t, s, j, err)
	if closed.CoverageKind != selectionComplete || entryFor(t, closed, child).Size != 8 || j.SeedResult.UnknownSubtrees != 2 || j.ErrorCount != 2 || j.Status != jobStatusPartial || !strings.Contains(j.Warning, root+" was empty") {
		t.Fatalf("status %s, errors %d, gaps %d, warning %q", j.Status, j.ErrorCount, j.SeedResult.UnknownSubtrees, j.Warning)
	}
}
