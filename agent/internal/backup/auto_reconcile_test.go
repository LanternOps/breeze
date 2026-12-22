package backup

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// Night 1 is killed, night 2 takes the snapshot over, checks the stored
// objects and is killed, night 3 takes over again and does not fit.
func TestAutoSliceRepeatedTakeover(t *testing.T) {
	for _, last := range []string{"ordinary", "auto fits", "auto does not fit"} {
		t.Run(last, func(t *testing.T) {
			defer SetUploadRetryDelaysForTest(0)()
			root := t.TempDir()
			settledFile(t, root, "same", "same")
			w := &fuzzWorld{t: t, roots: []string{root}, stage: privateStreamStage(t, t.TempDir()), store: newMockProvider()}
			is := newFakeIssuer("snapshot-20261128T101500Z-ffffffffffffffffffffffff")
			is.backing = w.store
			m := seedFixtureManager(&fuzzProvider{fakeIssuer: is, quota: -1}, root, w.stage, "job-base")
			j, err := m.RunBackupContext(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			w.base, w.att = j.Snapshot.ID, attestationOfStored(t, w.store, j.Snapshot.ID)
			for _, n := range []string{"a", "b", "c", "d", "e"} {
				settledFile(t, root, n, "content "+n)
			}
			o := fuzzOpts{auto: true, quota: -1, workers: 1, budget: 4096}
			o.job, o.crashAt = "11111111-2222-3333-4444-000000000001", 3
			_, _, _, err = w.run(o)
			if err == nil {
				t.Fatal("expected interrupted run")
			}
			// two read-backs and one upload, then killed
			o.job, o.crashAt, o.takeover = "11111111-2222-3333-4444-000000000002", 4, true
			_, _, _, err = w.run(o)
			if err == nil {
				t.Fatal("expected interrupted run")
			}
			o.job, o.crashAt = "11111111-2222-3333-4444-000000000003", 0
			switch last {
			case "ordinary":
				o.auto = false
			case "auto does not fit":
				o.quota = 1
			}
			j, s, _, err := w.run(o)
			if err != nil || s == nil || (s.CoverageKind == checkpointKind) != (last == "auto does not fit") {
				t.Fatalf("third run %v: %v", j, err)
			}
			for _, f := range s.Files {
				if _, ok := w.store.files[f.BackupPath]; !ok {
					t.Errorf("missing object %q", f.BackupPath)
				}
			}
		})
	}
}

func autoManifest(t *testing.T, s *seriesServer, j *BackupJob, err error) *Snapshot {
	t.Helper()
	if err != nil || j == nil || j.Snapshot == nil {
		t.Fatalf("job %+v: %v", j, err)
	}
	var m Snapshot
	if err := json.Unmarshal(s.store.files[attestationOfStored(t, s.store, j.Snapshot.ID).ManifestKey], &m); err != nil {
		t.Fatal(err)
	}
	return &m
}

func autoNames(m *Snapshot) []string {
	var names []string
	for _, f := range m.Files {
		names = append(names, f.Kind+":"+journalEntryKey(f))
	}
	slices.Sort(names)
	return names
}

// A folder emptied by its owner, then a series opened by an auto slice.
func TestAutoSliceEmptiedFolderSeries(t *testing.T) {
	s := newSeriesServer(t, 2)
	seriesID := s.next.SeriesID
	child := createTempFileIn(t, filepath.Join(s.root, "folder"), "deleted-by-user", "old")
	autoTrial(t, s)
	if err := os.Remove(child); err != nil {
		t.Fatal(err)
	}
	settledFile(t, s.root, "n1", "new")
	settledFile(t, s.root, "n2", "new")
	j, err := s.run(t, 1, "")
	if err != nil {
		t.Fatal(err)
	}
	check := func(m *Snapshot, kind string) {
		if m.CoverageKind != kind {
			t.Errorf("kind %q, want %q", m.CoverageKind, kind)
		}
		for _, f := range m.Files {
			if journalEntryKey(f) == child {
				t.Errorf("%s contains deleted child", kind)
			}
		}
	}
	check(autoManifest(t, s, j, err), checkpointKind)
	if s.promote(t, j) == nil {
		t.Fatal("not promoted")
	}
	s.next.AutoSlice, s.next.SeriesID, s.next.SliceKind = false, seriesID, "reconcile"
	j, err = s.run(t, 100, "")
	check(autoManifest(t, s, j, err), selectionComplete)
}

// A configured backup root that changed kind since the base.
func TestAutoSliceChangedRoot(t *testing.T) {
	for _, mode := range []string{"file to dir", "file to empty dir", "dir to link", "dir to file"} {
		t.Run(mode, func(t *testing.T) {
			s := newSeriesServer(t, 1)
			series := s.next.SeriesID
			extra := filepath.Join(t.TempDir(), "extra")
			switch mode {
			case "file to dir", "file to empty dir":
				if err := os.WriteFile(extra, []byte("one file"), 0600); err != nil {
					t.Fatal(err)
				}
			default:
				createTempFileIn(t, extra, "child", "data")
			}
			s.extraRoots = []string{extra}
			autoTrial(t, s)
			if err := os.RemoveAll(extra); err != nil {
				t.Fatal(err)
			}
			switch mode {
			case "file to dir":
				for i := range 5 {
					createTempFileIn(t, extra, fmt.Sprintf("important-%d", i), "content")
				}
			case "file to empty dir":
				if err := os.Mkdir(extra, 0700); err != nil {
					t.Fatal(err)
				}
			case "dir to link":
				target := t.TempDir()
				createTempFile(t, target, "child", "data")
				if err := os.Symlink(target, extra); err != nil {
					t.Skipf("cannot create link: %v", err)
				}
			case "dir to file":
				if err := os.WriteFile(extra, []byte("one file"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			o, err := s.run(t, 100, "ordinary")
			want := autoNames(autoManifest(t, s, o, err))
			j, err := s.run(t, 100, "")
			got := autoNames(autoManifest(t, s, j, err))
			if !slices.Equal(got, want) || j.ErrorCount != o.ErrorCount || !j.SeedResult.Fit {
				t.Errorf("fit %v want %v, errors %d/%d", got, want, j.ErrorCount, o.ErrorCount)
			}
			settledFile(t, s.root, "new1", "x")
			settledFile(t, s.root, "new2", "y")
			j, err = s.run(t, 1, "")
			cp := autoManifest(t, s, j, err)
			if cp.CoverageKind != checkpointKind || j.ErrorCount != 0 || j.SeedResult.UnknownSubtrees != 0 {
				t.Fatalf("checkpoint %+v, errors %d", j.SeedResult, j.ErrorCount)
			}
			for _, f := range cp.Files {
				if journalEntryKey(f) == filepath.Join(extra, "child") || (mode == "file to dir" || mode == "file to empty dir") && journalEntryKey(f) == extra {
					t.Errorf("checkpoint retained old root entry %q", journalEntryKey(f))
				}
			}
			if s.promote(t, j) == nil {
				t.Fatal("not promoted")
			}
			s.next.AutoSlice, s.next.SeriesID, s.next.SliceKind = false, series, "reconcile"
			j, err = s.run(t, 100, "")
			closed := autoManifest(t, s, j, err)
			if closed.CoverageKind != selectionComplete || j.ErrorCount != 0 {
				t.Fatalf("closing %+v, errors %d", j.SeedResult, j.ErrorCount)
			}
			want = append(want, ":"+filepath.Join(s.root, "new1"), ":"+filepath.Join(s.root, "new2"))
			slices.Sort(want)
			if got := autoNames(closed); !slices.Equal(got, want) {
				t.Errorf("closed %v want %v", got, want)
			}
		})
	}
}

// A name that is not valid UTF-8.
func TestAutoSliceInvalidName(t *testing.T) {
	for _, auto := range []bool{false, true} {
		s := newSeriesServer(t, 1)
		autoTrial(t, s)
		f := settledFile(t, s.root, "odd", "abc")
		info, err := os.Stat(f)
		if err != nil {
			t.Fatal(err)
		}
		old, err := os.Stat(filepath.Join(s.root, "f000"))
		if err != nil {
			t.Fatal(err)
		}
		issuer := newFakeIssuer(fmt.Sprintf("snapshot-20261128T101500Z-%024x", 77))
		issuer.backing = s.store
		p := &checkpointSession{digestIssuer: &digestIssuer{fakeIssuer: issuer, t: t, identity: "series-store", single: "A"}}
		m := seedFixtureManager(p, s.root, s.stage, "0b7f3c2e-5a1d-4c8e-9f60-000000000009")
		m.config.BaseSnapshotID, m.config.BaseAttestation = &s.base, s.att
		b := s.next
		m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: &b}
		if !auto {
			m.config.Seed.Block = nil
		}
		run := &streamRun{budget: 1024, source: func(w *walkSink) error {
			if err := w.add(backupFile{sourcePath: filepath.Join(s.root, "f000"), snapshotPath: "path_0/f000", size: old.Size(), modTime: old.ModTime(), mode: old.Mode()}); err != nil {
				return err
			}
			return w.add(backupFile{sourcePath: f, originalPath: filepath.Join(s.root, "odd\xff"), snapshotPath: "path_0/odd\xff", size: info.Size(), modTime: info.ModTime(), mode: info.Mode()})
		}}
		j, err := m.runWithPass(t.Context(), nil, run)
		mfest := autoManifest(t, s, j, err)
		if len(mfest.Files) != 2 || mfest.CoverageKind != "" || j.ErrorCount != 0 || auto && (j.SeedDecline == nil || j.SeedResult.Fit) {
			t.Fatalf("auto=%t files=%v result=%+v", auto, autoNames(mfest), j.SeedResult)
		}
		if string(s.store.files["snapshots/"+issuer.id+"/files/path_0/odd\xff.gz"]) != "abc" {
			t.Errorf("raw key missing, writes %q", p.uploadedKeys())
		}
	}
}

func TestAutoSliceVanishedFolder(t *testing.T) {
	for _, limit := range []int32{100, 1} {
		t.Run(fmt.Sprint(limit), func(t *testing.T) {
			s := newSeriesServer(t, 1)
			dir := filepath.Join(s.root, "temporary")
			child := createTempFileIn(t, dir, "old", "previous")
			autoTrial(t, s)
			settledFile(t, s.root, "new1", "one")
			settledFile(t, s.root, "new2", "two")
			removed := false
			s.mountStat = func(name string) (os.FileInfo, error) {
				if name == dir {
					if err := os.RemoveAll(name); err != nil {
						t.Fatal(err)
					}
					removed = true
				}
				return os.Lstat(name)
			}
			j, err := s.run(t, limit, "")
			m := autoManifest(t, s, j, err)
			checkpoint := limit == 1
			if !removed || j.SeedDecline != nil || j.SeedResult.Fit == checkpoint || j.ErrorCount != 1 || !strings.Contains(j.Warning, dir) || slices.Contains(autoNames(m), ":"+child) != checkpoint {
				t.Fatalf("removed=%t decline=%v errors=%d warning=%q files=%v", removed, j.SeedDecline, j.ErrorCount, j.Warning, autoNames(m))
			}
		})
	}
}

func TestAutoSliceEmptySelectedRootSeries(t *testing.T) {
	defer SetUploadRetryDelaysForTest(0)()
	for _, mode := range []string{"off", "on", "adopt", "full error sample"} {
		t.Run(mode, func(t *testing.T) {
			s := newSeriesServer(t, 20)
			series := s.next.SeriesID
			root := t.TempDir()
			s.extraRoots = []string{root}
			if mode == "full error sample" {
				for range maxUploadFailureDetails {
					s.extraRoots = append(s.extraRoots, t.TempDir())
				}
			}
			child := settledFile(t, root, "old", "previous")
			autoTrial(t, s)
			if err := os.Remove(child); err != nil {
				t.Fatal(err)
			}
			settledFile(t, s.root, "new1", "one")
			settledFile(t, s.root, "new2", "two")
			j, err := s.run(t, 1, "")
			cp := autoManifest(t, s, j, err)
			if cp.CoverageKind != checkpointKind || !slices.Contains(autoNames(cp), ":"+child) || s.promote(t, j) == nil {
				t.Fatal("missing previous file in checkpoint")
			}
			s.next.AutoSlice, s.next.SeriesID = false, series
			s.autoEnabled = mode != "off"
			for _, other := range s.extraRoots[1:] {
				if err := os.Remove(other); err != nil {
					t.Fatal(err)
				}
			}
			if mode == "adopt" {
				if _, err := s.run(t, 100, "manifest"); err == nil {
					t.Fatal("expected lost acknowledgement")
				}
			}
			j, err = s.run(t, 100, mode)
			closed := autoManifest(t, s, j, err)
			if closed.CoverageKind != selectionComplete || !slices.Contains(autoNames(closed), ":"+child) || j.ErrorCount != len(s.extraRoots) {
				t.Fatalf("closing snapshot %v, errors %d", autoNames(closed), j.ErrorCount)
			}
			if !SeedAutoSliceEnabled && !s.autoEnabled {
				if j.Status != jobStatusCompleted || !strings.Contains(j.Warning, "empty listing for previously populated backup root") {
					t.Fatalf("disabled behavior changed: %+v", j)
				}
				return
			}
			if j.Status != jobStatusPartial || !strings.Contains(j.Warning, "was empty") || !strings.Contains(j.Warning, "kept") || !strings.Contains(j.Warning, "previous backup") || !strings.Contains(j.Warning, root) {
				t.Errorf("status %s warning %q", j.Status, j.Warning)
			}
			if mode == "full error sample" {
				return
			}
			if s.promote(t, j) == nil {
				t.Fatal("could not promote closing snapshot")
			}
			j, err = s.run(t, 100, "ordinary")
			if slices.Contains(autoNames(autoManifest(t, s, j, err)), ":"+child) || j.ErrorCount != 0 {
				t.Fatal("ordinary backup retained removed file")
			}
		})
	}
}
