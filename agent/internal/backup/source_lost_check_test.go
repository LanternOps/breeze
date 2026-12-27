package backup

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/vss"
)

const lostFirstVolume = 500 // files of a checkFixture in its first folder

// lostFixture is a continued snapshot of files on two shadow copies. Every
// entry carries a record that still owes both reads, so a file taken for an
// unreadable one visibly loses something.
func lostFixture(t *testing.T, n int) (f *checkFixture, roots map[string]string) {
	t.Helper()
	t.Cleanup(setShadowRootConfirmDelayForTest(0))
	t.Cleanup(setUploadRetryDelayForTest(0))
	f = newCheckFixture(t, n, 32, func(_ int, e SnapshotFile, _ []byte) any {
		return journalEntryLine{SnapshotFile: e, Verification: &journalVerification{VerifiedAt: time.Now().UTC(), BaseGeneration: "another base"}}
	})
	src := filepath.Join(f.dir, "src")
	return f, map[string]string{"C:": filepath.Join(src, "0000"), "D:": filepath.Join(src, "0001")}
}

// loseShadow makes everything under root unreadable. Windows does not rename a
// folder while a file in it is open, so it waits for the readers.
func loseShadow(t *testing.T, root string) {
	t.Helper()
	var err error
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(time.Millisecond) {
		if err = os.Rename(root, root+".gone"); err == nil {
			return
		}
	}
	t.Error(err)
}

// run is the whole file pass of the next job.
func (f *checkFixture) run(t *testing.T, streaming bool, live sourceLivenessFn) (*Snapshot, error) {
	t.Helper()
	p := f.store.writer(t, f.id, -1)
	if !streaming {
		j, resumed, err := openSnapshotJournalAt(testJournalPath(t, f.journal), "check", 24*time.Hour)
		if err != nil || !resumed {
			t.Fatal(resumed, err)
		}
		return createSnapshotWithProgress(t.Context(), p, f.files, nil, j, nil, live)
	}
	w, err := openWalkSpool(t.TempDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, w)
	j, resumed, err := openSpoolingJournal(testJournalPath(t, f.journal), "check", 24*time.Hour, w, 0)
	if err != nil || !resumed {
		t.Fatal(resumed, err)
	}
	walk := newWalkSink(w.Dir, 0)
	defer closeDecisionTest(t, walk.sorted)
	for _, file := range f.files {
		if err := walk.add(file); err != nil {
			t.Fatal(err)
		}
	}
	var result streamResult
	s, err := createStreamingSnapshot(t.Context(), w, streamPass{provider: p, journal: j}, walk, nil, nil, live, &result)
	if result.reader != nil {
		closeDecisionTest(t, result.reader)
	}
	return s, err
}

func captureBackupLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var logs bytes.Buffer
	old := log
	log = slog.New(slog.NewJSONHandler(&logs, nil))
	t.Cleanup(func() { log = old })
	return &logs
}

func bothPasses(t *testing.T, run func(t *testing.T, streaming bool)) {
	for _, streaming := range []bool{true, false} {
		t.Run(map[bool]string{true: "streaming", false: "in memory"}[streaming], func(t *testing.T) { run(t, streaming) })
	}
}

const (
	goneLine       = `"msg":"backup source snapshot is gone mid-run, aborting the run"`
	unreadableLine = `"msg":"could not read journaled file to check it; uploading it again"`
)

