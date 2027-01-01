package backup

import (
	"context"
	"errors"
	"fmt"
	"hash/crc32"
	"math/rand"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// nights runs one closing part per night until the series closes, with a large
// file that two forced stops have put off. An upload takes a second per byte.
// It fails where the server would stop the series for making no progress.
type nights struct {
	*seriesServer
	series         *string // of a later backup, whose first part has none yet
	large          string
	windows, churn []time.Duration // per night, repeated. Churn is upload time of other files that change
	// kill ends the process so long after the start of an upload.
	kill func(name string) (after time.Duration, yes bool)
	// stop asks for a clean end so long after the start of an upload.
	stop func(name string) (after time.Duration, yes bool)
	// cut stops the service so long after the start of an upload. The part ends
	// without a result and is sent again the next night.
	cut func(name string) (after time.Duration, yes bool)
	// before runs at the start of a night.
	before func(night int)
	slow   []int // the nights in which every upload takes twice as long

	night, kills, cuts int
	uploads            [][]string // per night, in the order they started
	storedOn           int
	left               []int64  // work left after each night
	atKill             []string // names in the store when the process ended
}

func newNights(t *testing.T, large string, takes time.Duration, windows, churn []time.Duration) *nights {
	t.Helper()
	t.Cleanup(setUploadTimeoutFloorForTest(24 * time.Hour))
	s := newSeriesServer(t, 3)
	s.slice(t, 100, "", "inventory_exhausted")
	s.next.SliceKind = "reconcile"
	path := settledFile(t, s.root, large, strings.Repeat("l", int(takes/time.Second)))
	s.changeCrashes(t, func(c *seedCrashes) error { return c.putOff(path) })
	return &nights{seriesServer: s, large: large, windows: windows, churn: churn}
}

func minutes(list ...int) []time.Duration {
	var out []time.Duration
	for _, m := range list {
		out = append(out, time.Duration(m)*time.Minute)
	}
	return out
}

func (n *nights) pick(list []time.Duration) time.Duration {
	if len(list) == 0 {
		return 0
	}
	return list[(n.night-1)%len(list)]
}

func (n *nights) upload(ctx context.Context, name string) error {
	info, err := os.Stat(filepath.Join(n.root, name))
	if err != nil {
		return err
	}
	takes := time.Duration(info.Size()) * time.Second
	if slices.Contains(n.slow, n.night) {
		takes *= 2
	}
	select {
	case <-time.After(takes):
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (n *nights) runNight(t *testing.T) (*Snapshot, *BackupJob) {
	t.Helper()
	n.night++
	n.uploads = append(n.uploads, nil)
	for i := range 10 {
		if size := int(n.pick(n.churn)/time.Second) / 10; size > 0 {
			settledFile(t, n.root, fmt.Sprintf("m-%d", i), fmt.Sprintf("%02d%s", n.night, strings.Repeat("m", size-2)))
		}
	}
	if n.before != nil {
		n.before(n.night)
	}
	n.stoppable = n.stop != nil
	closes := time.Now().Add(n.pick(n.windows))
	mode, cuts := "", n.cuts
	if cuts > 0 {
		mode = "resume"
	}
	for {
		if n.restart != nil {
			n.restart()
		}
		capture := n.crashImage(t, true)
		image, killed := n.restart, false
		n.restart = nil
		// One upload at a time, see newSeriesServer.
		n.onUpload = func(ctx context.Context, name string) error {
			if killed {
				return errTestSessionGone
			}
			n.uploads[n.night-1] = append(n.uploads[n.night-1], name)
			if n.stop != nil {
				if after, yes := n.stop(name); yes {
					select {
					case <-time.After(after + time.Second/2):
						n.requestStop()
						<-ctx.Done()
					case <-ctx.Done():
					}
					return ctx.Err()
				}
			}
			if n.cut != nil {
				if after, yes := n.cut(name); yes {
					select {
					case <-time.After(after + time.Second/2):
						n.cuts++
						n.cutOff()
						<-ctx.Done()
					case <-ctx.Done():
					}
					return ctx.Err()
				}
			}
			if n.kill == nil {
				return n.upload(ctx, name)
			}
			after, yes := n.kill(name)
			if !yes {
				return n.upload(ctx, name)
			}
			select {
			case <-time.After(after + time.Second/2): // never just as a window closes
			case <-ctx.Done():
				return ctx.Err()
			}
			killed = true
			n.atKill = nil
			n.store.mu.Lock() // the lease is written beside the uploads
			for key := range n.store.files {
				n.atKill = append(n.atKill, strings.TrimSuffix(filepath.Base(key), ".gz"))
			}
			n.store.mu.Unlock()
			if err := capture(); err != nil {
				t.Error(err)
			}
			return errTestSessionGone
		}
		n.next.WindowClosesAt = &closes
		n.next.SliceMaxSeconds = max(1, min(28800, int(time.Until(closes)/time.Second)))
		j, err := n.run(t, 100000, mode)
		n.onUpload = nil
		if killed {
			if err == nil {
				t.Fatal("a killed run reported success")
			}
			n.kills++
			n.restart, mode = image, "resume"
			continue
		}
		if n.cuts > cuts {
			if !errors.Is(err, errBackupStopped) || j.Snapshot != nil {
				t.Fatalf("night %d: a part that was cut off ended with %+v, %v", n.night, j, err)
			}
			return nil, j
		}
		if err != nil {
			t.Fatalf("night %d: %v", n.night, err)
		}
		if j.SeedResult.Fit {
			// A later backup that needs no parts after all.
			part := autoManifest(t, n.seriesServer, j, err)
			part.CoverageKind, part.Coverage = selectionComplete, &SeedCoverage{}
			return part, j
		}
		part := n.promote(t, j)
		if part == nil {
			t.Fatalf("night %d: rejected %+v", n.night, j.SeedResult)
		}
		if n.storedOn == 0 && slices.Contains(partNames(part), n.large) {
			n.storedOn = n.night
		}
		n.left = append(n.left, n.remaining)
		if n.next.AutoSlice {
			n.next.AutoSlice, n.next.SeriesID = false, n.series
		}
		if part.CoverageKind != selectionComplete && n.withoutLess >= 3 {
			t.Fatalf("night %d: the server stops the series with %d bytes left. Windows %v, churn %v, left %v. Uploads: %v", n.night, n.remaining, n.windows, n.churn, n.left, n.uploads)
		}
		return part, j
	}
}

func (n *nights) finish(t *testing.T) (*Snapshot, *BackupJob) {
	t.Helper()
	for n.night < 30 {
		start := time.Now()
		part, j := n.runNight(t)
		if part != nil && part.CoverageKind == selectionComplete {
			n.compare(t, part)
			return part, j
		}
		// A part that begins within a week of its journal and ends after it
		// cannot be published. It fails once and starts afresh. No night here
		// is one of those.
		time.Sleep(time.Until(start.Add(24*time.Hour + time.Minute)))
	}
	t.Fatalf("the series does not end. Uploads: %v", n.uploads)
	return nil, nil
}

// compare checks the finished backup against the source, and that other files
// were never behind the large one on two nights in a row.
func (n *nights) compare(t *testing.T, closed *Snapshot) {
	t.Helper()
	left := map[string]bool{}
	for _, o := range closed.Coverage.Outstanding {
		left[filepath.Base(o.Path)] = true
	}
	held := map[string]SnapshotFile{}
	for _, f := range closed.Files {
		held[filepath.Base(journalEntryKey(f))] = f
	}
	entries, err := os.ReadDir(n.root)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		content, err := os.ReadFile(filepath.Join(n.root, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		f, ok := held[e.Name()]
		if ok == left[e.Name()] || ok && string(n.store.files[f.BackupPath]) != string(content) {
			t.Errorf("%s: in the backup %v, left out %v. Uploads: %v", e.Name(), ok, left[e.Name()], n.uploads)
		}
		if left[e.Name()] && !strings.Contains(e.Name(), "large") {
			t.Errorf("%s left out: %+v", e.Name(), closed.Coverage.Outstanding)
		}
	}
	if len(held)+len(left) != len(entries) {
		t.Errorf("%d entries and %d left out for %d files", len(held), len(left), len(entries))
	}
	front := func(names []string) bool { return len(names) > 0 && names[0] == n.large }
	for i := 1; i < len(n.uploads); i++ {
		if len(n.churn) > 0 && !slices.Contains(n.churn, 0) && front(n.uploads[i]) && front(n.uploads[i-1]) {
			t.Errorf("other files waited on nights %d and %d. Uploads: %v", i, i+1, n.uploads)
		}
	}
}

// oneOf keeps the tables fast. A named case takes one of the two variants, a
// test without cases both. With BREEZE_PUT_OFF_TRIALS every case takes both.
func oneOf[T any](name string, variants [2]T) []T {
	if name == "" || os.Getenv("BREEZE_PUT_OFF_TRIALS") != "" {
		return variants[:]
	}
	i := crc32.ChecksumIEEE([]byte(name)) % 2
	return variants[i : i+1]
}

func eachPlace(t *testing.T, name string, test func(t *testing.T, large string)) {
	// Before and after all other files in the order of the walk.
	for _, large := range oneOf(name, [2]string{"a-large", "z-large"}) {
		t.Run(name+"/"+large, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) { test(t, large) })
		})
	}
}

// Whatever else changes, a file that fits a window gets one to itself.
func TestSeedPutOffFitsWindow(t *testing.T) {
	for _, tc := range []struct {
		name           string
		takes          int
		windows, churn []int
		night          int // it is stored by then
	}{
		{"other files leave too little", 60, []int{90}, []int{40}, 2},
		{"nothing else changes", 60, []int{90}, nil, 1},
		{"nearly the whole window", 85, []int{90}, []int{10}, 2},
		{"every second window is short", 60, []int{90, 50}, []int{40}, 3},
		{"a short window first", 60, []int{50, 90}, []int{40}, 2},
		{"two short windows in between", 60, []int{90, 50, 45, 90}, []int{40}, 4},
		{"windows grow", 60, []int{45, 55, 90}, []int{40}, 6},
		{"windows grow and nothing else changes", 60, []int{20, 40, 90}, nil, 3},
	} {
		eachPlace(t, tc.name, func(t *testing.T, large string) {
			n := newNights(t, large, minutes(tc.takes)[0], minutes(tc.windows...), minutes(tc.churn...))
			closed, job := n.finish(t)
			if len(closed.Coverage.Outstanding) != 0 || job.ErrorCount != 0 || n.storedOn == 0 || n.storedOn > tc.night {
				t.Fatalf("stored on night %d, left out %+v. Uploads: %v", n.storedOn, closed.Coverage.Outstanding, n.uploads)
			}
		})
	}
}

// A file that fits no window is named with that reason, before the server
// takes the series for one that makes no progress.
func TestSeedPutOffTooLarge(t *testing.T) {
	for _, tc := range []struct {
		name           string
		windows, churn []int
		whole          int // windows it had to itself, 0 for any number
	}{
		{"same windows", []int{90}, nil, 3},
		{"same windows, others change", []int{90}, []int{40}, 3},
		{"same windows, others change little", []int{90}, []int{10}, 3},
		{"quiet nights in between", []int{90}, []int{40, 0}, 0},
		{"quiet nights after the first", []int{90}, []int{40, 0, 0, 0}, 3},
		{"the rest of the window grows", []int{54, 64, 74, 84, 94}, []int{40}, 0},
		{"fewer changes every night", []int{90}, []int{77, 67, 57, 40, 20, 10}, 3},
		{"windows grow by half", []int{10, 16, 25, 40, 62, 95}, nil, 0},
		{"windows grow, others change", []int{20, 32, 50, 77, 95}, []int{10}, 0},
		{"windows shrink", []int{90, 60, 40, 30, 20}, []int{10}, 0},
		{"windows go up and down", []int{90, 30, 60, 90, 20}, []int{15, 0, 10}, 0},
	} {
		eachPlace(t, tc.name, func(t *testing.T, large string) {
			n := newNights(t, large, 100*time.Minute, minutes(tc.windows...), minutes(tc.churn...))
			closed, job := n.finish(t)
			key := filepath.Join(n.root, large)
			if o := closed.Coverage.Outstanding; len(o) != 1 || o[0] != (SeedOutstanding{Path: key, Reason: "too_large_for_session"}) {
				t.Fatalf("outstanding %+v", o)
			}
			whole := 0
			for _, names := range n.uploads {
				if len(names) > 0 && names[0] == large {
					whole++
				}
			}
			if tc.whole > 0 && whole != tc.whole {
				t.Errorf("%d windows to itself. Uploads: %v", whole, n.uploads)
			}
			if !strings.Contains(job.Warning, key+" was left out: it takes longer to upload than one run allows") {
				t.Errorf("warning %q", job.Warning)
			}
		})
	}
}

// In the last part before the server would stop, giving the file up must count
// as progress. It does not go first if more than its own size would wait then.
func TestSeedPutOffLastChance(t *testing.T) {
	eachPlace(t, "", func(t *testing.T, large string) {
		n := newNights(t, large, time.Hour, minutes(90, 50, 50, 120, 90), minutes(40, 40, 40, 65, 20))
		closed, _ := n.finish(t)
		if o := closed.Coverage.Outstanding; len(o) != 1 || o[0].Reason != "too_large_for_session" || n.night != 5 {
			t.Fatalf("night %d, outstanding %+v. Uploads: %v", n.night, o, n.uploads)
		}
	})
}

// One file that never fits does not use up the turns of another one.
func TestSeedPutOffTakesTurns(t *testing.T) {
	eachPlace(t, "", func(t *testing.T, large string) {
		n := newNights(t, large, 100*time.Minute, minutes(50, 60, 90), minutes(10))
		fits := settledFile(t, n.root, "f-fits", strings.Repeat("l", 3600))
		n.changeCrashes(t, func(c *seedCrashes) error { return c.putOff(fits) })
		var part *Snapshot
		for n.night < 3 {
			start := time.Now()
			part, _ = n.runNight(t)
			time.Sleep(time.Until(start.Add(24 * time.Hour)))
		}
		if !slices.Contains(partNames(part), "f-fits") {
			t.Fatalf("not stored on night 3. Uploads: %v", n.uploads)
		}
		n.finish(t)
	})
}

// A part that ends after its count was saved runs again under its number.
func TestSeedProgressCountsPartOnce(t *testing.T) {
	saved := &seedProgress{Ordinal: 3, Left: 10, Stuck: 2, PriorLeft: 20, PriorStuck: 1}
	for ordinal, want := range map[int][2]int64{2: {-1, 0}, 3: {20, 1}, 4: {10, 2}} {
		if left, stuck := saved.before(ordinal); left != want[0] || int64(stuck) != want[1] {
			t.Errorf("before part %d: %d, %d", ordinal, left, stuck)
		}
	}
	if left, stuck := (*seedProgress)(nil).before(3); left != -1 || stuck != 0 {
		t.Errorf("without a record: %d, %d", left, stuck)
	}
}

// A part whose scan was cut off knows nothing about its window.
func TestSeedProgressKeepsLongestWindow(t *testing.T) {
	n := newNights(t, "large", time.Hour, minutes(90), minutes(40))
	n.changeCrashes(t, func(c *seedCrashes) error {
		c.progress = &seedProgress{Ordinal: 1, Left: 1 << 20, Longest: time.Hour}
		return c.saveRate(1)
	})
	expired := time.Now().Add(-time.Second)
	n.next.WindowClosesAt = &expired
	if j, err := n.run(t, 10, ""); err != nil || j.Snapshot == nil || j.Snapshot.CoverageKind != checkpointKind {
		t.Fatalf("%+v, %v", j, err)
	}
	n.changeCrashes(t, func(c *seedCrashes) error {
		if c.progress.Ordinal != 2 || c.progress.longest() != time.Hour {
			t.Errorf("saved %+v", c.progress)
		}
		return nil
	})
}

// A file that was given up is no work that is left, also if the part ends
// before the walk reaches it again.
func TestSeedPutOffGivenUpBehindPending(t *testing.T) {
	eachPlace(t, "", func(t *testing.T, large string) {
		n := newNights(t, large, 100*time.Minute, minutes(90, 50, 50, 90), minutes(40))
		n.kill = func(name string) (time.Duration, bool) { return 85 * time.Minute, name == large }
		closed, _ := n.finish(t)
		if o := closed.Coverage.Outstanding; n.kills != 1 || len(o) != 1 || o[0].Reason != "set_aside_after_crashes" || n.left[3] >= n.left[2] {
			t.Fatalf("%d crashes, left %v, outstanding %+v. Uploads: %v", n.kills, n.left, o, n.uploads)
		}
	})
}

func (n *nights) resize(t *testing.T, takes time.Duration) {
	settledFile(t, n.root, n.large, strings.Repeat("l", int(takes/time.Second)))
}

// How long a file takes depends on its size. One that has become smaller is
// tried again in windows in which the larger one failed.
func TestSeedPutOffBecomesSmaller(t *testing.T) {
	for _, tc := range []struct {
		name           string
		windows, churn []int
	}{
		{"after a rest", []int{110, 60, 60, 60, 60, 60, 60, 60}, []int{40}},
		{"after a whole window", []int{65, 60, 60, 60, 60, 60, 60, 60}, nil},
		{"after a whole longer window", []int{110, 60, 60, 60, 60, 60, 60, 60}, nil},
	} {
		eachPlace(t, tc.name, func(t *testing.T, large string) {
			n := newNights(t, large, 2*time.Hour, minutes(tc.windows...), minutes(tc.churn...))
			n.before = func(night int) {
				if night == 2 {
					n.resize(t, 10*time.Minute)
				}
			}
			closed, _ := n.finish(t)
			if len(closed.Coverage.Outstanding) != 0 || n.storedOn != 2 {
				t.Fatalf("stored on night %d, left out %+v. Uploads: %v", n.storedOn, closed.Coverage.Outstanding, n.uploads)
			}
		})
	}
}

// A file that never fits does not keep the series open by changing its size.
// To the server every night with less to do is progress.
func TestSeedPutOffChangesEveryNight(t *testing.T) {
	for _, tc := range []struct {
		name           string
		windows, churn []int
		takes          func(night int) time.Duration
	}{
		{"up and down", []int{90, 50, 50, 50, 50, 50, 50, 50}, []int{40}, func(night int) time.Duration {
			return 100*time.Minute - time.Duration(night%2)*time.Minute
		}},
		// After the first night no part is long enough to try it again. It
		// never becomes smaller than it was then.
		{"up and down, one long window", []int{90, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50}, []int{40}, func(night int) time.Duration {
			if night == 1 {
				return 100 * time.Minute
			}
			return 102*time.Minute - time.Duration(night%2)*time.Minute
		}},
		{"far up and down", []int{30}, []int{10}, func(night int) time.Duration {
			return []time.Duration{40, 120}[night%2] * time.Minute
		}},
		{"a little less", []int{90}, []int{40}, func(night int) time.Duration {
			return 100*time.Minute - time.Duration(night)*time.Second
		}},
		{"a little less in short windows", []int{90, 50, 50, 50, 50, 50, 50, 50}, []int{40}, func(night int) time.Duration {
			return 100*time.Minute - time.Duration(night)*time.Second
		}},
		{"a little more", []int{90}, []int{40}, func(night int) time.Duration {
			return 100*time.Minute + time.Duration(night)*time.Minute
		}},
	} {
		eachPlace(t, tc.name, func(t *testing.T, large string) {
			n := newNights(t, large, 100*time.Minute, minutes(tc.windows...), minutes(tc.churn...))
			n.before = func(night int) { n.resize(t, tc.takes(night)) }
			closed, job := n.finish(t)
			if o := closed.Coverage.Outstanding; len(o) != 1 || o[0].Reason != "too_large_for_session" || n.night > 12 {
				t.Fatalf("night %d, outstanding %+v. Uploads: %v", n.night, o, n.uploads)
			}
			if !strings.Contains(job.Warning, "was left out: it takes longer to upload than one run allows") {
				t.Errorf("warning %q", job.Warning)
			}
		})
	}
}

// A planned restart, an update or a stop by hand ends the try every night. The
// file is named as interrupted, and the series goes on without it.
func TestSeedPutOffStoppedEveryNight(t *testing.T) {
	for _, tc := range []struct {
		name   string
		nights int // at most
		churn  []int
		after  func(night int) time.Duration
	}{
		{"after half an hour", 7, []int{40, 20}, func(int) time.Duration { return 30 * time.Minute }},
		{"after half an hour, nothing else changes", 4, nil, func(int) time.Duration { return 30 * time.Minute }},
		{"after seconds", 7, []int{40, 20}, func(int) time.Duration { return 5 * time.Second }},
		{"later and earlier", 12, []int{40, 20}, func(night int) time.Duration {
			return []time.Duration{5 * time.Second, 20 * time.Minute, time.Minute}[night%3]
		}},
		{"later every night", 12, []int{40, 20}, func(night int) time.Duration { return time.Duration(night) * 4 * time.Minute }},
	} {
		eachPlace(t, tc.name, func(t *testing.T, large string) {
			n := newNights(t, large, time.Hour, minutes(90), minutes(tc.churn...))
			n.stop = func(name string) (time.Duration, bool) { return tc.after(n.night), name == large }
			closed, job := n.finish(t)
			if o := closed.Coverage.Outstanding; len(o) != 1 || o[0].Reason != "set_aside_after_crashes" || n.night > tc.nights {
				t.Fatalf("night %d, outstanding %+v. Uploads: %v", n.night, o, n.uploads)
			}
			if !strings.Contains(job.Warning, "was interrupted repeatedly while this file was being uploaded") {
				t.Errorf("warning %q", job.Warning)
			}
		})
	}
}

// The same for a stop of the service itself. No part is published then, so the
// server sends the same one again, and the helper alone knows of the tries.
func TestSeedPutOffCutOffEveryNight(t *testing.T) {
	for _, tc := range []struct {
		name  string
		most  int // tries
		churn []int
		after func(night int) time.Duration
	}{
		{"after half an hour", 6, []int{40, 20}, func(int) time.Duration { return 30 * time.Minute }},
		{"after half an hour, nothing else changes", 3, nil, func(int) time.Duration { return 30 * time.Minute }},
		{"after about a minute", 10, nil, func(night int) time.Duration {
			return []time.Duration{69, 75, 60}[night%3] * time.Second
		}},
		{"after seconds", 6, []int{40, 20}, func(int) time.Duration { return 5 * time.Second }},
		{"later and earlier", 10, []int{40, 20}, func(night int) time.Duration {
			return []time.Duration{5 * time.Second, 20 * time.Minute, time.Minute}[night%3]
		}},
		{"earlier every night", 10, nil, func(night int) time.Duration { return time.Duration(50-4*night) * time.Minute }},
		{"later every night", 10, []int{40, 20}, func(night int) time.Duration { return time.Duration(night) * 4 * time.Minute }},
	} {
		eachPlace(t, tc.name, func(t *testing.T, large string) {
			n := newNights(t, large, time.Hour, minutes(90), minutes(tc.churn...))
			n.cut = func(name string) (time.Duration, bool) { return tc.after(n.night), name == large }
			closed, job := n.finish(t)
			t.Logf("%d tries, %d nights", n.cuts, n.night)
			if o := closed.Coverage.Outstanding; len(o) != 1 || o[0].Reason != "set_aside_after_crashes" || n.cuts > tc.most || n.night > n.cuts+2 {
				t.Fatalf("%d tries in %d nights, outstanding %+v. Uploads: %v", n.cuts, n.night, o, n.uploads)
			}
			if !strings.Contains(job.Warning, "was interrupted repeatedly while this file was being uploaded") {
				t.Errorf("warning %q", job.Warning)
			}
		})
	}
}

// A planned restart asks for a stop first, and then does not wait until the part
// is published. The try was the same one, and the part runs again as well.
func TestSeedPutOffRestartWhilePublishing(t *testing.T) {
	eachPlace(t, "", func(t *testing.T, large string) {
		n := newNights(t, large, time.Hour, minutes(90), nil)
		tried := false
		n.stop = func(name string) (time.Duration, bool) {
			tried = tried || name == large
			// Never as long as before, so that no try counts as a whole window.
			return max(1, time.Duration(50-4*n.night)) * time.Minute, name == large
		}
		n.onPublish = func() {
			if tried {
				tried = false
				n.cuts++
				n.cutOff()
			}
		}
		closed, job := n.finish(t)
		if o := closed.Coverage.Outstanding; len(o) != 1 || o[0].Reason != "set_aside_after_crashes" || n.cuts > 10 || n.night > 11 {
			t.Fatalf("%d tries in %d nights, outstanding %+v. Uploads: %v", n.cuts, n.night, o, n.uploads)
		}
		if !strings.Contains(job.Warning, "was interrupted repeatedly while this file was being uploaded") {
			t.Errorf("warning %q", job.Warning)
		}
	})
}

// One stop of the service, or several early ones, cost a healthy file nothing.
func TestSeedPutOffCutOffThenStored(t *testing.T) {
	for _, cuts := range []int{1, 2, 5} {
		eachPlace(t, fmt.Sprintf("%d stops", cuts), func(t *testing.T, large string) {
			n := newNights(t, large, time.Hour, minutes(90), minutes(10))
			n.cut = func(name string) (time.Duration, bool) {
				return time.Duration(50>>n.night) * time.Minute, name == large && n.cuts < cuts
			}
			closed, _ := n.finish(t)
			if n.cuts != cuts || len(closed.Coverage.Outstanding) != 0 || n.storedOn != cuts+1 {
				t.Fatalf("%d stops, stored on night %d, left out %+v. Uploads: %v", n.cuts, n.storedOn, closed.Coverage.Outstanding, n.uploads)
			}
		})
	}
}

// A stop is no crash and does not hide one: the abnormal end after it is the
// third, and the last.
func TestSeedPutOffCutOffThenCrash(t *testing.T) {
	eachPlace(t, "", func(t *testing.T, large string) {
		n := newNights(t, large, time.Hour, minutes(90), nil)
		record := func() (item outstandingRecord) {
			n.changeCrashes(t, func(c *seedCrashes) (err error) {
				item, err = c.lookup(filepath.Join(n.root, large))
				return err
			})
			return item
		}
		n.cut = func(name string) (time.Duration, bool) { return time.Minute, name == large && n.cuts == 0 }
		n.kill = func(name string) (time.Duration, bool) { return time.Minute, name == large }
		n.runNight(t)
		if got := record(); n.kills != 0 || got.Crashes != 2 || got.Stops != 1 || got.Turns != 1 || got.Windows != 1 || !got.putOff() {
			t.Fatalf("after the stop: %+v", got)
		}
		closed, _ := n.finish(t)
		if o := closed.Coverage.Outstanding; n.kills != 1 || n.cuts != 1 || len(o) != 1 || o[0].Reason != "set_aside_after_crashes" {
			t.Fatalf("%d stops and %d crashes, outstanding %+v", n.cuts, n.kills, o)
		}
	})
}

func TestSeedPutOffTimeForSize(t *testing.T) {
	r := outstandingRecord{LongestWindow: time.Hour, Size: 1000}
	for size, want := range map[int64]time.Duration{0: 0, 100: 6 * time.Minute, 1000: time.Hour, 2000: time.Hour, 1 << 60: time.Hour} {
		if got := r.at(size); got.LongestWindow != want || got.Size != min(size, r.Size) {
			t.Errorf("%d bytes: %+v, want %v", size, got, want)
		}
	}
	// Records of earlier versions have no size.
	if got := (outstandingRecord{LongestWindow: time.Hour}).at(5); got.LongestWindow != time.Hour {
		t.Errorf("without a size: %+v", got)
	}
}

// One early stop says nothing about the file, whatever it has behind it.
func TestSeedPutOffStoppedOnce(t *testing.T) {
	for _, windows := range []int{0, 1, 2} {
		eachPlace(t, fmt.Sprintf("after %d whole windows", windows), func(t *testing.T, large string) {
			n := newNights(t, large, 85*time.Minute, minutes(90), minutes(10))
			if windows > 0 {
				// Slower nights than the ones to come.
				n.changeCrashes(t, func(c *seedCrashes) error {
					item, err := c.lookup(filepath.Join(n.root, large))
					if err != nil {
						return err
					}
					item.Path, item.Windows, item.LongestWindow = []byte(filepath.Join(n.root, large)), windows, 90*time.Minute
					c.deferred = string(item.Path)
					if err := c.appendRecord(item); err != nil {
						return err
					}
					return c.saveRate(1)
				})
			}
			stopped := false
			n.stop = func(name string) (time.Duration, bool) {
				if name != large || stopped {
					return 0, false
				}
				stopped = true
				return 5 * time.Second, true
			}
			closed, _ := n.finish(t)
			if !stopped || len(closed.Coverage.Outstanding) != 0 || n.storedOn == 0 || n.storedOn > 3 {
				t.Fatalf("stored on night %d, left out %+v. Uploads: %v", n.storedOn, closed.Coverage.Outstanding, n.uploads)
			}
		})
	}
}

// fewer is what other files need every night: more than a window of 90 minutes
// holds, but always a little less, so the server sees progress.
func fewer(before, nights, after int) (churn []int) {
	for i := range nights {
		churn = append(churn, 112-2*i)
	}
	return append(append([]int{before}, churn...), after, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
}

// Two interruptions are never enough to leave a file out, also not one that
// once ran out of time, was stored, and changed much later.
func TestSeedPutOffLongAfterCutOff(t *testing.T) {
	for _, nights := range []int{3, 12} {
		eachTurn(t, fmt.Sprintf("%d nights later", nights), func(t *testing.T, later bool) {
			n := newTurns(t, later, map[string]time.Duration{"a-large": time.Hour}, minutes(90), minutes(fewer(40, nights, 10)...))
			// The first cut only shows how slow the upload is.
			n.large, n.slow = "a-large", []int{1, 2}
			changes := nights + 2
			n.before = func(night int) {
				if night == changes {
					n.resize(t, 61*time.Minute)
				}
			}
			n.kill = func(name string) (time.Duration, bool) {
				return time.Minute, name == n.large && n.night >= changes && n.kills < 2
			}
			closed, _ := n.finish(t)
			if n.kills != 2 || n.storedOn == 0 || n.storedOn >= changes || len(closed.Coverage.Outstanding) != 0 {
				t.Fatalf("%d interruptions, first stored on night %d, left out %+v. Uploads: %v", n.kills, n.storedOn, closed.Coverage.Outstanding, n.uploads)
			}
		})
	}
}

// Once it is stored, the windows it had failed in say nothing any more. Longer
// ones were seen, but none is needed.
func TestSeedPutOffForgetsSlowNights(t *testing.T) {
	eachTurn(t, "", func(t *testing.T, later bool) {
		n := newTurns(t, later, map[string]time.Duration{"a-large": 85 * time.Minute}, minutes(130, 90, 90, 90, 90, 90, 90, 90, 90, 90), minutes(40, 40, 40, 38, 36, 0, 0, 0, 0, 0))
		n.large, n.slow = "a-large", []int{1, 2}
		n.before = func(night int) {
			if night == 4 {
				n.resize(t, 85*time.Minute+time.Second)
			}
		}
		n.kill = func(name string) (time.Duration, bool) {
			return time.Second, name == n.large && n.night >= 4 && n.kills < 2
		}
		closed, _ := n.finish(t)
		if n.kills != 2 || n.storedOn != 3 || len(closed.Coverage.Outstanding) != 0 {
			t.Fatalf("%d interruptions, first stored on night %d, left out %+v. Uploads: %v", n.kills, n.storedOn, closed.Coverage.Outstanding, n.uploads)
		}
	})
}

// To wait while other files fill the windows costs a file none of its tries.
func TestSeedPutOffWaitsForOthers(t *testing.T) {
	for _, lost := range []string{"a clean stop", "a slow night", "a clean stop, one more later"} {
		eachPlace(t, lost, func(t *testing.T, large string) {
			churn := append([]int{40}, fewer(10, 12, 10)...)
			n := newNights(t, large, time.Hour, minutes(90), minutes(churn...))
			again := lost == "a clean stop, one more later"
			if lost == "a slow night" {
				n.slow = []int{2}
			} else {
				n.stop = func(name string) (time.Duration, bool) {
					if name == large && n.night > 2 && again {
						again = false
						return 5 * time.Second, true
					}
					return 5 * time.Minute, name == large && n.night == 2
				}
			}
			closed, _ := n.finish(t)
			if len(n.uploads) < 2 || len(n.uploads[1]) == 0 || n.uploads[1][0] != large {
				t.Fatalf("it had no window on night 2. Uploads: %v", n.uploads)
			}
			if again || len(closed.Coverage.Outstanding) != 0 {
				t.Fatalf("left out %+v on night %d. Uploads: %v", closed.Coverage.Outstanding, n.night, n.uploads)
			}
		})
	}
}

// A part in which the others leave too little time is no turn if the whole
// part would have been long enough.
func TestSeedPutOffTooLittleLeft(t *testing.T) {
	eachPlace(t, "", func(t *testing.T, large string) {
		n := newNights(t, large, time.Hour, minutes(90), minutes(40, 10, 45, 10))
		n.stop = func(name string) (time.Duration, bool) { return 48 * time.Minute, name == large && n.night == 2 }
		turns := map[int]int{}
		n.before = func(night int) {
			if night > 1 {
				n.changeCrashes(t, func(c *seedCrashes) error {
					item, err := c.lookup(filepath.Join(n.root, large))
					turns[night-1] = item.Turns
					return err
				})
			}
		}
		n.finish(t)
		// Tried in what was left, stopped in front, not tried, stored in front.
		if turns[1] != 1 || turns[2] != 2 || turns[3] != 2 || n.storedOn != 4 {
			t.Fatalf("turns %v, stored on night %d. Uploads: %v", turns, n.storedOn, n.uploads)
		}
	})
}

// A part that runs again is one turn, and only files that were put off count
// them.
func TestSeedPutOffTurns(t *testing.T) {
	c := &seedCheckpoint{reconcile: &seedReconcile{}}
	late, healthy := outstandingRecord{Late: true}, outstandingRecord{}
	for _, ordinal := range []int{4, 4, 7} {
		c.coverage.Ordinal = ordinal
		late, healthy = c.hadTurn(late, false), c.hadTurn(healthy, false)
	}
	if late.Turns != 2 || healthy.Turns != 0 {
		t.Errorf("%d and %d turns", late.Turns, healthy.Turns)
	}
}

// One slow night does not decide about a file that has grown a little since.
func TestSeedPutOffGrowsAfterSlowNight(t *testing.T) {
	for _, percent := range []int{100, 107, 150} {
		eachPlace(t, fmt.Sprintf("to %d percent", percent), func(t *testing.T, large string) {
			n := newNights(t, large, 50*time.Minute, minutes(90), nil)
			n.slow = []int{1}
			n.before = func(night int) {
				if night == 2 {
					n.resize(t, 50*time.Minute*time.Duration(percent)/100)
				}
			}
			closed, _ := n.finish(t)
			if len(n.uploads[0]) == 0 || n.storedOn != 2 || len(closed.Coverage.Outstanding) != 0 {
				t.Fatalf("stored on night %d, left out %+v. Uploads: %v", n.storedOn, closed.Coverage.Outstanding, n.uploads)
			}
		})
	}
}

// A file that could not be read again in this part is named already and no
// longer part of the work that is left.
func TestSeedPutOffNamedOnce(t *testing.T) {
	defer SetUploadRetryDelaysForTest(0)()
	s := newSeriesServer(t, 3)
	s.slice(t, 100, "", "inventory_exhausted")
	s.next.SliceKind = "reconcile"
	key := settledFile(t, s.root, "large", strings.Repeat("l", 500))
	settledFile(t, s.root, "busy", strings.Repeat("b", 100))
	s.changeCrashes(t, func(c *seedCrashes) error {
		if err := errors.Join(c.record(key, "unreadable"), c.putOff(key)); err != nil {
			return err
		}
		item, err := c.lookup(key)
		if err != nil {
			return err
		}
		item.Path, item.LongestWindow = []byte(key), time.Second
		c.progress = &seedProgress{Ordinal: 1, Left: 50, Stuck: 2}
		return errors.Join(c.appendRecord(item), c.saveRate(1))
	})
	s.onUpload = func(context.Context, string) error { return errors.New("locked") }
	j, err := s.run(t, 100, "")
	if err != nil || j.SeedResult.BytesRemaining != 100 || j.SeedResult.OutstandingFiles != 1 || len(j.SeedResult.Coverage.Outstanding) != 1 {
		t.Fatalf("%+v, %v", j.SeedResult, err)
	}
}

// The last try starts even if the time looks too short, so a file that takes
// the helper down does it there, behind everything else.
func TestSeedPutOffCrashBehindOthers(t *testing.T) {
	eachPlace(t, "", func(t *testing.T, large string) {
		n := newNights(t, large, time.Hour, minutes(90), minutes(40))
		n.kill = func(name string) (time.Duration, bool) { return 0, name == large }
		closed, _ := n.finish(t)
		if o := closed.Coverage.Outstanding; n.kills != 1 || len(o) != 1 || o[0].Reason != "set_aside_after_crashes" {
			t.Fatalf("%d crashes after the first two, outstanding %+v", n.kills, o)
		}
		for i := range 10 {
			if !slices.Contains(n.atKill, fmt.Sprintf("m-%d", i)) {
				t.Errorf("m-%d was not stored before the third crash. Uploads: %v", i, n.uploads)
			}
		}
	})
}

// Forced stops can put a small file off as well. It does not wait behind one
// that takes the helper down.
func TestSeedPutOffSmallFilesFirst(t *testing.T) {
	eachPlace(t, "", func(t *testing.T, large string) {
		n := newNights(t, large, time.Hour, minutes(90), minutes(40))
		small := settledFile(t, n.root, "m-small", "small")
		n.changeCrashes(t, func(c *seedCrashes) error { return c.putOff(small) })
		n.kill = func(name string) (time.Duration, bool) { return 0, name == large }
		if closed, _ := n.finish(t); n.kills != 1 || !slices.Contains(n.atKill, "m-small") {
			t.Fatalf("%d crashes, outstanding %+v. Uploads: %v", n.kills, closed.Coverage.Outstanding, n.uploads)
		}
	})
}

// One that survives a short try and crashes later does it in front. That is
// the third interruption, and the other files follow in the same night.
func TestSeedPutOffCrashInFront(t *testing.T) {
	eachPlace(t, "", func(t *testing.T, large string) {
		n := newNights(t, large, time.Hour, minutes(90), minutes(40))
		n.kill = func(name string) (time.Duration, bool) { return 55 * time.Minute, name == large }
		closed, _ := n.finish(t)
		if o := closed.Coverage.Outstanding; n.kills != 1 || len(o) != 1 || o[0].Reason != "set_aside_after_crashes" {
			t.Fatalf("%d crashes after the first two, outstanding %+v", n.kills, o)
		}
		if first, second := n.uploads[0], n.uploads[1]; first[len(first)-1] != large || second[0] != large || !strings.HasPrefix(second[1], "m-") {
			t.Fatalf("uploads: %v", n.uploads)
		}
	})
}

// Windows of any length, other files that change, and a large file that fits,
// does not fit, crashes at once or crashes late, with a few forced stops.
// Set BREEZE_PUT_OFF_TRIALS to exercise a longer deterministic sequence.
func TestSeedPutOffRandomNights(t *testing.T) {
	trials, start := 200, time.Now()
	v := os.Getenv("BREEZE_PUT_OFF_TRIALS")
	if v != "" {
		var err error
		if trials, err = strconv.Atoi(v); err != nil {
			t.Fatal(err)
		}
	}
	outcomes := map[string]int{}
	for seed := range trials {
		if v == "" && time.Since(start) > 5*time.Second {
			break
		}
		t.Run(strconv.Itoa(seed), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) { outcomes[nightsTrial(t, rand.New(rand.NewSource(int64(seed))))]++ })
		})
	}
	t.Logf("outcomes %v", outcomes)
}

