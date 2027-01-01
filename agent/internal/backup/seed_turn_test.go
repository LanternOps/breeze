package backup

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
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

// newTurns is a series whose files were never interrupted. The large ones are
// new since the last complete part, or since the last complete backup.
func newTurns(t *testing.T, later bool, large map[string]time.Duration, windows, churn []time.Duration) *nights {
	t.Helper()
	t.Cleanup(setUploadTimeoutFloorForTest(24 * time.Hour))
	n := &nights{seriesServer: newSeriesServer(t, 3), windows: windows, churn: churn}
	if later {
		n.series = n.next.SeriesID
		autoTrial(t, n.seriesServer)
	} else {
		n.slice(t, 100, "", "inventory_exhausted")
		n.next.SliceKind = "reconcile"
	}
	for _, name := range slices.Sorted(maps.Keys(large)) {
		settledFile(t, n.root, name, strings.Repeat("l", int(large[name]/time.Second)))
	}
	return n
}

func eachTurn(t *testing.T, name string, test func(t *testing.T, later bool)) {
	for _, later := range oneOf(name, [2]bool{false, true}) {
		t.Run(fmt.Sprintf("%s/later %v", name, later), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) { test(t, later) })
		})
	}
}

// Other files change every night and come first in the walk. A large file that
// fits a window gets one, although it was never interrupted.
func TestSeedTurnFitsWindow(t *testing.T) {
	for _, tc := range []struct {
		name           string
		takes          int
		windows, churn []int
		night          int // it is stored by then
	}{
		{"other files leave too little", 60, []int{90}, []int{40}, 4},
		{"nearly the whole window", 85, []int{90}, []int{10}, 4},
		{"every second window is short", 60, []int{90, 50}, []int{40}, 5},
		{"small beside many others", 8, []int{90}, []int{85}, 4},
	} {
		eachTurn(t, tc.name, func(t *testing.T, later bool) {
			n := newTurns(t, later, map[string]time.Duration{"z-large": minutes(tc.takes)[0]}, minutes(tc.windows...), minutes(tc.churn...))
			n.large = "z-large"
			closed, job := n.finish(t)
			if len(closed.Coverage.Outstanding) != 0 || job.ErrorCount != 0 || n.storedOn == 0 || n.storedOn > tc.night {
				t.Fatalf("stored on night %d, left out %+v. Uploads: %v", n.storedOn, closed.Coverage.Outstanding, n.uploads)
			}
		})
	}
}

// One that fits no window is named before the server stops the series.
func TestSeedTurnTooLarge(t *testing.T) {
	for _, tc := range []struct {
		name           string
		windows, churn []int
	}{
		{"same windows", []int{90}, []int{40}},
		{"others change little", []int{90}, []int{10}},
		{"quiet nights in between", []int{90}, []int{40, 0}},
		{"windows grow", []int{54, 64, 74, 84, 94}, []int{40}},
		{"windows shrink", []int{90, 70, 60, 50}, []int{40}},
	} {
		eachTurn(t, tc.name, func(t *testing.T, later bool) {
			n := newTurns(t, later, map[string]time.Duration{"z-large": 100 * time.Minute}, minutes(tc.windows...), minutes(tc.churn...))
			n.large = "z-large"
			closed, job := n.finish(t)
			key := filepath.Join(n.root, "z-large")
			if o := closed.Coverage.Outstanding; len(o) != 1 || o[0] != (SeedOutstanding{Path: key, Reason: "too_large_for_session"}) ||
				!strings.Contains(job.Warning, key+" was left out: it takes longer to upload than one run allows") {
				t.Fatalf("outstanding %+v, warning %q. Uploads: %v", o, job.Warning, n.uploads)
			}
		})
	}
}

// A file that gets its turn by itself is uploaded as ever, in the order of the
// walk. The uploads are those from before this rule.
func TestSeedTurnByItself(t *testing.T) {
	others := "m-0 m-1 m-2 m-3 m-4 m-5 m-6 m-7 m-8 m-9"
	for _, tc := range []struct {
		takes []int // a-large, then g-large
		later bool
		want  []string
	}{
		{[]int{60}, false, []string{"a-large", others}},
		{[]int{60}, true, []string{"a-large m-0 m-1 m-2 m-3 m-4 m-5 m-6 m-7", others}},
		{[]int{100}, false, []string{"a-large", "a-large", "a-large", "a-large", others}},
		{[]int{100}, true, []string{"a-large", "a-large", "a-large", "a-large", others}},
		// The second one is skipped once. Then the others are, for the time
		// that a file took on average.
		{[]int{50, 60}, false, []string{"a-large", "g-large", others}},
		{[]int{50, 60}, true, []string{"a-large g-large", "g-large", others}},
	} {
		t.Run(fmt.Sprintf("%v minutes, later %v", tc.takes, tc.later), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				large := map[string]time.Duration{}
				for i, takes := range minutes(tc.takes...) {
					large[[]string{"a-large", "g-large"}[i]] = takes
				}
				n := newTurns(t, tc.later, large, minutes(90), minutes(40))
				n.finish(t)
				var got []string
				for _, names := range n.uploads {
					got = append(got, strings.Join(names, " "))
				}
				if !slices.Equal(got, tc.want) {
					t.Fatalf("uploads %q, want %q", got, tc.want)
				}
			})
		})
	}
}