// Losing a shadow copy ends the check at the first file it takes away. Nothing
// is held against the files, so the next run goes on from there.
func TestShadowCopyLostDuringTheCheck(t *testing.T) {
	const n = lostFirstVolume + 200
	for _, tc := range []struct {
		name, volume string
		after        int32 // stored objects read before the loss
		kept         [2]int
	}{
		{"before the first file", "C:", 0, [2]int{0, 0}},
		{"in the middle", "C:", 150, [2]int{100, 200}},
		{"the second volume only", "D:", 0, [2]int{lostFirstVolume, lostFirstVolume}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bothPasses(t, func(t *testing.T, streaming bool) {
				f, roots := lostFixture(t, n)
				live := newShadowRootLiveness(roots)
				lost := roots[tc.volume]
				var mu sync.Mutex // every reader waits for its object meanwhile, its source closed
				var reads int32
				if tc.after == 0 {
					loseShadow(t, lost)
				} else {
					f.store.onGet = func(string) {
						mu.Lock()
						defer mu.Unlock()
						if reads++; reads == tc.after {
							loseShadow(t, lost)
						}
					}
				}
				logs := captureBackupLog(t)
				from := journalSize(t, f.journal)
				s, err := f.run(t, streaming, live)
				if s != nil || !errors.Is(err, errSourceSnapshotGone) || !strings.HasSuffix(err.Error(), fmt.Sprintf("%s (aborted after 0 of %d files uploaded, 0 failed)", lost, n)) {
					t.Fatalf("got %v", err)
				}
				if got := strings.Count(logs.String(), goneLine); got != 1 || strings.Contains(logs.String(), unreadableLine) {
					t.Errorf("%d lines about the loss; unreadable files logged: %v", got, strings.Contains(logs.String(), unreadableLine))
				}
				if f.store.puts != 0 {
					t.Errorf("%d uploads", f.store.puts)
				}
				t.Logf("%d stored objects read before the run ended", f.store.gets)
				data, err := os.ReadFile(f.journal)
				if err != nil {
					t.Fatal(err)
				}
				kept := 0
				for raw := range strings.SplitSeq(strings.TrimSpace(string(data[from:])), "\n") {
					var l journalEntryLine
					if json.Unmarshal([]byte(raw), &l) != nil || l.SourcePath == "" {
						continue
					}
					if l.Verification == nil || l.Verification.StoredObjectCheck != storedCheckOK || l.SourcePath != f.entries[kept].SourcePath {
						t.Fatalf("line %d: %s", kept, raw)
					}
					kept++
				}
				if kept < tc.kept[0] || kept > tc.kept[1] {
					t.Errorf("%d results kept, want %v", kept, tc.kept)
				}

				if err := os.Rename(lost+".gone", lost); err != nil {
					t.Fatal(err)
				}
				f.store.onGet, f.store.gets = nil, 0
				s, err = f.run(t, streaming, newShadowRootLiveness(roots))
				if err != nil || s == nil {
					t.Fatalf("next run: %v", err)
				}
				if f.store.gets != n-kept {
					t.Errorf("next run read %d objects, want %d", f.store.gets, n-kept)
				}
				for key := range f.store.objects {
					if f.store.puts > 2 || strings.Contains(key, "/files/") && !slices.ContainsFunc(f.entries, func(e SnapshotFile) bool { return e.BackupPath == key }) {
						t.Fatalf("next run uploaded files again: %d PUT", f.store.puts)
					}
				}
			})
		})
	}
}

// One lost shadow copy is looked at twice, however many readers fail on it.
func TestShadowCopyLostIsConfirmedOnce(t *testing.T) {
	f, roots := lostFixture(t, lostFirstVolume)
	delete(roots, "D:")
	live := newShadowRootLiveness(roots)
	loseShadow(t, roots["C:"])
	var asked atomic.Int32
	t.Cleanup(setSnapshotRootStatForTest(func(name string) (os.FileInfo, error) {
		asked.Add(1)
		return os.Stat(name)
	}))
	if _, err := f.run(t, true, live); !errors.Is(err, errSourceSnapshotGone) {
		t.Fatal(err)
	}
	if asked.Load() != 2 {
		t.Errorf("the root was looked at %d times", asked.Load())
	}
}

// Files that are gone while their shadow copy lives, or while nothing certain
// can be said about it, are uploaded again one by one, as in a run without one.
func TestUnreadableFilesInTheCheck(t *testing.T) {
	const n, bad = 60, 30
	for _, tc := range []struct {
		name string
		stat func(calls int32, name string) (os.FileInfo, error) // of the root
	}{
		{"no shadow copy", nil},
		{"shadow copy lives", func(_ int32, name string) (os.FileInfo, error) { return os.Stat(name) }},
		{"it comes back", func(calls int32, name string) (os.FileInfo, error) {
			if calls == 1 {
				return nil, fs.ErrNotExist
			}
			return os.Stat(name)
		}},
		{"no clear answer", func(int32, string) (os.FileInfo, error) { return nil, errors.New("device not ready") }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bothPasses(t, func(t *testing.T, streaming bool) {
				f, roots := lostFixture(t, n)
				delete(roots, "D:")
				var live sourceLivenessFn
				if tc.stat != nil {
					live = newShadowRootLiveness(roots)
					var calls atomic.Int32
					t.Cleanup(setSnapshotRootStatForTest(func(name string) (os.FileInfo, error) { return tc.stat(calls.Add(1), name) }))
				}
				for _, e := range f.entries[:bad] {
					if err := os.Remove(e.SourcePath); err != nil {
						t.Fatal(err)
					}
				}
				logs := captureBackupLog(t)
				s, err := f.run(t, streaming, live)
				if err != nil || s == nil || s.IncompleteFiles != bad {
					t.Fatalf("snapshot %v: %v", s != nil, err)
				}
				if got := strings.Count(logs.String(), unreadableLine); got != 20 {
					t.Errorf("%d files logged, want 20", got)
				}
				if got := strings.Count(logs.String(), `"unreadable":30,"notLogged":10`); got != 1 {
					t.Errorf("%d lines with the total", got)
				}
				if strings.Contains(logs.String(), goneLine) {
					t.Error("took the shadow copy for lost")
				}
			})
		})
	}
}

