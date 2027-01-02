package backup

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

// spaceRoom is a disk of a fixed size. Files in the work folder use it up.
type spaceRoom struct {
	work, temp uint64
	split      bool     // the temporary folder has a disk of its own
	used       []uint64 // bytes in the work folder at the early and the late check
}

const ampleRoom = 1 << 34

func (r *spaceRoom) install(t *testing.T) {
	t.Helper()
	old := fileSpoolFreeSpace
	t.Cleanup(func() { fileSpoolFreeSpace = old })
	var run string
	r.used = nil
	// A total of zero leaves no reserve, so the estimates are exact limits.
	fileSpoolFreeSpace = func(dir string) (uint64, uint64, error) {
		work := strings.Contains(dir, ".breeze-file-spool")
		if work {
			run = dir
		}
		var used uint64
		_ = filepath.WalkDir(run, func(_ string, d fs.DirEntry, err error) error {
			if err == nil && !d.IsDir() {
				if info, err := d.Info(); err == nil {
					used += uint64(info.Size())
				}
			}
			return nil
		})
		if dir == os.TempDir() {
			r.used = append(r.used, used)
		}
		if r.split && !work {
			return r.temp, 0, nil
		}
		return r.work - min(used, r.work), 0, nil
	}
}

type spaceFixture struct {
	store *interruptFilePass
	cfg   BackupConfig
	rows  uint64
}

func newSpaceFixture(t *testing.T) *spaceFixture {
	t.Helper()
	t.Cleanup(setUploadConcurrencyForTest(1))
	t.Cleanup(SetUploadRetryDelaysForTest(0))
	const n = 120
	dir := t.TempDir()
	for i := range n {
		settledFile(t, dir, fmt.Sprintf("f%03d", i), "data")
	}
	store := &interruptFilePass{mockProvider: newMockProvider()}
	return &spaceFixture{store, BackupConfig{Paths: []string{dir}, AgentID: "device", Provider: store, StagingDir: t.TempDir()}, n}
}

func (f *spaceFixture) run(t *testing.T, ctx context.Context, room *spaceRoom, budget int) (*BackupJob, string, error) {
	t.Helper()
	room.install(t)
	var logs bytes.Buffer
	old := log
	defer func() { log = old }()
	log = slog.New(slog.NewJSONHandler(&logs, nil))
	job, err := NewBackupManager(f.cfg).RunBackupContext(context.WithValue(ctx, spillBudgetKey{}, budget), nil)
	pass := "inmemory"
	if strings.Contains(logs.String(), `"pass":"streaming"`) {
		pass = "streaming"
	}
	return job, pass, err
}

func TestSpaceNewJournal(t *testing.T) {
	f := newSpaceFixture(t)
	for _, tc := range []struct {
		name             string
		base             uint64
		change           string
		files, reference int
	}{
		{"base missing", 0, "", 120, 0}, {"zero files changed", f.rows, "", 120, 120}, {"one file changed", f.rows, "f007", 120, 119},
	} {
		if tc.change != "" {
			settledFile(t, f.cfg.Paths[0], tc.change, "changed")
		}
		room := &spaceRoom{work: projectStreamSpool(f.rows, tc.base, 0)}
		job, pass, err := f.run(t, t.Context(), room, 0)
		if err != nil || pass != "streaming" || job.Status != jobStatusCompleted || job.FilesBackedUp != tc.files || job.ReferencedFiles != tc.reference {
			t.Fatalf("%s: %s pass, %+v: %v", tc.name, pass, job, err)
		}
	}
}

func TestSpaceResumedJournal(t *testing.T) {
	for _, uploaded := range []bool{true, false} {
		f := newSpaceFixture(t)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		if uploaded {
			f.store.cancel = cancel
		} else {
			f.store.uploadErr = errors.New("unreachable")
		}
		if job, _, err := f.run(t, ctx, &spaceRoom{work: ampleRoom}, 0); err == nil || job.Snapshot != nil && uploaded {
			t.Fatalf("not interrupted: %+v %v", job, err)
		}
		f.store.cancel, f.store.uploadErr = nil, nil
		job, pass, err := f.run(t, t.Context(), &spaceRoom{work: projectStreamSpool(f.rows, 0, 0)}, 0)
		if uploaded {
			if !errors.Is(err, extsort.ErrDiskFull) || pass != "streaming" || countManifestUploads(f.store.mockProvider) != 0 {
				t.Fatalf("resume needs room for the replay: %s pass, %+v: %v", pass, job, err)
			}
			job, _, err = f.run(t, t.Context(), &spaceRoom{work: ampleRoom}, 0)
		}
		// A checkpoint without a single file has nothing to replay.
		if err != nil || job.FilesBackedUp != int(f.rows) {
			t.Fatalf("uploaded=%t: %+v %v", uploaded, job, err)
		}
	}
}

func TestSpaceTooSmallAfterWalk(t *testing.T) {
	f := newSpaceFixture(t)
	need := projectStreamSpool(f.rows, 0, 0)
	for _, budget := range []int{0, 1} {
		job, pass, err := f.run(t, t.Context(), &spaceRoom{work: need - 1}, budget)
		if !errors.Is(err, extsort.ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: ") || pass != "streaming" || job.Status != jobStatusFailed || job.Snapshot != nil || len(f.store.files) != 0 {
			t.Fatalf("budget %d, %s pass, %+v: %v", budget, pass, job, err)
		}
	}
	job, pass, err := f.run(t, t.Context(), &spaceRoom{work: need}, 0)
	if err != nil || pass != "streaming" || job.FilesBackedUp != int(f.rows) {
		t.Fatalf("next run, %s pass, %+v: %v", pass, job, err)
	}
}

