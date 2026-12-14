package backup

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestSeedScaleDistribution(t *testing.T) {
	var chars, long, unicode, depth int
	var sizes [3]int
	for i := 0; i < 1000; i++ {
		name, size := seedScaleFile(i)
		n := utf8.RuneCountInString(name)
		chars += n
		if n == 260 {
			long++
		}
		if n > 260 || size <= 0 {
			t.Fatalf("invalid fixture %q size %d", name, size)
		}
		if len(name) != n {
			unicode++
		}
		depth = max(depth, strings.Count(name, "/"))
		switch {
		case size*1000 < 64<<10:
			sizes[0]++
		case size*1000 <= 16<<20:
			sizes[1]++
		default:
			sizes[2]++
		}
	}
	if chars != 110000 || long <= 10 || unicode != 20 || depth != 12 || sizes != [3]int{700, 250, 50} {
		t.Fatalf("characters=%d long=%d unicode=%d depth=%d sizes=%v", chars, long, unicode, depth, sizes)
	}
}

func TestSeedScaleCounts(t *testing.T) {
	for _, raw := range []string{"0", "-1", "1,", "oops", "5000001"} {
		if _, err := seedScaleCounts(raw); err == nil {
			t.Errorf("accepted %q", raw)
		}
	}
}

// TestSeedScale runs a real filesystem walk. For a small run, set
// BREEZE_BACKUP_ACCEPTANCE=1 BREEZE_BACKUP_ACCEPTANCE_FILES=1000
// BREEZE_BACKUP_ACCEPTANCE_BASE_FILES=400 BREEZE_BACKUP_ACCEPTANCE_OUT=/tmp/scale.json
// and run go test -count=1 -v -run '^TestSeedScale$' -timeout 3h ./internal/backup.
func TestSeedScale(t *testing.T) {
	if os.Getenv("BREEZE_BACKUP_ACCEPTANCE") != "1" {
		t.Skip("set BREEZE_BACKUP_ACCEPTANCE=1")
	}
	results := runSeedScale(t)
	if len(results) == 0 {
		t.Fatal("missing scale measurements")
	}
	for _, r := range results {
		if r.Files <= 0 || r.BaseFiles <= 0 || r.JournalEntries != r.Files ||
			r.ManifestBytes <= 0 || r.JournalBytes <= 0 || r.WalkSeconds <= 0 || r.JournalLoadSeconds <= 0 ||
			r.PeakHeapBytes == 0 || r.PeakRSSBytes == 0 {
			t.Fatalf("incomplete measurement: %+v", r)
		}
	}
}

type seedScaleResult struct {
	Files, BaseFiles, JournalEntries int
	ManifestBytes, JournalBytes      int64
	WalkSeconds, JournalLoadSeconds  float64
	PeakHeapBytes, PeakRSSBytes      uint64
}

func seedScaleCounts(raw string) ([]int, error) {
	var counts []int
	for _, s := range strings.Split(raw, ",") {
		n, err := strconv.Atoi(strings.TrimSpace(s))
		if err != nil || n < 1 || n > 5_000_000 {
			return nil, fmt.Errorf("expected 1 to 5000000 files, got %q", s)
		}
		counts = append(counts, n)
	}
	return counts, nil
}