// A scan that loses its shadow copy finds only some of the files. When those are
// all unchanged nothing is uploaded either, and the backup must not be published.
func TestShadowCopyLostDuringTheScan(t *testing.T) {
	t.Cleanup(setShadowRootConfirmDelayForTest(0))
	t.Cleanup(setUploadRetryDelayForTest(0))
	shadowRoot, srcDir := t.TempDir(), t.TempDir()
	shadowed := shadowedSourceDir(t, shadowRoot, srcDir)
	for _, dir := range []string{"a", "b", "c"} {
		if err := os.MkdirAll(filepath.Join(shadowed, dir), 0700); err != nil {
			t.Fatal(err)
		}
		for i := range 40 {
			createTempFile(t, filepath.Join(shadowed, dir), fmt.Sprintf("%02d", i), dir)
		}
	}
	store := newMockProvider()
	volume := filepath.VolumeName(srcDir)
	run := func(readDir func(*os.File, int) ([]os.DirEntry, error)) (*BackupJob, error) {
		m := NewBackupManager(BackupConfig{
			Provider: store, AgentID: "agent", Paths: []string{srcDir}, VSSEnabled: true, StagingDir: t.TempDir(),
			VSSProvider: &fakeVSSProvider{session: &vss.VSSSession{ID: "set", Volumes: []string{volume}, ShadowPaths: map[string]string{volume: shadowRoot}, CreatedAt: time.Now().UTC()}},
		})
		return m.runWithPass(t.Context(), nil, &streamRun{readDir: readDir})
	}
	if job, err := run(nil); err != nil || job.Status != jobStatusCompleted {
		t.Fatal(job.Status, err)
	}
	manifests := func() (n int) {
		for key := range store.files {
			if strings.HasSuffix(key, "/"+snapshotManifestKey) {
				n++
			}
		}
		return n
	}
	if manifests() != 1 {
		t.Fatal("no first backup")
	}
	lose := func(f *os.File, n int) ([]os.DirEntry, error) {
		if name := filepath.Base(f.Name()); name == "b" || name == "c" {
			t.Cleanup(setSnapshotRootStatForTest(func(name string) (os.FileInfo, error) {
				return nil, &fs.PathError{Op: "stat", Path: name, Err: fs.ErrNotExist}
			}))
			return nil, &fs.PathError{Op: "readdir", Path: f.Name(), Err: fs.ErrNotExist}
		}
		return f.ReadDir(n)
	}
	logs := captureBackupLog(t)
	job, err := run(lose)
	if !errors.Is(err, errSourceSnapshotGone) || job.Status != jobStatusFailed || manifests() != 1 {
		t.Fatalf("status %s, %d manifests: %v", job.Status, manifests(), err)
	}
	if got := strings.Count(logs.String(), goneLine); got != 1 {
		t.Errorf("%d lines about the loss", got)
	}
}