// To wait for a turn is no interruption. Such a file still has three tries.
func TestSeedTurnInterrupted(t *testing.T) {
	for _, stops := range []int{1, 2, 3} {
		eachTurn(t, fmt.Sprintf("%d times", stops), func(t *testing.T, later bool) {
			n := newTurns(t, later, map[string]time.Duration{"z-large": time.Hour}, minutes(90), minutes(40))
			n.large = "z-large"
			waits := 0
			n.kill = func(name string) (time.Duration, bool) {
				// Later backups have no marker in their first part.
				return 0, name == n.large && n.night > 1 && n.kills < stops
			}
			closed, _ := n.finish(t)
			if stored := slices.Contains(partNames(closed), n.large); n.kills != stops || stored != (stops < 3) {
				t.Fatalf("%d interruptions, stored %v, outstanding %+v. Uploads: %v", n.kills, stored, closed.Coverage.Outstanding, n.uploads)
			}
			if o := closed.Coverage.Outstanding; stops == 3 && (len(o) != 1 || o[0].Reason != "set_aside_after_crashes") {
				t.Fatalf("outstanding %+v", o)
			}
			for i := range 10 {
				if !slices.Contains(n.atKill, fmt.Sprintf("m-%d", i)) {
					waits++
				}
			}
			if waits > 0 {
				t.Errorf("%d files were not stored before the last interruption. Uploads: %v", waits, n.uploads)
			}
		})
	}
}

// A helper before this rule reads every record, and none tells it that a file
// is left out or failed in a part. Without that it forgets all others.
func TestSeedTurnStateFiles(t *testing.T) {
	eachTurn(t, "", func(t *testing.T, later bool) {
		n := newTurns(t, later, map[string]time.Duration{"z-large": time.Hour}, minutes(90), minutes(40))
		skipped, late := 0, 0
		n.before = func(night int) {
			if night == 1 {
				return
			}
			n.changeCrashes(t, func(c *seedCrashes) error {
				raw, err := io.ReadAll(io.NewSectionReader(c.log, 0, c.size))
				if err != nil {
					return err
				}
				skipped, late = 0, 0
				for len(raw) > 0 {
					size := 4 + binary.BigEndian.Uint32(raw)
					var old crashRecordV133
					var item outstandingRecord
					if err := errors.Join(json.Unmarshal(raw[4:size], &old), json.Unmarshal(raw[4:size], &item)); err != nil {
						return err
					}
					if !old.valid() || old.Reason != "" || old.Failures > 0 && old.Ordinal != -1 {
						t.Errorf("night %d: %s", night, raw[4:size])
					}
					if item.Skipped > 0 {
						skipped++
					}
					if item.Late {
						late++
					}
					raw = raw[size:]
				}
				return nil
			})
		}
		n.finish(t)
		if skipped == 0 || late == 0 {
			t.Fatalf("%d records of a skipped file, %d of a late one. Uploads: %v", skipped, late, n.uploads)
		}
	})
}

// Only two parts in a row count. A file can be skipped, stored, and skipped
// again when it changes much later.
func TestSeedTurnInARow(t *testing.T) {
	for ago, want := range map[int]bool{1: true, 2: false} {
		t.Run(fmt.Sprintf("skipped %d parts ago", ago), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				n := newTurns(t, false, map[string]time.Duration{"z-large": time.Hour}, minutes(90), minutes(40))
				n.next.Ordinal += 5
				key, late := filepath.Join(n.root, "z-large"), false
				n.changeCrashes(t, func(c *seedCrashes) error {
					return errors.Join(c.saveRate(1), c.appendRecord(outstandingRecord{Path: []byte(key), Skipped: n.next.Ordinal - ago}.inert()))
				})
				n.before = func(night int) {
					if night == 2 {
						n.changeCrashes(t, func(c *seedCrashes) error {
							item, err := c.lookup(key)
							late = item.Late
							return err
						})
					}
				}
				if n.finish(t); late != want {
					t.Fatalf("late %v, want %v. Uploads: %v", late, want, n.uploads)
				}
			})
		})
	}
}

func turnTrials(t *testing.T, trial func(t *testing.T, rng *rand.Rand) string) {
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
			synctest.Test(t, func(t *testing.T) { outcomes[trial(t, rand.New(rand.NewSource(int64(seed))))]++ })
		})
	}
	t.Logf("outcomes %v", outcomes)
}

func randomMinutes(rng *rand.Rand, count, from, to int) []int {
	out := make([]int, count)
	for i := range out {
		out[i] = from + rng.Intn(to-from)
	}
	return out
}

