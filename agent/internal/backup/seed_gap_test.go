package backup

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestSeedGap(t *testing.T) {
	for _, tc := range []string{"empty", "two", "only-filtered-child", "link", "file", "fresh-file", "case", "case-denied", "placeholder", "vanished", "filter", "retry", "volume"} {
		t.Run(tc, func(t *testing.T) {
			s := newSeriesServer(t, 1)
			name := filepath.Join(s.root, "f000")
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			if tc == "two" {
				other := t.TempDir()
				s.extraRoots = []string{other}
				settledFile(t, other, "healthy", "ok")
			}
			if tc == "case" || tc == "case-denied" {
				if os.Geteuid() == 0 {
					t.Skip("requires unprivileged listing")
				}
				name = createTempFileIn(t, filepath.Join(s.root, "Dir"), "keep", "old")
				must(os.Chmod(filepath.Dir(name), 0755))
			}
			base := s.slice(t, 20, "", "inventory_exhausted")
			s.next.SliceKind = "reconcile"
			wantErrors, unknown, outstanding := 1, int64(1), int64(0)
			status := jobStatusPartial
			gap := s.root
			switch tc {
			case "empty", "two", "only-filtered-child":
				if tc == "only-filtered-child" {
					settledFile(t, s.root, "cache.tmp", "noise")
					s.excludes = []string{"*.tmp"}
					s.next.FilterFingerprint = "cache"
				}
				must(os.Remove(name))
			case "link", "file", "fresh-file":
				if tc == "fresh-file" {
					s.stage = privateStreamStage(t, t.TempDir())
				}
				must(os.Rename(s.root, s.root+"-old"))
				if tc == "link" {
					must(os.Symlink(t.TempDir(), s.root))
				} else {
					must(os.WriteFile(s.root, []byte("other"), 0600))
				}
			case "case", "case-denied":
				gap = filepath.Join(s.root, "dir")
				must(os.Rename(filepath.Dir(name), gap))
				must(os.Chmod(gap, 0))
				t.Cleanup(func() {
					if err := os.Chmod(gap, 0755); err != nil {
						t.Error(err)
					}
				})
				if tc == "case-denied" {
					denyListing(t, gap)
				}
			case "volume":
				must(filepath.WalkDir(s.stage, func(p string, d fs.DirEntry, err error) error {
					if err != nil || d.Name() != "directories" {
						return err
					}
					data, err := os.ReadFile(p)
					if err != nil {
						return err
					}
					data[8] ^= 1
					return os.WriteFile(p, data, 0600)
				}))
			case "placeholder", "vanished":
				unknown = 0
				if tc == "placeholder" {
					status = jobStatusCompleted
					wantErrors = 0
				} else {
					outstanding = 1
					settledFile(t, s.root, "f000", "changed")
				}
				prev := rawWinAttrsFor
				defer func() { rawWinAttrsFor = prev }()
				rawWinAttrsFor = func(info os.FileInfo) uint32 {
					if info.Name() == "f000" {
						if tc == "placeholder" {
							return winAttrRecallOnOpen
						}
						must(os.Remove(name))
					}
					return prev(info)
				}
			case "filter":
				clear(s.writes)
				s.excludes = []string{"*"}
				s.next.FilterFingerprint = "none"
				j, err := s.run(t, 20, "")
				must(err)
				if j.Status != jobStatusSkipped || j.Snapshot != nil || len(s.writes) != 0 || s.base != base.ID {
					t.Fatalf("empty selection %s writes %v", j.Status, s.writes)
				}
				return
			case "retry":
				unknown, outstanding = 0, 1
				settledFile(t, s.root, "f000", "changed")
				dir, _ := resolveJournalDir(s.stage)
				state, err := openSeedState(seedStateDir(dir, "cfg"), false)
				must(err)
				c := &seedCheckpoint{state: state.config}
				must(c.startReconcile(testSpool(t), 1024, s.next.LayoutFingerprint))
				must(errors.Join(c.crashes.record(name, "set_aside_after_crashes"), c.closeCrashes(), c.reconcile.evidence.Close(), c.reconcile.emission.Close()))
				state.close()
				dropped, err := s.run(t, 20, "")
				must(err)
				if dropped.Snapshot == nil || dropped.Snapshot.CoverageKind != selectionComplete || dropped.SeedResult.OutstandingFiles != 1 {
					t.Fatal("expected unpromoted close")
				}
				s.next.BaseEpoch++
			}
			j, err := s.run(t, 20, "")
			must(err)
			wire := s.promote(t, j)
			carried := int64(1)
			if tc == "volume" {
				carried = 0
			}
			extra := 0
			outcomes := seedOutcomes{Carried: carried, Replaced: int64(len(base.Files)) - carried}
			windowsCase := tc == "case" && runtime.GOOS == "windows"
			if tc == "case" || tc == "case-denied" {
				extra = 1 // chmod requires a directory entry for mode or ReadOnly
				if windowsCase {
					// ReadOnly still permits listing. The old spelling disappears
					// and the new spelling is inventoried alongside f000.
					status, wantErrors, unknown = jobStatusCompleted, 0, 0
					outcomes = seedOutcomes{Replaced: 1, DroppedDeleted: 1}
				}
			}
			if wire == nil || wire.CoverageKind != selectionComplete || j.Status != status || j.ErrorCount != wantErrors || j.SeedResult.UnknownSubtrees != unknown || j.SeedResult.OutstandingFiles != outstanding || j.SeedResult.Outcomes != outcomes ||
				wire.IncompleteFiles != int(outstanding) || len(wire.Files) != len(base.Files)+extra {
				t.Fatalf("status %s errors %d result %+v", j.Status, j.ErrorCount, j.SeedResult)
			}
			if unknown > 0 && (len(wire.Coverage.UnknownSubtrees) != 1 || wire.Coverage.UnknownSubtrees[0] != gap) {
				t.Fatal(wire.Coverage.UnknownSubtrees)
			}
			if outstanding != 0 && (len(wire.IncompleteFilePaths) != 1 || wire.IncompleteFilePaths[0] != name || len(wire.Coverage.Outstanding) != 1 || wire.Coverage.Outstanding[0].Path != name) {
				t.Fatal("missing failed path", name)
			}
			if j.ErrorCount > 0 && j.Warning == "" {
				t.Fatal("missing gap warning")
			}
			if tc == "placeholder" && !strings.Contains(j.Warning, "1 file(s) were not backed up") {
				t.Fatal(j.Warning)
			}
			out := t.TempDir()
			res, err := RestoreFromSnapshot(s.store, RestoreConfig{SnapshotID: wire.ID, TargetPath: out, WorkRoot: t.TempDir()}, nil)
			must(err)
			if res.FilesFailed != 0 {
				t.Fatal(res)
			}
			for _, f := range base.Files {
				restored := f
				if windowsCase && f.SourcePath == name {
					restored = entryFor(t, wire, filepath.Join(gap, "keep"))
				}
				data, err := os.ReadFile(filepath.Join(out, RestoreKey(restored)))
				must(err)
				if string(data) != string(s.store.files[f.BackupPath]) {
					t.Fatal(f.SourcePath)
				}
			}
		})
	}
}