func nightsTrial(t *testing.T, rng *rand.Rand) string {
	windows := make([]int, 1+rng.Intn(5))
	for i := range windows {
		windows[i] = 30 + rng.Intn(120)
	}
	shortest := slices.Min(windows)
	churn := make([]int, rng.Intn(4))
	for i := range churn {
		// More than a window holds cannot converge, with or without the file.
		churn[i] = rng.Intn(1 + shortest*6/10)
	}
	takes := 10 + rng.Intn(190)
	large := []string{"a-large", "z-large"}[rng.Intn(2)]
	n := newNights(t, large, minutes(takes)[0], minutes(windows...), minutes(churn...))
	if rng.Intn(3) == 0 {
		// A second one that fits every window is always stored.
		second := settledFile(t, n.root, "b-second", strings.Repeat("s", 60+rng.Intn(min(takes, shortest)*48)))
		n.changeCrashes(t, func(c *seedCrashes) error { return c.putOff(second) })
	}
	mode, crashAfter := rng.Intn(6), time.Duration(rng.Intn(takes))*time.Minute
	resized, ended := false, 0
	if rng.Intn(3) == 0 {
		n.before = func(int) {
			// Once stored it is a file like any other.
			if rng.Intn(3) == 0 && n.storedOn == 0 {
				resized = true
				n.resize(t, time.Duration(1+rng.Intn(takes*5/4))*time.Minute)
			}
		}
	}
	if mode == 5 {
		n.stop = func(name string) (time.Duration, bool) {
			if name != large || rng.Intn(4) == 0 {
				return 0, false
			}
			ended++
			return time.Duration(rng.Intn(takes*60)) * time.Second, true
		}
	}
	stops, stopped := rng.Intn(3), 0
	crashes := 0
	n.kill = func(name string) (time.Duration, bool) {
		switch {
		case name == large && mode == 0:
			crashes++
			return 0, true
		case name == large && mode == 1:
			return crashAfter, true
		case strings.HasPrefix(name, "m-") && stops > 0 && rng.Intn(15) == 0:
			stops--
			stopped++
			return time.Second, true
		}
		return 0, false
	}
	closed, job := n.finish(t)
	about := fmt.Sprintf("windows %v, churn %v, takes %d, mode %d, %d stops. Uploads: %v", windows, churn, takes, mode, stopped, n.uploads)
	outcome := "stored"
	for _, o := range closed.Coverage.Outstanding {
		outcome = o.Reason
		if !strings.Contains(job.Warning, o.Path) {
			t.Errorf("not named: %s", job.Warning)
		}
	}
	switch outcome {
	case "stored":
		if mode == 0 || mode == 1 && n.storedOn == 0 {
			t.Errorf("stored although it crashes. %s", about)
		}
	case "set_aside_after_crashes":
		if mode == 5 && ended > 1 {
			break
		}
		if mode > 1 || n.kills-stopped != 1 {
			t.Errorf("%d crashes after the first two. %s", n.kills-stopped, about)
		}
	case "too_large_for_session":
		// Forced stops cost time of a window too.
		if takes < shortest && stopped == 0 && !resized && ended == 0 {
			t.Errorf("fits every window. %s", about)
		}
	default:
		t.Errorf("reason %s. %s", outcome, about)
	}
	// A turn costs one night for the file and at most one for the others. A
	// second file that fits needs two.
	if n.night > 2*maxTurns+2 {
		t.Errorf("open for %d nights. %s", n.night, about)
	}
	if mode == 0 {
		// Everything else was stored before the third crash.
		if crashes != 1 {
			t.Errorf("%d crashes after the first two. %s", crashes, about)
		}
		for _, names := range n.uploads {
			if i := slices.Index(names, large); i >= 0 && i != len(names)-1 {
				t.Errorf("crash before other files were stored. %s", about)
			}
		}
	}
	return outcome
}