// The comparison with the previous backup reads files too. A loss it runs into
// ends the run before the files of the other volume are uploaded.
func TestShadowCopyLostDuringTheComparison(t *testing.T) {
	const n = lostFirstVolume + 50
	bothPasses(t, func(t *testing.T, streaming bool) {
		f, roots := lostFixture(t, n)
		live := newShadowRootLiveness(roots)
		loseShadow(t, roots["D:"])
		base := &Snapshot{ID: "base", BackupIdentity: "id"}
		for i, e := range f.entries {
			e.BackupPath = strings.Replace(e.BackupPath, f.id, "base", 1)
			if i < lostFirstVolume {
				e.Size++ // changed, so uploaded
			} else {
				e.ModTime = e.ModTime.Add(-time.Hour) // compared by content
			}
			base.Files = append(base.Files, e)
		}
		p := f.store.writer(t, f.id, -1)
		var err error
		if streaming {
			w, openErr := openWalkSpool(t.TempDir(), 0)
			if openErr != nil {
				t.Fatal(openErr)
			}
			defer closeDecisionTest(t, w)
			walk := newWalkSink(w.Dir, 0)
			defer closeDecisionTest(t, walk.sorted)
			for _, file := range f.files {
				if err := walk.add(file); err != nil {
					t.Fatal(err)
				}
			}
			builder := w.baseOptions(0).builder()
			for i := range base.Files {
				builder.keep(&base.Files[i])
			}
			prev, _, buildErr := builder.finish(base, "", nil)
			if buildErr != nil {
				t.Fatal(buildErr)
			}
			defer closeDecisionTest(t, prev)
			var result streamResult
			_, err = createStreamingSnapshot(t.Context(), w, streamPass{provider: p}, walk, prev, nil, live, &result)
		} else {
			_, err = createSnapshotWithProgress(t.Context(), p, f.files, nil, nil, base, live)
		}
		if !errors.Is(err, errSourceSnapshotGone) || f.store.puts != 0 {
			t.Fatalf("%d uploads: %v", f.store.puts, err)
		}
	})
}

// A slice of a backup in parts checks an ordinary upload before it reuses it.
// The files are read through a shadow copy that goes away before that check.
func TestShadowCopyLostInASlice(t *testing.T) {
	t.Cleanup(setShadowRootConfirmDelayForTest(0))
	t.Cleanup(setUploadRetryDelayForTest(0))
	s := newSeriesServer(t, 1)
	autoTrial(t, s)
	src := settledFile(t, s.root, "new", "abc")
	issuer := newFakeIssuer(brokeredIssuedID)
	issuer.backing = s.store
	p := &plainReplayWriter{seriesWriter: &seriesWriter{
		checkpointSession: &checkpointSession{digestIssuer: &digestIssuer{fakeIssuer: issuer, t: t, single: "A", identity: "series-store"}},
		until:             time.Now().Add(24 * time.Hour),
	}}
	p.remaining.Store(10)
	p.resume = func(string) (providers.ResumeMode, error) { return providers.ResumeTakeover, nil }
	m := seedFixtureManager(p, s.root, s.stage, testJobID)
	m.config.BaseSnapshotID, m.config.BaseAttestation = &s.base, s.att
	m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: &s.next}
	entry := journaledEntry(t, src, brokeredJournalID, "abc")
	entry.BackupPath = path.Join(snapshotRootDir, brokeredJournalID, snapshotFilesDir, "path_0", "new.gz")
	p.backing.files[entry.BackupPath] = []byte("abc")
	seedBrokeredJournal(t, s.stage, journalIdentity(p, m.config.Paths), brokeredJournalID, brokeredOtherJob, s.base, entry)

	shadowRoot, volume := t.TempDir(), filepath.VolumeName(s.root)
	shadowed := shadowRoot + s.root[len(volume):]
	if err := os.MkdirAll(filepath.Dir(shadowed), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(s.root, shadowed); err != nil {
		t.Fatal(err)
	}
	m.config.VSSEnabled = true
	m.config.VSSProvider = &fakeVSSProvider{session: &vss.VSSSession{ID: "set", Volumes: []string{volume}, ShadowPaths: map[string]string{volume: shadowRoot}, CreatedAt: time.Now().UTC()}}
	var lost atomic.Bool
	m.SetProgressFn(func(p RunProgress) {
		if p.FilesTotal > 0 && lost.CompareAndSwap(false, true) {
			loseShadow(t, shadowRoot)
		}
	})
	t.Cleanup(func() { _ = os.RemoveAll(shadowRoot + ".gone") })
	logs := captureBackupLog(t)
	job, err := m.runWithPass(t.Context(), nil, &streamRun{budget: 1024, resumePlain: true})
	if !lost.Load() || !errors.Is(err, errSourceSnapshotGone) || job.Status != jobStatusFailed || p.puts.Load() != 0 || p.storedDigests != 0 {
		t.Fatalf("lost=%v status=%s uploads=%d reads=%d: %v", lost.Load(), job.Status, p.puts.Load(), p.storedDigests, err)
	}
	if strings.Contains(logs.String(), unreadableLine) {
		t.Error("the loss was held against a file")
	}
}

