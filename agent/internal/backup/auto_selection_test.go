package backup

import (
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestAutoSliceFolderSelection(t *testing.T) {
	for _, change := range []string{"added", "removed", "both", "parent", "child", "spelling", "ordinary", "interrupted"} {
		t.Run(change, func(t *testing.T) {
			s := newSeriesServer(t, 1)
			parent := t.TempDir()
			child := filepath.Join(parent, "Child")
			same := createTempFileIn(t, child, "same", "reused")
			settledFile(t, parent, "outside", "parent")
			gone, added := t.TempDir(), t.TempDir()
			settledFile(t, gone, "gone", "old")
			settledFile(t, added, "f000", "new root")
			before, after := []string{s.root}, []string{s.root}
			oldFiles := map[string]string{"f000": "x"}
			newFiles := maps.Clone(oldFiles)
			switch change {
			case "parent", "child", "spelling":
				before, after = []string{child}, []string{parent}
				oldFiles, newFiles = map[string]string{"same": "reused"}, map[string]string{"same": "reused", "outside": "parent"}
				if change == "child" {
					before, after = after, before
					oldFiles, newFiles = newFiles, oldFiles
				}
				if change == "spelling" {
					after = []string{child + string(os.PathSeparator) + "."}
					if runtime.GOOS == "windows" {
						after[0] = filepath.ToSlash(filepath.Join(parent, "cHiLd")) + "/"
					}
					delete(newFiles, "outside")
				}
			default:
				if change != "added" {
					before = append(before, gone)
					oldFiles["gone"] = "old"
				}
				if change != "removed" {
					after = []string{added, s.root}
				}
			}
			s.root, s.extraRoots = before[0], before[1:]
			autoTrial(t, s)
			oldID := s.base
			if change == "parent" {
				now := time.Now().Add(-time.Hour)
				if err := os.Chtimes(same, now, now); err != nil {
					t.Fatal(err)
				}
			}
			if change == "interrupted" {
				settledFile(t, gone, "another", "first")
				settledFile(t, gone, "last", "second")
				if j, err := s.run(t, 100, "stop"); err == nil || j.Status != jobStatusStopped || j.Snapshot != nil || s.writes["another.gz"] != 1 {
					t.Fatal("expected interruption")
				}
				clear(s.writes)
			}
			s.root, s.extraRoots = after[0], after[1:]
			mode := ""
			if change == "ordinary" {
				mode = "ordinary"
			}
			if change == "interrupted" {
				mode = "takeover"
			}
			j, err := s.run(t, 100, mode)
			got := autoManifest(t, s, j, err)
			if mode == "ordinary" {
				if got.BaseSnapshotID != "" || j.ReferencedFiles != 0 {
					t.Fatal("ordinary run used a different identity")
				}
				return
			}
			if s.resumes != 0 || j.SeedDecline != nil || j.SeedResult == nil || !j.SeedResult.Fit || got.BaseSnapshotID != oldID || j.ReferencedFiles != 1 || j.ErrorCount != 0 {
				t.Fatalf("base %q references %d decline %+v resumes %d errors %d", got.BaseSnapshotID, j.ReferencedFiles, j.SeedDecline, s.resumes, j.ErrorCount)
			}
			if !strings.Contains(got.BackupIdentity, "|"+strings.Join(after, ",")+"|") {
				t.Fatalf("new identity %q", got.BackupIdentity)
			}
			if restored := restoreVaultSnapshot(t, s.store, oldID); !maps.Equal(restored, oldFiles) {
				t.Fatalf("old restore %v", restored)
			}
			if after[0] == added {
				// The new path_0/f000 has the same relative name as the old path_0/f000.
				first := entryFor(t, got, filepath.Join(added, "f000"))
				kept := entryFor(t, got, filepath.Join(after[1], "f000"))
				if first.BackupPath == kept.BackupPath || !isReferenceEntry(kept, got.ID) || isReferenceEntry(first, got.ID) || s.writes["f000.gz"] != 1 {
					t.Fatal("wrong object ownership")
				}
				out := t.TempDir()
				r, e := RestoreFromSnapshot(s.store, RestoreConfig{SnapshotID: got.ID, TargetPath: out, WorkRoot: t.TempDir()}, nil)
				if e != nil || r.FilesFailed != 0 || len(got.Files) != 2 {
					t.Fatalf("restore %+v %v", r, e)
				}
				for _, f := range []SnapshotFile{first, kept} {
					data, e := os.ReadFile(filepath.Join(out, RestoreKey(f)))
					if e != nil || string(data) != string(s.store.files[f.BackupPath]) || (f.SourcePath == first.SourcePath && string(data) != "new root") {
						t.Fatalf("restore %q %v", data, e)
					}
				}
			} else if restored := restoreVaultSnapshot(t, s.store, got.ID); !maps.Equal(restored, newFiles) {
				t.Fatalf("new restore %v", restored)
			}
		})
	}
}

func TestAutoSliceSelectionCheckpoint(t *testing.T) {
	s := newSeriesServer(t, 1)
	s.autoEnabled = true
	series := s.next.SeriesID
	gone, empty := t.TempDir(), t.TempDir()
	settledFile(t, gone, "removed", "gone")
	kept := settledFile(t, empty, "saved", "prior")
	excluded := settledFile(t, empty, "skip", "excluded")
	s.extraRoots = []string{gone, empty}
	autoTrial(t, s)
	// A closing seed manifest still has positional labels from the old selection.
	var base Snapshot
	if err := json.Unmarshal(s.store.files[s.att.ManifestKey], &base); err != nil {
		t.Fatal(err)
	}
	base.CoverageKind, base.Coverage = selectionComplete, &SeedCoverage{SeriesID: series}
	for i, f := range base.Files {
		if filepath.Dir(f.SourcePath) == empty {
			base.Files[i].SeedRoot = "path_2"
		}
	}
	storeManifest(t, s.store, &base)
	s.att = attestationOfStored(t, s.store, s.base)
	s.next.BaseManifestSHA256 = &s.att.ManifestSHA256
	for _, file := range []string{kept, excluded} {
		if err := os.Remove(file); err != nil {
			t.Fatal(err)
		}
	}
	s.extraRoots = []string{empty}
	s.excludes = []string{"skip"}
	settledFile(t, s.root, "one", "1")
	settledFile(t, s.root, "two", "2")
	cp := s.slice(t, 1, "", "objects")
	if cp.CoverageKind != checkpointKind || cp.IncompleteFiles != 0 || len(cp.Coverage.UnknownSubtrees) != 1 || cp.Coverage.UnknownSubtrees[0] != empty || len(cp.Files) != 3 {
		t.Fatalf("checkpoint %v coverage %+v", autoNames(cp), cp.Coverage)
	}
	if f := entryFor(t, cp, kept); f.SeedRoot == "path_2" {
		t.Fatal("kept old root label")
	}
	s.next.AutoSlice, s.next.SeriesID = false, series
	j, err := s.run(t, 100, "")
	closed := autoManifest(t, s, j, err)
	if closed.CoverageKind != selectionComplete || j.Status != jobStatusPartial || !strings.Contains(j.Warning, empty) || strings.Contains(j.Warning, gone) {
		t.Fatalf("closed %q %s %s", closed.CoverageKind, j.Status, j.Warning)
	}
	if got := restoreVaultSnapshot(t, s.store, closed.ID); !maps.Equal(got, map[string]string{"saved": "prior", "f000": "x", "one": "1", "two": "2"}) {
		t.Fatal(got)
	}
}

func TestAutoSliceSelectionRequiresMatchingBase(t *testing.T) {
	for _, change := range []string{"provider", "prefix", "device", "kind", "digest", "missing", "checkpoint"} {
		t.Run(change, func(t *testing.T) {
			s := newSeriesServer(t, 1)
			autoTrial(t, s)
			var base Snapshot
			if err := json.Unmarshal(s.store.files[s.att.ManifestKey], &base); err != nil {
				t.Fatal(err)
			}
			switch change {
			case "provider":
				base.BackupIdentity = "other" + base.BackupIdentity
			case "prefix":
				base.BackupIdentity = strings.Replace(base.BackupIdentity, "series-store|", "series-store|prefix=elsewhere|", 1)
			case "device":
				base.BackupIdentity = strings.Replace(base.BackupIdentity, "|"+testAgentID+"|", "|another|", 1)
			case "kind":
				base.BackupIdentity = strings.TrimSuffix(base.BackupIdentity, "file") + "system_image"
			case "missing":
				base.BackupIdentity = ""
			case "checkpoint":
				base.CoverageKind = checkpointKind
			}
			storeManifest(t, s.store, &base)
			s.att = attestationOfStored(t, s.store, s.base)
			if change == "digest" {
				s.att.ManifestSHA256 = strings.Repeat("0", 64)
			}
			s.next.BaseManifestSHA256 = &s.att.ManifestSHA256
			s.extraRoots = []string{t.TempDir()}
			j, err := s.run(t, 100, "")
			if change == "checkpoint" && err != nil && j.Snapshot == nil {
				return
			}
			got := autoManifest(t, s, j, err)
			if got.BaseSnapshotID != "" || j.ReferencedFiles != 0 || j.SeedDecline == nil || j.SeedDeclinedReason != SeedDeclineOrdinaryRun {
				t.Fatalf("reused %s", change)
			}
		})
	}
}

// The old parent is still populated. Only the selected child belongs to
// this checkpoint even if nothing under it can be compared yet.
func TestAutoSliceSelectionNarrowed(t *testing.T) {
	s := newSeriesServer(t, 1)
	child := filepath.Join(s.root, "nested")
	saved := createTempFileIn(t, child, "saved", "from parent")
	autoTrial(t, s)
	s.root = child
	s.extraRoots = []string{t.TempDir()}
	if err := os.Remove(saved); err != nil {
		t.Fatal(err)
	}
	settledFile(t, s.extraRoots[0], "one", "1")
	settledFile(t, s.extraRoots[0], "two", "2")
	j, err := s.run(t, 1, "")
	cp := autoManifest(t, s, j, err)
	if cp.CoverageKind != checkpointKind || len(cp.Files) != 2 || j.SeedResult.Outcomes.DroppedByFilter != 1 || j.SeedResult.Outcomes.DroppedDeleted != 0 || j.ErrorCount != 0 {
		t.Fatalf("files %v result %+v errors %d", autoNames(cp), j.SeedResult, j.ErrorCount)
	}
	entryFor(t, cp, saved)
}

// Exercise the Windows root comparison with native separators even on
// a Unix test host. Only the root spelling changes, including under VSS.
func TestAutoSliceSelectionRootSpelling(t *testing.T) {
	dir := t.TempDir()
	current, old := filepath.Join(dir, "Data"), filepath.Join(dir, "DATA")
	if err := os.Mkdir(current, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(old); os.IsNotExist(err) {
		if err := os.Symlink(current, old); err != nil {
			t.Fatal(err)
		}
	}
	p := newMockProvider()
	a := &autoSelection{providerPrefix: "provider|destination|", runSuffix: "|agent|file", windowsRoots: []string{current}}
	identity := func(root string) string { return a.providerPrefix + root + a.runSuffix }
	storeManifest(t, p, &Snapshot{ID: "base", BackupIdentity: identity(old), Files: []SnapshotFile{
		{SourcePath: "shadow", OriginalPath: filepath.Join(old, "Doc"), BackupPath: "first"},
		{SourcePath: filepath.Join(old, "doc"), BackupPath: "second"},
		{SourcePath: filepath.Join(old+"set", "doc"), BackupPath: "third"},
	}})
	opts := baseSpoolOptions{auto: a, checkpoint: true, ordinaryOrder: true, dir: testSpoolAt(t, filepath.Join(t.TempDir(), "spool")), budget: 64}
	spool, reason, err := opts.server(t.Context(), p, "base", identity(current), attestationOfStored(t, p, "base"))
	if err != nil || spool == nil {
		t.Fatalf("spool %v %s", err, reason)
	}
	defer closeDecisionTest(t, spool)
	got := map[string]string{}
	if err := spool.Drain(func(f SnapshotFile) error {
		got[journalEntryKey(f)] = f.BackupPath
		if f.BackupPath == "first" && f.SourcePath != "shadow" {
			t.Error("changed shadow path")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if !maps.Equal(got, map[string]string{filepath.Join(current, "Doc"): "first", filepath.Join(current, "doc"): "second", filepath.Join(old+"set", "doc"): "third"}) {
		t.Fatal(got)
	}
}