// The files that change every night come before z in the walk. They wait for
// one night while such a file goes first, never for two in a row.
func waitOnce(t *testing.T, n *nights) {
	t.Helper()
	waited := false
	for night, names := range n.uploads {
		waits := len(names) > 0 && strings.HasPrefix(names[0], "z-") &&
			!slices.ContainsFunc(names, func(name string) bool { return strings.HasPrefix(name, "m-") })
		if waits && waited {
			t.Errorf("night %d: the others wait again. Uploads: %v", night+1, n.uploads)
		}
		waited = waits
	}
}

// Each file needs nearly a whole window or more, so they take turns with the
// others, one at a time.
func TestSeedTurnSeveral(t *testing.T) {
	for _, tc := range []struct{ takes, stored []int }{
		{[]int{85, 85, 85}, []int{0, 1, 2}},
		{[]int{100, 85}, []int{1}},
		{[]int{85, 100}, []int{0}},
		{[]int{100, 100, 100}, nil},
	} {
		eachTurn(t, fmt.Sprint(tc.takes), func(t *testing.T, later bool) {
			large := map[string]time.Duration{}
			for i, takes := range minutes(tc.takes...) {
				large[fmt.Sprintf("z-large-%d", i)] = takes
			}
			n := newTurns(t, later, large, minutes(90), minutes(10))
			closed, _ := n.finish(t)
			waitOnce(t, n)
			for i := range tc.takes {
				name := fmt.Sprintf("z-large-%d", i)
				if stored := slices.Contains(partNames(closed), name); stored != slices.Contains(tc.stored, i) {
					t.Errorf("%s stored %v, left out %+v. Uploads: %v", name, stored, closed.Coverage.Outstanding, n.uploads)
				}
			}
			for _, o := range closed.Coverage.Outstanding {
				if o.Reason != "too_large_for_session" {
					t.Errorf("%+v", o)
				}
			}
			if len(closed.Coverage.Outstanding) != len(tc.takes)-len(tc.stored) {
				t.Errorf("left out %+v", closed.Coverage.Outstanding)
			}
		})
	}
}

// Several large files, in any place of the walk, some of which fit and some do
// not, in windows of any length. What fits every window is stored, the rest is
// named, and the server never sees a series without progress.
func TestSeedTurnRandom(t *testing.T) {
	turnTrials(t, func(t *testing.T, rng *rand.Rand) string {
		windows := randomMinutes(rng, 1+rng.Intn(5), 40, 150)
		shortest := slices.Min(windows)
		churn := randomMinutes(rng, rng.Intn(4), 1, 1+shortest/2)
		large := map[string]time.Duration{}
		for i := range 1 + rng.Intn(4) {
			large[fmt.Sprintf("%c-large-%d", "ahz"[rng.Intn(3)], i)] = minutes(5 + rng.Intn(195))[0]
		}
		n := newTurns(t, rng.Intn(2) == 0, large, minutes(windows...), minutes(churn...))
		closed, job := n.finish(t)
		about := fmt.Sprintf("windows %v, churn %v, large %v. Uploads: %v", windows, churn, large, n.uploads)
		for _, o := range closed.Coverage.Outstanding {
			if o.Reason != "too_large_for_session" || !strings.Contains(job.Warning, o.Path) {
				t.Errorf("%+v, warning %q", o, job.Warning)
			}
			if large[filepath.Base(o.Path)] < minutes(shortest)[0]*9/10 {
				t.Errorf("%s fits every window. %s", filepath.Base(o.Path), about)
			}
		}
		if len(churn) > 0 {
			waitOnce(t, n)
		}
		return fmt.Sprintf("%d of %d stored", len(large)-len(closed.Coverage.Outstanding), len(large))
	})
}

func smallFiles(t *testing.T, rng *rand.Rand) *nights {
	windows := randomMinutes(rng, 1+rng.Intn(5), 5, 9)
	small := map[string]time.Duration{}
	for i := range 100 + rng.Intn(200) {
		small[fmt.Sprintf("%c-%03d", "ahz"[rng.Intn(3)], i)] = time.Duration(1+rng.Intn(2)) * time.Second
	}
	var churn []time.Duration
	for range rng.Intn(4) {
		churn = append(churn, time.Duration(20+rng.Intn(9))*time.Second)
	}
	return newTurns(t, rng.Intn(2) == 0, small, minutes(windows...), churn)
}

// Without a large file nothing is ever put off, so nothing changes.
func TestSeedTurnSmallFilesOnly(t *testing.T) {
	turnTrials(t, func(t *testing.T, rng *rand.Rand) string {
		// All stay below a hundredth of a window, but together they need
		// several of them.
		n := smallFiles(t, rng)
		n.finish(t)
		n.changeCrashes(t, func(c *seedCrashes) error {
			if c.size != 0 {
				t.Errorf("%d bytes of records", c.size)
			}
			return nil
		})
		return fmt.Sprintf("%d nights", n.night)
	})
}