var seriesFiles = []string{"a0", "a1", "a2", "b0", "b1", "b2", "c0", "c1", "c2", "f000", "f001"}

// shadowedSeries is a series over seriesFiles, read through a shadow copy.
func shadowedSeries(t *testing.T) (s *seriesServer, shadowRoot, shadowed string) {
	t.Helper()
	s = newSeriesServer(t, 2)
	for _, name := range seriesFiles[:9] {
		dir := filepath.Join(s.root, name[:1])
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		settledFile(t, dir, name, "data")
	}
	volume := filepath.VolumeName(s.root)
	shadowRoot = t.TempDir()
	shadowed = shadowRoot + s.root[len(volume):]
	if err := os.MkdirAll(filepath.Dir(shadowed), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(s.root, shadowed); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shadowRoot + ".gone") })
	s.vss = &fakeVSSProvider{session: &vss.VSSSession{ID: "set", Volumes: []string{volume}, ShadowPaths: map[string]string{volume: shadowRoot}, CreatedAt: time.Now().UTC()}}
	return s, shadowRoot, shadowed
}

func checkSeriesFiles(t *testing.T, when string, part *Snapshot) {
	t.Helper()
	var got []string
	for _, f := range part.Files {
		if f.HasContent() {
			got = append(got, strings.TrimSuffix(path.Base(f.BackupPath), ".gz"))
		}
	}
	slices.Sort(got)
	if !slices.Equal(got, seriesFiles) {
		t.Fatalf("%s holds %v, want %v", when, got, seriesFiles)
	}
}

// The inventory of a series is saved and never made again. What it could not
// read because the shadow copy went away must not be missing from it.
func TestShadowCopyLostDuringTheInventory(t *testing.T) {
	gone := &fs.PathError{Op: "stat", Path: "root", Err: fs.ErrNotExist}
	for _, tc := range []struct {
		name string
		// stat answers for the root after a folder became unreadable. Without it
		// the whole shadow copy goes away.
		stat func(calls int32, name string) (os.FileInfo, error)
	}{
		{"lost", nil},
		{"a folder, the shadow copy lives", func(_ int32, name string) (os.FileInfo, error) { return os.Stat(name) }},
		{"it comes back", func(calls int32, name string) (os.FileInfo, error) {
			if calls == 1 {
				return nil, gone
			}
			return os.Stat(name)
		}},
		{"no clear answer", func(int32, string) (os.FileInfo, error) { return nil, errors.New("device not ready") }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Cleanup(setShadowRootConfirmDelayForTest(0))
			s, shadowRoot, shadowed := shadowedSeries(t)
			var lost atomic.Bool
			s.progress = func(p RunProgress) {
				// The root is listed and saved, its folders are not.
				if p.SeedPhase != "inventorying" || p.SeedFilesInventoried == 0 || p.SeedInventoryComplete || !lost.CompareAndSwap(false, true) {
					return
				}
				if tc.stat == nil {
					loseShadow(t, shadowRoot)
					return
				}
				loseShadow(t, filepath.Join(shadowed, "b"))
				var calls atomic.Int32
				t.Cleanup(setSnapshotRootStatForTest(func(name string) (os.FileInfo, error) { return tc.stat(calls.Add(1), name) }))
			}
			job, err := s.run(t, 100, "")
			if !lost.Load() {
				t.Fatal("nothing became unreadable")
			}
			if tc.stat != nil {
				if err != nil || job.Snapshot == nil || job.SeedResult.UnknownSubtrees != 1 {
					t.Fatalf("%+v: %v", job.SeedResult, err)
				}
				return
			}
			if !errors.Is(err, errSourceSnapshotGone) || job.Status != jobStatusFailed || len(s.writes) != 0 {
				t.Fatalf("status %s, writes %v: %v", job.Status, s.writes, err)
			}
			if err := os.Rename(shadowRoot+".gone", shadowRoot); err != nil {
				t.Fatal(err)
			}
			part := s.slice(t, 100, "", "inventory_exhausted")
			if !part.Coverage.InventoryComplete {
				t.Error("inventory not complete")
			}
			checkSeriesFiles(t, "the next part", part)
			s.next.SliceKind = "reconcile"
			last := s.slice(t, 100, "", "")
			if last.CoverageKind != selectionComplete {
				t.Errorf("the series ends as %q", last.CoverageKind)
			}
			checkSeriesFiles(t, "the series", last)
		})
	}
}

