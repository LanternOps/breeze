package backup

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// killedRun ends a run the way a killed process does, at the first upload
// that kill picks. The next run finds the disk as it was at that moment.
func (s *seriesServer) killedRun(t *testing.T, limit int32, mode string, kill func(name string) bool) (*BackupJob, bool, error) {
	t.Helper()
	if s.restart != nil {
		s.restart()
		s.restart = nil
	}
	var mu sync.Mutex
	killed := false
	capture := s.crashImage(t, true)
	image := s.restart
	s.restart = nil
	s.onUpload = func(name string) error {
		mu.Lock()
		defer mu.Unlock()
		if killed || !kill(name) {
			return nil
		}
		killed = true
		if err := capture(); err != nil {
			t.Error(err)
		}
		return errTestSessionGone
	}
	j, err := s.run(t, limit, mode)
	s.onUpload = nil
	if killed {
		s.restart = image
	}
	return j, killed, err
}

// finishSeries dispatches parts until the series closes. A part that was
// killed is dispatched again under the same job.
func (s *seriesServer) finishSeries(t *testing.T, limit int32, kill func(name string) bool) (closed *Snapshot, last *BackupJob, kills int) {
	t.Helper()
	mode := ""
	for range 40 {
		j, killed, err := s.killedRun(t, limit, mode, kill)
		if killed {
			if err == nil {
				t.Fatal("a killed run reported success")
			}
			kills++
			mode = "resume"
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		part := s.promote(t, j)
		if part == nil {
			t.Fatalf("rejected part %d: %+v", s.next.Ordinal, j.SeedResult)
		}
		mode = ""
		if part.CoverageKind == selectionComplete {
			return part, j, kills
		}
		if j.SeedResult.StopReason == "inventory_exhausted" {
			s.next.SliceKind = "reconcile"
		}
	}
	t.Fatal("the series does not end")
	return nil, nil, 0
}

// changeCrashes edits what the last run left in the state folder.
func (s *seriesServer) changeCrashes(t *testing.T, change func(*seedCrashes) error) {
	t.Helper()
	dir, ok := resolveJournalDir(s.stage)
	if !ok {
		t.Fatal("no journal")
	}
	state, err := openSeedState(seedStateDir(dir, "cfg"), false)
	if err != nil {
		t.Fatal(err)
	}
	defer state.close()
	layout, release, err := lockInventoryLayout(state.config, s.next.LayoutFingerprint)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	defer func() { _ = layout.Close() }()
	c, err := openSeedCrashes(layout)
	if err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(change(c), c.close()); err != nil {
		t.Fatal(err)
	}
}

func partNames(s *Snapshot) []string {
	var names []string
	for _, f := range s.Files {
		names = append(names, filepath.Base(journalEntryKey(f)))
	}
	slices.Sort(names)
	return names
}

func TestSeedPutOffHealthyFile(t *testing.T) {
	for _, later := range []bool{false, true} {
		t.Run(fmt.Sprintf("later %v", later), func(t *testing.T) {
			s := newSeriesServer(t, 6)
			want := []string{"f000", "f001", "f002", "f003", "f004", "f005"}
			healthy := "f002"
			if later {
				series := s.next.SeriesID
				autoTrial(t, s)
				s.pendingPart(t, "part")
				s.next.AutoSlice, s.next.SeriesID = false, series
				healthy = "new-part-1"
				want = append(want, "new-part-0", "new-part-1", "new-part-2")
			}
			var order []string
			seen := 0
			closed, job, kills := s.finishSeries(t, 100, func(name string) bool {
				order = append(order, name)
				if name == healthy {
					seen++
				}
				// A forced stop from outside, twice at the same file.
				return name == healthy && seen <= 2
			})
			if kills != 2 || seen != 3 {
				t.Fatalf("%d stops, %d uploads of the file: %v", kills, seen, order)
			}
			if order[len(order)-1] != healthy {
				t.Errorf("not the last upload of the series: %v", order)
			}
			if got := partNames(closed); !slices.Equal(got, want) {
				t.Errorf("finished backup holds %v", got)
			}
			if job.Status != jobStatusCompleted || job.ErrorCount != 0 || job.Warning != "" || len(closed.Coverage.Outstanding) != 0 || closed.IncompleteFiles != 0 {
				t.Errorf("status %s, errors %d, warning %q, outstanding %+v", job.Status, job.ErrorCount, job.Warning, closed.Coverage.Outstanding)
			}
		})
	}
}

func TestSeedPutOffCrashingFile(t *testing.T) {
	for _, later := range []bool{false, true} {
		t.Run(fmt.Sprintf("later %v", later), func(t *testing.T) {
			s := newSeriesServer(t, 24)
			poison := "f002"
			if later {
				series := s.next.SeriesID
				autoTrial(t, s)
				s.pendingPart(t, "part")
				s.next.AutoSlice, s.next.SeriesID = false, series
				poison = "new-part-1"
			}
			var stored []int
			closed, job, kills := s.finishSeries(t, 100, func(name string) bool {
				if name == poison {
					stored = append(stored, len(s.store.files))
				}
				return name == poison
			})
			if kills != 3 {
				t.Fatalf("%d crashes", kills)
			}
			key := filepath.Join(s.root, poison)
			if got := closed.Coverage.Outstanding; len(got) != 1 || got[0] != (SeedOutstanding{Path: key, Reason: "set_aside_after_crashes"}) {
				t.Errorf("outstanding %+v", got)
			}
			if names := partNames(closed); slices.Contains(names, poison) || len(names) != 23+map[bool]int{true: 3}[later] {
				t.Errorf("finished backup holds %v", names)
			}
			// Everything else was stored before the last crash. Only the
			// closing manifest came after it.
			if extra := len(s.store.files) - stored[2]; extra != 1 {
				t.Errorf("%d objects stored after the last crash", extra)
			}
			if job.ErrorCount != 1 || !strings.Contains(job.Warning, key+" was left out: the backup was interrupted repeatedly while this file was being uploaded") {
				t.Errorf("errors %d, warning %q", job.ErrorCount, job.Warning)
			}
		})
	}
}

// The file arrives in the closing part, among others that changed.
func TestSeedPutOffInClosingPart(t *testing.T) {
	for _, crashes := range []int{2, 3} {
		t.Run(strconv.Itoa(crashes), func(t *testing.T) {
			s := newSeriesServer(t, 24)
			s.slice(t, 100, "", "inventory_exhausted")
			s.next.SliceKind = "reconcile"
			for _, name := range []string{"a", "g", "z"} {
				settledFile(t, s.root, name, "late")
			}
			var order []string
			seen := 0
			closed, _, kills := s.finishSeries(t, 100, func(name string) bool {
				order = append(order, name)
				if name == "a" {
					seen++
				}
				return name == "a" && seen <= crashes
			})
			if kills != crashes || order[len(order)-1] != "a" || slices.Contains(partNames(closed), "a") != (crashes == 2) ||
				!slices.Contains(partNames(closed), "z") || len(closed.Coverage.Outstanding) != crashes-2 {
				t.Fatalf("%d stops, order %v, outstanding %+v", kills, order, closed.Coverage.Outstanding)
			}
		})
	}
}

// Without anything else to store there is no part to publish and so no
// closing part to wait for. The last try comes at once.
func TestSeedPutOffOnlyFile(t *testing.T) {
	s := newSeriesServer(t, 1)
	seen := 0
	closed, _, kills := s.finishSeries(t, 100, func(string) bool { seen++; return seen <= 2 })
	if kills != 2 || !slices.Equal(partNames(closed), []string{"f000"}) {
		t.Fatalf("%d stops, %v", kills, partNames(closed))
	}

	s = newSeriesServer(t, 1)
	kills = 0
	for i := range 8 {
		j, killed, err := s.killedRun(t, 100, map[bool]string{true: "resume"}[i > 0], func(string) bool { return true })
		if killed {
			kills++
		} else if err != nil || j.Snapshot != nil || j.SeedResult.OutstandingFiles != 1 {
			t.Fatalf("run %d: %+v, %v", i, j, err)
		}
	}
	if kills != 3 {
		t.Fatalf("%d crashes", kills)
	}
}

// The file most likely to be in flight at a forced stop is one that takes
// hours. At the end of a part it needs more time than the part has left, also
// when other files changed again and were uploaded before it.
func TestSeedPutOffLargeFile(t *testing.T) {
	// The test file is small, only its upload takes long.
	defer setUploadTimeoutFloorForTest(24 * time.Hour)()
	synctest.Test(t, func(t *testing.T) {
		s := newSeriesServer(t, 3)
		s.slice(t, 100, "", "inventory_exhausted")
		s.next.SliceKind = "reconcile"
		settledFile(t, s.root, "large", strings.Repeat("l", 4096))
		s.changeCrashes(t, func(c *seedCrashes) error { return c.putOff(filepath.Join(s.root, "large")) })
		for part := range 3 {
			settledFile(t, s.root, fmt.Sprintf("changed-%d", part), "x")
			s.next.SliceMaxSeconds = 600
			j, err := s.run(t, 100, "timed")
			if err != nil {
				t.Fatal(err)
			}
			if len(j.SeedResult.Coverage.Outstanding) != 0 {
				t.Fatalf("part %d: %+v", part, j.SeedResult.Coverage.Outstanding)
			}
			closed := s.promote(t, j)
			if closed == nil {
				t.Fatalf("part %d: %+v", part, j.SeedResult)
			}
			// Nothing is left after it, so a part that took longer than its
			// share still closes the series. Files that change every day
			// would keep it open for ever.
			done := part == 1
			if stored := slices.Contains(partNames(closed), "large"); stored != done || (closed.CoverageKind == selectionComplete) != done {
				t.Fatalf("part %d: %s, stored %v, %+v", part, closed.CoverageKind, stored, j.SeedResult)
			}
			if done {
				if j.SeedResult.StopReason != "inventory_exhausted" || j.SeedResult.BytesRemaining != 0 || len(closed.Files) != 6 {
					t.Fatalf("%+v with %v", j.SeedResult, partNames(closed))
				}
				return
			}
		}
		t.Fatal("the series does not end")
	})
}

// What is left of a session after other files does not show that a file is too
// large for a whole one. Only a file that had the session to itself does.
func TestSeedPutOffSharedSession(t *testing.T) {
	now := time.Now()
	for _, shared := range []bool{false, true} {
		a := newSeedAdmission(&SeedBlock{SliceMaxSeconds: 600, ReserveSeconds: 7200}, nil, func() time.Time { return now })
		if shared {
			if why := a.admit(1); why != "" {
				t.Fatal(why)
			}
			now = now.Add(time.Minute)
		}
		a.beginAlone()
		if why := a.decide(1, false, true); why != "" || !a.dedicated {
			t.Fatalf("shared %v: %q, dedicated %v", shared, why, a.dedicated)
		}
		if a.fullSession == shared {
			t.Errorf("shared %v: full session %v", shared, a.fullSession)
		}
	}
}

// A closing part that stops early still reports the file as work to do.
func TestSeedPutOffRemaining(t *testing.T) {
	s := newSeriesServer(t, 3)
	s.slice(t, 100, "", "inventory_exhausted")
	s.next.SliceKind = "reconcile"
	settledFile(t, s.root, "a-put-off", "12345")
	settledFile(t, s.root, "b", "x")
	settledFile(t, s.root, "c", "yy")
	s.changeCrashes(t, func(c *seedCrashes) error { return c.putOff(filepath.Join(s.root, "a-put-off")) })
	j, err := s.run(t, 1, "")
	part := autoManifest(t, s, j, err)
	if part.CoverageKind != checkpointKind || j.SeedResult.BytesRemaining != 7 || !slices.Contains(partNames(part), "b") || slices.Contains(partNames(part), "a-put-off") {
		t.Fatalf("%s with %v, remaining %d", part.CoverageKind, partNames(part), j.SeedResult.BytesRemaining)
	}
}

// The server counts closing parts in which the work left does not shrink and
// stops the series after three. A file that is given up is no work any more.
func TestSeedPutOffTooLargeLeavesNoWork(t *testing.T) {
	defer setUploadTimeoutFloorForTest(24 * time.Hour)()
	synctest.Test(t, func(t *testing.T) {
		s := newSeriesServer(t, 3)
		s.slice(t, 100, "", "inventory_exhausted")
		s.next.SliceKind = "reconcile"
		large := settledFile(t, s.root, "large", strings.Repeat("l", 4096))
		s.changeCrashes(t, func(c *seedCrashes) error { return c.putOff(large) })
		// The first part measures the rate. Three whole windows follow.
		left, without := int64(-1), 0
		for range 6 {
			part := s.slice(t, 100, "timed", "")
			if part.CoverageKind == selectionComplete {
				if o := part.Coverage.Outstanding; len(o) != 1 || o[0].Reason != "too_large_for_session" {
					t.Fatalf("outstanding %+v", o)
				}
				return
			}
			if left >= 0 && s.remaining >= left {
				without++
			} else {
				without = 0
			}
			if left = s.remaining; without == 3 {
				t.Fatalf("the server stops the series with %d bytes left", left)
			}
			time.Sleep(24 * time.Hour)
		}
		t.Fatal("the series does not end")
	})
}

// A stored file starts from zero. It may change and be uploaded again before
// the series closes, and one more forced stop is then the first one.
func TestSeedPutOffForgottenOnceStored(t *testing.T) {
	s := newSeriesServer(t, 3)
	s.slice(t, 100, "", "inventory_exhausted")
	s.next.SliceKind = "reconcile"
	name := settledFile(t, s.root, "a", "late")
	s.changeCrashes(t, func(c *seedCrashes) error { return c.putOff(name) })
	// The closing part stores it, but its result is lost.
	if _, err := s.run(t, 100, ""); err != nil {
		t.Fatal(err)
	}
	s.changeCrashes(t, func(c *seedCrashes) error {
		item, err := c.lookup(name)
		if item.putOff() || item.Reason != "" {
			t.Errorf("record %+v", item)
		}
		return err
	})
}

// Several files at once stay within the memory and retry limits.
func TestSeedPutOffManyFiles(t *testing.T) {
	const files = 2*maxHeldUploads + 3
	s := newSeriesServer(t, files+1)
	s.slice(t, 1, "", "")
	s.changeCrashes(t, func(c *seedCrashes) error {
		for i := range files {
			if err := c.putOff(filepath.Join(s.root, fmt.Sprintf("f%03d", i+1))); err != nil {
				return err
			}
		}
		return nil
	})
	parts := s.next.Ordinal
	closed, job, _ := s.finishSeries(t, 10000, func(string) bool { return false })
	if len(closed.Files) != files+1 || len(closed.Coverage.Outstanding) != 0 || job.ErrorCount != 0 {
		t.Fatalf("%d files, outstanding %+v", len(closed.Files), closed.Coverage.Outstanding)
	}
	if used := s.next.Ordinal - parts; used > 5 {
		t.Fatalf("%d parts", used)
	}
}

// Records as v0.133.0 reads them: unknown fields are skipped, and a record
// that says nothing it knows counts as damage and drops the whole index.
type crashRecordV133 struct {
	Path                                      []byte
	Reason                                    string
	Previous                                  int64
	Ordinal, Failures, Windows, WindowOrdinal int
	LongestWindow                             time.Duration
}

func (r crashRecordV133) valid() bool {
	if len(r.Path) == 0 || r.Failures < 0 || r.Failures > 2 || r.Windows < 0 || r.Windows > 2 {
		return false
	}
	if r.Windows > 0 && r.LongestWindow <= 0 {
		return false
	}
	return r.Reason != "" || r.Failures > 0 || r.Windows > 0
}

func TestSeedPutOffStateFiles(t *testing.T) {
	open := func(t *testing.T, root *os.Root) *seedCrashes {
		t.Helper()
		c, err := openSeedCrashes(root)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	folder := func(t *testing.T) *os.Root {
		t.Helper()
		root, err := os.OpenRoot(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = root.Close() })
		return root
	}
	check := func(t *testing.T, c *seedCrashes, path, reason string, putOff bool) {
		t.Helper()
		if item, err := c.lookup(path); err != nil || item.Reason != reason || item.putOff() != putOff {
			t.Errorf("%s: %+v, %v", path, item, err)
		}
		if err := c.close(); err != nil {
			t.Fatal(err)
		}
	}
	for name, marker := range map[string]string{
		"list": `[{"Path":"YQ==","Repeated":true}]`, "single file": `{"Path":"YQ==","Repeated":true}`,
	} {
		t.Run("older marker, "+name, func(t *testing.T) {
			root := folder(t)
			// Twice: the process can end between the record and the removal.
			for range 2 {
				if err := root.WriteFile("flight", []byte(marker), 0600); err != nil {
					t.Fatal(err)
				}
				check(t, open(t, root), "a", "", true)
			}
		})
	}
	t.Run("older verdict", func(t *testing.T) {
		root := folder(t)
		c := open(t, root)
		if err := c.record("a", "set_aside_after_crashes"); err != nil {
			t.Fatal(err)
		}
		if err := c.close(); err != nil {
			t.Fatal(err)
		}
		check(t, open(t, root), "a", "set_aside_after_crashes", false)
	})
	t.Run("read by an older helper", func(t *testing.T) {
		for _, before := range []string{"", "unreadable"} {
			root := folder(t)
			c := open(t, root)
			if before != "" {
				if err := c.record("a", before); err != nil {
					t.Fatal(err)
				}
			}
			if err := errors.Join(c.putOff("a"), c.begin("a")); err != nil {
				t.Fatal(err)
			}
			raw, err := root.ReadFile("outstanding")
			if err != nil {
				t.Fatal(err)
			}
			head := c.heads[seedBucket([]byte("a"))]
			var old crashRecordV133
			if err := json.Unmarshal(raw[head-1+4:], &old); err != nil || !old.valid() || old.Reason != before {
				t.Errorf("record %s: %+v, %v", raw, old, err)
			}
			// No slice has an ordinal below one, so this failure adds to none.
			if before == "" && old.Ordinal != -1 {
				t.Errorf("counts as a failure of slice %d", old.Ordinal)
			}
			raw, err = root.ReadFile("flight")
			if err != nil {
				t.Fatal(err)
			}
			var flight []struct {
				Path     []byte
				Repeated bool
			}
			// It gives the file up after this crash, as it always did.
			if err := json.Unmarshal(raw, &flight); err != nil || len(flight) != 1 || !flight[0].Repeated {
				t.Errorf("marker %s: %v", raw, err)
			}
			if err := c.close(); err != nil {
				t.Fatal(err)
			}
			check(t, open(t, root), "a", "set_aside_after_crashes", false)
		}
	})
}

// Many files, forced stops at random uploads, files that always take the
// helper down, and small parts. The finished backup must hold the source.
// Set BREEZE_PUT_OFF_TRIALS to exercise a longer deterministic sequence.
func TestSeedPutOffRandom(t *testing.T) {
	trials, start := 200, time.Now()
	v := os.Getenv("BREEZE_PUT_OFF_TRIALS")
	if v != "" {
		var err error
		if trials, err = strconv.Atoi(v); err != nil {
			t.Fatal(err)
		}
	}
	for seed := range trials {
		if v == "" && time.Since(start) > 15*time.Second {
			t.Logf("%d series", seed)
			return
		}
		t.Run(strconv.Itoa(seed), func(t *testing.T) { putOffTrial(t, rand.New(rand.NewSource(int64(seed)))) })
	}
}

func putOffTrial(t *testing.T, rng *rand.Rand) {
	n := 1 + rng.Intn(24)
	s := newSeriesServer(t, n)
	if rng.Intn(2) == 0 {
		// A later backup: the same rules after the first part.
		series := s.next.SeriesID
		autoTrial(t, s)
		s.pendingPart(t, "part")
		s.next.AutoSlice, s.next.SeriesID = false, series
	}
	setUploadConcurrencyForTest(1 + rng.Intn(3))
	names := func() []string {
		entries, err := os.ReadDir(s.root)
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, e := range entries {
			out = append(out, e.Name())
		}
		return out
	}
	poison := map[string]bool{}
	for _, name := range names() {
		poison[name] = rng.Intn(12) == 0
	}
	stops, crashes := rng.Intn(12), map[string]int{}
	total := 0
	mode := ""
	budget := 40 + 8*len(names())
	for run := 0; ; run++ {
		if run > budget {
			t.Fatalf("no end after %d runs, crashes %v", run, crashes)
		}
		if mode == "" && rng.Intn(4) == 0 && s.next.SliceKind == "reconcile" && run < 20 {
			// Users keep working between the parts.
			name := fmt.Sprintf("late-%02d", run)
			settledFile(t, s.root, name, strings.Repeat("y", 1+rng.Intn(50)))
			poison[name] = rng.Intn(12) == 0
		}
		j, killed, err := s.killedRun(t, int32(1+rng.Intn(12)), mode, func(name string) bool {
			if !poison[name] && (stops == 0 || rng.Intn(6) != 0) {
				return false
			}
			if !poison[name] {
				stops--
			}
			crashes[name]++
			total++
			return true
		})
		if killed {
			mode = "resume"
			continue
		}
		if err != nil {
			t.Fatalf("run %d: %v", run, err)
		}
		mode = ""
		if j.Snapshot == nil {
			// Nothing but files that were given up is selected.
			if j.SeedResult.OutstandingFiles == int64(len(names())) {
				break
			}
			continue
		}
		part := s.promote(t, j)
		if part == nil {
			t.Fatalf("run %d: rejected part %+v", run, j.SeedResult)
		}
		if part.CoverageKind != selectionComplete {
			if j.SeedResult.StopReason == "inventory_exhausted" {
				s.next.SliceKind = "reconcile"
			}
			continue
		}
		left := map[string]bool{}
		for _, o := range part.Coverage.Outstanding {
			name := filepath.Base(o.Path)
			left[name] = true
			// The first of the three may have been the crash of a neighbour.
			if o.Reason != "set_aside_after_crashes" || crashes[name] < 2 {
				t.Errorf("%s left out (%s) after %d crashes", name, o.Reason, crashes[name])
			}
			if !strings.Contains(j.Warning, o.Path) && len(part.Coverage.Outstanding) <= maxUploadFailureDetails {
				t.Errorf("%s is not named: %s", name, j.Warning)
			}
		}
		held := map[string]SnapshotFile{}
		for _, f := range part.Files {
			held[filepath.Base(journalEntryKey(f))] = f
		}
		for _, name := range names() {
			content, err := os.ReadFile(filepath.Join(s.root, name))
			if err != nil {
				t.Fatal(err)
			}
			f, ok := held[name]
			if ok == left[name] || ok && string(s.store.files[f.BackupPath]) != string(content) {
				t.Errorf("%s: in the backup %v, left out %v", name, ok, left[name])
			}
			if poison[name] && ok && crashes[name] > 0 {
				t.Errorf("%s was stored although every upload crashes", name)
			}
		}
		if len(held)+len(left) != len(names()) {
			t.Errorf("%d entries and %d left out for %d files", len(held), len(left), len(names()))
		}
		break
	}
	if t.Failed() {
		t.Logf("%d crashes: %v, poison %v", total, crashes, poison)
	}
}