// BREEZE_BACKUP_ACCEPTANCE_FILES defaults to 2000000,5000000.
// BREEZE_BACKUP_ACCEPTANCE_BASE_FILES defaults to min(selection, 2000000).
// Run each size in a fresh process: the OS high-water mark cannot be reset.
func runSeedScale(t *testing.T) []seedScaleResult {
	raw, ok := os.LookupEnv("BREEZE_BACKUP_ACCEPTANCE_FILES")
	if !ok {
		raw = "2000000,5000000"
	}
	counts, err := seedScaleCounts(raw)
	if err != nil {
		t.Fatal(err)
	}
	out := os.Getenv("BREEZE_BACKUP_ACCEPTANCE_OUT")
	var results []seedScaleResult
	if len(counts) == 1 {
		count := counts[0]
		base := min(count, 2_000_000)
		if s, ok := os.LookupEnv("BREEZE_BACKUP_ACCEPTANCE_BASE_FILES"); ok {
			base, err = strconv.Atoi(s)
			if err != nil || base < 1 || base > count {
				t.Fatalf("base count %q must be in [1,%d]", s, count)
			}
		}
		results = append(results, measureSeedScale(t, count, base))
	} else {
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		for _, n := range counts {
			tmp := filepath.Join(t.TempDir(), "result.json")
			cmd := exec.CommandContext(t.Context(), exe, "-test.run=^TestSeedScale$", "-test.timeout=3h")
			cmd.Env = append(os.Environ(), fmt.Sprintf("BREEZE_BACKUP_ACCEPTANCE_FILES=%d", n), "BREEZE_BACKUP_ACCEPTANCE_OUT="+tmp)
			cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
			if err := cmd.Run(); err != nil {
				t.Fatal(err)
			}
			data, err := os.ReadFile(tmp)
			if err != nil {
				t.Fatal(err)
			}
			var one []seedScaleResult
			if err := json.Unmarshal(data, &one); err != nil || len(one) != 1 || one[0].Files != n {
				t.Fatalf("invalid result for %d files: %s", n, data)
			}
			results = append(results, one[0])
		}
	}
	data, err := json.MarshalIndent(results, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%s", data)
	if out != "" {
		if err := os.WriteFile(out, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	return results
}

func measureSeedScale(t *testing.T, count, baseCount int) seedScaleResult {
	// Scope Chdir to this subtest so relative output paths still work.
	r := seedScaleResult{Files: count, BaseFiles: baseCount}
	t.Run(strconv.Itoa(count), func(t *testing.T) {
		t.Chdir(t.TempDir())
		provider, att := seedScaleFixture(t, count, baseCount)
		runtime.GC()
		stop := make(chan struct{})
		peak := make(chan uint64, 1)
		go func() {
			ticker := time.NewTicker(time.Second)
			defer ticker.Stop()
			var high uint64
			for {
				select {
				case <-ticker.C:
					high = max(high, seedScaleHeap())
				case <-stop:
					peak <- high
					return
				}
			}
		}()
		defer func() {
			close(stop)
			r.PeakHeapBytes = max(r.PeakHeapBytes, <-peak)
			r.PeakRSSBytes = seedScaleRSSBytes()
		}()
		sample := func() { r.PeakHeapBytes = max(r.PeakHeapBytes, seedScaleHeap()) }
		sample()
		seedScaleSnapshot(t, provider, att, &r, sample)
		// Release the live snapshot and writer before measuring resume, as on restart.
		runtime.GC()
		info, err := os.Stat("completed.journal")
		if err != nil {
			t.Fatal(err)
		}
		r.JournalBytes = info.Size()
		start := time.Now()
		loaded, err := readJournal("completed.journal")
		r.JournalLoadSeconds = time.Since(start).Seconds()
		if err != nil {
			t.Fatal(err)
		}
		r.JournalEntries = len(loaded.entries)
		sample()
		runtime.KeepAlive(loaded)
	})
	return r
}

func seedScaleHeap() uint64 {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return m.HeapInuse
}

func seedScaleSnapshot(t *testing.T, p *seedScaleProvider, att *BaseAttestation, r *seedScaleResult, sample func()) {
	mgr := NewBackupManager(BackupConfig{Paths: []string{seedScaleRoot}, Provider: p})
	start := time.Now()
	files, err := mgr.collectBackupFiles()
	r.WalkSeconds = time.Since(start).Seconds()
	if err != nil {
		t.Fatal(err)
	}
	sample()
	base, reason := fetchServerOwnedBase(t.Context(), p, seedScaleBase, seedScaleIdentity, att)
	if base == nil || len(base.Files) != r.BaseFiles {
		t.Fatalf("expected %d base files: %s", r.BaseFiles, reason)
	}
	sample()
	j, _, err := openSnapshotJournal(".", seedScaleIdentity, journalMaxAge)
	if err != nil {
		t.Fatal(err)
	}
	// Complete closes the journal before removing it. Save that exact file.
	restore := setJournalRemoveFnForTest(func(name string) error { return os.Rename(name, "completed.journal") })
	defer restore()
	snap, err := createSnapshotWithProgress(t.Context(), p, files, nil, j, base, nil, withRunIdentity(seedScaleIdentity))
	if err != nil {
		t.Fatal(err)
	}
	if len(snap.Files) != len(files) || snap.BaseSnapshotID != base.ID {
		t.Fatal("incomplete snapshot or missing base")
	}
	r.ManifestBytes = p.manifestBytes.Load()
	sample()
	runtime.KeepAlive(base)
}