// After the last folder was listed only the folders themselves are looked at
// once more. A loss there leaves their entries out without an error.
func TestShadowCopyLostAtTheEndOfTheScan(t *testing.T) {
	for _, lost := range []bool{true, false} {
		t.Run(fmt.Sprintf("lost=%v", lost), func(t *testing.T) {
			t.Cleanup(setShadowRootConfirmDelayForTest(0))
			shadowRoot, srcDir := t.TempDir(), t.TempDir()
			shadowed := shadowedSourceDir(t, shadowRoot, srcDir)
			createTempFile(t, shadowed, "file", "data")
			empty := filepath.Join(shadowed, "empty")
			if err := os.Mkdir(empty, 0700); err != nil {
				t.Fatal(err)
			}
			store, volume := newMockProvider(), filepath.VolumeName(srcDir)
			run := func(readDir func(*os.File, int) ([]os.DirEntry, error)) (*BackupJob, error) {
				m := NewBackupManager(BackupConfig{
					Provider: store, AgentID: "agent", Paths: []string{srcDir}, VSSEnabled: true, StagingDir: t.TempDir(),
					VSSProvider: &fakeVSSProvider{session: &vss.VSSSession{ID: "set", Volumes: []string{volume}, ShadowPaths: map[string]string{volume: shadowRoot}, CreatedAt: time.Now().UTC()}},
				})
				return m.runWithPass(t.Context(), nil, &streamRun{readDir: readDir})
			}
			if job, err := run(nil); err != nil || job.Status != jobStatusCompleted {
				t.Fatal(job.Status, err)
			}
			job, err := run(func(f *os.File, n int) ([]os.DirEntry, error) {
				if filepath.Base(f.Name()) != "empty" {
					return f.ReadDir(n)
				}
				_ = f.Close() // Windows removes no open folder
				if err := os.Remove(empty); err != nil {
					t.Error(err)
				}
				if lost {
					t.Cleanup(setSnapshotRootStatForTest(func(name string) (os.FileInfo, error) {
						return nil, &fs.PathError{Op: "stat", Path: name, Err: fs.ErrNotExist}
					}))
				}
				return nil, io.EOF
			})
			if errors.Is(err, errSourceSnapshotGone) != lost || (job.Status == jobStatusCompleted) == lost {
				t.Fatalf("status %s: %v", job.Status, err)
			}
		})
	}
}

// A later part takes its files from the saved inventory and from a scan of its
// own, the final comparison from a scan alone. Neither publishes anything when
// the scan loses its shadow copy, and the series still ends with every file.
func TestShadowCopyLostLaterInASeries(t *testing.T) {
	for _, kind := range []string{"seed", "reconcile"} {
		t.Run(kind, func(t *testing.T) {
			t.Cleanup(setShadowRootConfirmDelayForTest(0))
			s, _, _ := shadowedSeries(t)
			limit := map[string]int32{"seed": 5, "reconcile": 100}[kind]
			s.slice(t, limit, "", "")
			s.next.SliceKind = kind
			published := len(s.promoted)
			t.Cleanup(setSnapshotRootStatForTest(os.Stat))
			s.readDir = func(f *os.File, n int) ([]os.DirEntry, error) {
				if name := filepath.Base(f.Name()); name == "b" || name == "c" {
					snapshotRootStat = func(name string) (os.FileInfo, error) {
						return nil, &fs.PathError{Op: "stat", Path: name, Err: fs.ErrNotExist}
					}
					return nil, &fs.PathError{Op: "readdir", Path: f.Name(), Err: fs.ErrNotExist}
				}
				return f.ReadDir(n)
			}
			writes := len(s.writes)
			job, err := s.run(t, 100, "")
			snapshotRootStat = os.Stat
			if !errors.Is(err, errSourceSnapshotGone) || job.Status != jobStatusFailed || len(s.writes) != writes || len(s.promoted) != published {
				t.Fatalf("status %s, %d new objects: %v", job.Status, len(s.writes)-writes, err)
			}
			s.readDir = nil
			if kind == "seed" {
				s.slice(t, 100, "", "inventory_exhausted")
				s.next.SliceKind = "reconcile"
			}
			last := s.slice(t, 100, "", "")
			if last.CoverageKind != selectionComplete {
				t.Errorf("the series ends as %q", last.CoverageKind)
			}
			checkSeriesFiles(t, "the series", last)
		})
	}
}