func TestSeedGapInfo(t *testing.T) {
	root := t.TempDir()
	settledFile(t, root, "file", "data")
	d := testSpool(t)
	c := newSeedCheckpoint(d, 1024, []string{root}, nil)
	c.reconcile = &seedReconcile{evidence: d.New(1024, walkLess)}
	defer func() {
		if c.reconcile.folded != nil {
			if err := c.reconcile.folded.Close(); err != nil {
				t.Error(err)
			}
		}
		if err := errors.Join(c.entries.Close(), c.reconcile.evidence.Close()); err != nil {
			t.Error(err)
		}
	}()
	sink := &walkSink{}
	sink.options.read = func(f *os.File, n int) ([]fs.DirEntry, error) {
		entries, err := f.ReadDir(n)
		for i, e := range entries {
			entries[i] = unreadableEntry{e}
		}
		return entries, err
	}
	stream := &streamRun{seed: c}
	_, err := new(BackupManager).walkBackupFiles(t.Context(), []string{root}, newExcludeMatcher(nil), nil, sink, stream)
	if err != nil || stream.scanCount != 1 || c.unknownCount != 1 {
		t.Fatal(err, stream.scanCount, c.unknownCount)
	}
}

func TestSeedGapPriority(t *testing.T) {
	r := &seedReconcile{evidence: testSpool(t).New(1, walkLess)}
	defer func() {
		if err := r.evidence.Close(); err != nil {
			t.Error(err)
		}
	}()
	// A failed partial listing can still leave an implicit directory on exit.
	for _, kind := range []byte{unknownExact, implicitDir} {
		if err := r.mark("dir", kind); err != nil {
			t.Fatal(err)
		}
	}
	lookup, stop := r.presence(t.Context())
	defer stop()
	if got, err := lookup("dir"); err != nil || got != unknownExact {
		t.Fatal(got, err)
	}
}