// What the run wrote before the late check already lowered the free room.
func TestSpaceWrittenOnce(t *testing.T) {
	for _, split := range []bool{false, true} {
		t.Run(fmt.Sprintf("split=%t", split), func(t *testing.T) {
			if split {
				forceSplitVolumes(t)
			}
			f := newSpaceFixture(t)
			for _, base := range []uint64{0, f.rows} {
				need, temp := projectStreamSpool(f.rows, base, 0), uint64(0)
				if split {
					need, temp = streamSpoolVolumes(f.rows, base, 0)
				}
				// Measure on copies of the store and the work folder's state.
				probe := &spaceRoom{work: ampleRoom, temp: ampleRoom, split: split}
				measured := *f
				measured.cfg.StagingDir = t.TempDir()
				store := newMockProvider()
				store.files = maps.Clone(f.store.files)
				measured.cfg.Provider = &interruptFilePass{mockProvider: store}
				if _, _, err := measured.run(t, t.Context(), probe, 1); err != nil || len(probe.used) < 2 || probe.used[1] <= probe.used[0] {
					t.Fatalf("measure: %v %v", probe.used, err)
				}
				// Enough for the early check, half the walk short of counting it twice.
				room := &spaceRoom{work: need + (probe.used[0]+probe.used[1])/2, temp: temp, split: split}
				if split {
					short := *room
					short.temp--
					job, pass, err := f.run(t, t.Context(), &short, 1)
					// The early check knows the count only from a base.
					if base == 0 && (pass != "streaming" || !errors.Is(err, extsort.ErrDiskFull)) || base != 0 && (pass != "inmemory" || err != nil) {
						t.Fatalf("base %d: work folder bytes credited to the temporary folder: %s pass, %+v: %v", base, pass, job, err)
					}
				}
				job, pass, err := f.run(t, t.Context(), room, 1)
				if err != nil || pass != "streaming" || job.FilesBackedUp != int(f.rows) || job.ReferencedFiles != int(base) {
					t.Fatalf("base %d, %s pass, %+v: %v", base, pass, job, err)
				}
			}
		})
	}
}

// Room for a run without a replay changes nothing for a backup in parts.
func TestSpaceParts(t *testing.T) {
	const n = 12
	type outcome struct {
		kind, stop       string
		files, reference int
		fit              bool
		writes           int
	}
	outcomes := func(tight, auto bool) (got []outcome) {
		s := newSeriesServer(t, n)
		series := s.next.SeriesID
		if auto {
			autoTrial(t, s)
			for i := range 5 {
				settledFile(t, s.root, fmt.Sprintf("new%d", i), "x")
			}
		}
		for range 8 {
			room := &spaceRoom{work: ampleRoom}
			if tight {
				// The root folder is a row as well. Parts add their own rows.
				rows, base := uint64(n+6), uint64(s.baseCount)
				room.work = projectStreamSpool(rows, base, 0) + rows*(2*(600+2*projectedKeyBytes+32)+projectedKeyBytes+4+2*600)
			}
			room.install(t)
			j, err := s.run(t, 3, "")
			if err != nil || j.Snapshot == nil || j.SeedDecline != nil {
				t.Fatalf("auto=%t tight=%t part %d: %+v %v", auto, tight, s.next.Ordinal, j, err)
			}
			got = append(got, outcome{j.Snapshot.CoverageKind, j.SeedResult.StopReason, j.FilesBackedUp, j.ReferencedFiles, j.SeedResult.Fit, len(s.writes)})
			if j.Snapshot.CoverageKind == selectionComplete {
				return got
			}
			if s.promote(t, j) == nil {
				t.Fatalf("auto=%t tight=%t rejected: %+v", auto, tight, j.SeedResult)
			}
			s.next.AutoSlice, s.next.SeriesID = false, series
			if j.SeedResult.StopReason == "inventory_exhausted" {
				s.next.SliceKind = "reconcile"
			}
		}
		t.Fatalf("auto=%t tight=%t never closed: %+v", auto, tight, got)
		return nil
	}
	for _, auto := range []bool{false, true} {
		want, got := outcomes(false, auto), outcomes(true, auto)
		if len(want) < 2 || fmt.Sprint(got) != fmt.Sprint(want) {
			t.Errorf("auto=%t: got %+v, want %+v", auto, got, want)
		}
	}
}

func TestSpaceWrittenIsCapped(t *testing.T) {
	s, err := openFileSpool(t.TempDir(), 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, s)
	for _, long := range []bool{false, true} {
		name := "a"
		if long {
			name = strings.Repeat("a", 2000)
		}
		sorted := s.New(1, walkLess)
		for range 3 {
			if err := sorted.Add(spoolKey(name)); err != nil {
				t.Fatal(err)
			}
		}
		size := sorted.DiskSize()
		if size == 0 {
			t.Fatal("nothing on disk")
		}
		walk, base, replay := &walkSink{sorted: sorted, seq: 3}, &baseSpool{entries: sorted, count: 3}, &journalSpool{sorted: sorted}
		wantWalk, wantBase, wantReplay := size, size, size
		if long {
			wantWalk, wantBase, wantReplay = 3*projectedWalkRow, 3*projectedBaseRow, 100
		}
		journal := wantReplay
		if got := writtenSpool(walk, nil, nil, 0); got != wantWalk {
			t.Errorf("long=%t walk %d, want %d", long, got, wantWalk)
		}
		if got := writtenSpool(walk, base, replay, journal); got != wantWalk+wantBase+wantReplay {
			t.Errorf("long=%t sum %d, want %d", long, got, wantWalk+wantBase+wantReplay)
		}
	}
}
