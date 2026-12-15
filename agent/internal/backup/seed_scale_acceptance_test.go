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
	for i := range 1000 {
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

func seedScaleCounts(raw string) ([]int, error) {
	var counts []int
	for s := range strings.SplitSeq(raw, ",") {
		n, err := strconv.Atoi(strings.TrimSpace(s))
		if err != nil || n < 1 || n > 5_000_000 {
			return nil, fmt.Errorf("expected 1 to 5000000 files, got %q", s)
		}
		counts = append(counts, n)
	}
	return counts, nil
}

type seedScalePhase struct {
	HeapBytes    uint64
	PeakRSSBytes uint64
}

type seedScaleResult struct {
	Files, BaseFiles, JournalEntries                              int
	RootLength, UnchangedPercent                                  int
	ManifestBytes, JournalBytes                                   int64
	WalkSeconds, JournalLoadSeconds                               float64
	PeakHeapBytes, PeakRSSBytes                                   uint64
	AfterWalk, AfterBaseDecode, AfterSnapshot, AfterJournalReload seedScalePhase
	BaseManifestShare                                             float64 `json:"baseManifestShare"`
	HeapLimitBytes, RSSLimitBytes                                 uint64
	ManifestLimitBytes                                            int64
	HeapPassed, RSSPassed, ManifestPassed                         bool
}

func (r seedScaleResult) uploads() int { return r.Files - r.BaseFiles*r.UnchangedPercent/100 }

func (r *seedScaleResult) evaluate(t *testing.T) {
	t.Helper()
	if r.PeakHeapBytes == 0 || r.PeakRSSBytes == 0 || r.JournalEntries != r.uploads() || r.ManifestBytes <= 0 || r.JournalBytes <= 0 || r.WalkSeconds <= 0 || r.JournalLoadSeconds <= 0 {
		t.Fatalf("incomplete measurement: %+v", *r)
	}
	for _, phase := range []seedScalePhase{r.AfterWalk, r.AfterBaseDecode, r.AfterSnapshot, r.AfterJournalReload} {
		if phase.HeapBytes == 0 || phase.PeakRSSBytes == 0 {
			t.Fatalf("missing phase memory: %+v", *r)
		}
	}
	if !r.withinBudget() && r.Files >= 2_000_000 {
		t.Fatalf("W08 budget exceeded: %+v", *r)
	}
}

func (r *seedScaleResult) withinBudget() bool {
	if growth := r.AfterBaseDecode.HeapBytes; growth > r.AfterWalk.HeapBytes {
		r.BaseManifestShare = float64(growth-r.AfterWalk.HeapBytes) / float64(r.PeakHeapBytes)
	}
	// Use the 2M budget until 5M. Report the 5M manifest ceiling at every size.
	r.HeapLimitBytes, r.RSSLimitBytes = 1<<30, 1536<<20
	if r.Files >= 5_000_000 {
		r.HeapLimitBytes, r.RSSLimitBytes = 2<<30, 3<<30
	}
	r.ManifestLimitBytes = 1536 << 20
	r.HeapPassed = r.PeakHeapBytes <= r.HeapLimitBytes
	r.RSSPassed = r.PeakRSSBytes <= r.RSSLimitBytes
	r.ManifestPassed = r.ManifestBytes <= r.ManifestLimitBytes
	return r.HeapPassed && r.RSSPassed && r.ManifestPassed
}

func TestSeedScaleBudgets(t *testing.T) {
	for _, tc := range []struct {
		files     int
		heap, rss uint64
	}{{2_000_000, 1 << 30, 1536 << 20}, {5_000_000, 2 << 30, 3 << 30}} {
		r := seedScaleResult{Files: tc.files, PeakHeapBytes: tc.heap, PeakRSSBytes: tc.rss, ManifestBytes: 1536 << 20}
		r.AfterWalk.HeapBytes = tc.heap / 4
		r.AfterBaseDecode.HeapBytes = tc.heap * 3 / 4
		r.AfterJournalReload.HeapBytes = tc.heap * 2
		if !r.withinBudget() || r.BaseManifestShare != 0.5 {
			t.Fatalf("at limit: %+v", r)
		}
		r.PeakHeapBytes++
		r.PeakRSSBytes++
		r.ManifestBytes++
		if r.withinBudget() || r.HeapPassed || r.RSSPassed || r.ManifestPassed {
			t.Fatalf("above limit: %+v", r)
		}
	}
}

const seedScaleCommand = "BREEZE_BACKUP_ACCEPTANCE=1 go test -count=1 -v -run '^TestSeedScale$' -timeout 7h ./internal/backup"

// From agent/, allow more than the sum of all child timeouts (default 2 x 3h):
// BREEZE_BACKUP_ACCEPTANCE=1 go test -count=1 -v -run '^TestSeedScale$' -timeout 7h ./internal/backup
func TestSeedScale(t *testing.T) {
	if os.Getenv("BREEZE_BACKUP_ACCEPTANCE") != "1" {
		t.Skip("parent timeout must exceed total child timeouts; run " + seedScaleCommand)
	}
	raw, ok := os.LookupEnv("BREEZE_BACKUP_ACCEPTANCE_FILES")
	if !ok {
		raw = "2000000,5000000"
	}
	counts, err := seedScaleCounts(raw)
	if err != nil {
		t.Fatal(err)
	}
	timeout := 3 * time.Hour
	if s, ok := os.LookupEnv("BREEZE_BACKUP_ACCEPTANCE_TIMEOUT"); ok {
		timeout, err = time.ParseDuration(s)
		if err != nil || timeout <= 0 {
			t.Fatalf("invalid child timeout %q", s)
		}
	}
	percent := 0
	if s, ok := os.LookupEnv("BREEZE_BACKUP_ACCEPTANCE_UNCHANGED_PERCENT"); ok {
		percent, err = strconv.Atoi(s)
		if err != nil || percent < 0 || percent > 100 {
			t.Fatalf("unchanged percentage %q must be in [0,100]", s)
		}
	}
	// One fresh process per size, even for a single size. RSS cannot be reset.
	child := os.Getenv("BREEZE_BACKUP_ACCEPTANCE_CHILD_DIR")
	if deadline, ok := t.Deadline(); child == "" && ok && time.Until(deadline)/time.Duration(len(counts)) <= timeout {
		t.Fatalf("parent -timeout must exceed %d x %s plus cleanup time; default command: %s", len(counts), timeout, seedScaleCommand)
	}
	var results []seedScaleResult
	for _, count := range counts {
		base := min(count, 2_000_000)
		if s, ok := os.LookupEnv("BREEZE_BACKUP_ACCEPTANCE_BASE_FILES"); ok {
			base, err = strconv.Atoi(s)
			if err != nil || base < 1 || base > count {
				t.Fatalf("base count %q must be in [1,%d]", s, count)
			}
		}
		var r seedScaleResult
		if !t.Run(strconv.Itoa(count), func(t *testing.T) {
			if child == "" {
				r = runSeedScaleChild(t, count, base, timeout)
			} else {
				t.Chdir(child)
				r = measureSeedScale(t, count, base, percent)
			}
			if r.Files != count || r.BaseFiles != base || r.UnchangedPercent != percent {
				t.Fatal("wrong child parameters")
			}
			if child != "" {
				r.evaluate(t)
			}
		}) {
			return
		}
		if r.Files == 0 {
			t.Fatal("missing scale measurement")
		}
		results = append(results, r)
	}
	data, err := json.MarshalIndent(results, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%s", data)
	if out := os.Getenv("BREEZE_BACKUP_ACCEPTANCE_OUT"); out != "" {
		if err := os.WriteFile(out, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func runSeedScaleChild(t *testing.T, count, base int, timeout time.Duration) seedScaleResult {
	parent := os.Getenv("BREEZE_BACKUP_ACCEPTANCE_DIR")
	if parent == "" {
		parent = t.TempDir()
	}
	parent, err := filepath.Abs(parent)
	if err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp(parent, "seedscale-")
	if err != nil {
		t.Fatal(err)
	}
	// The parent also cleans up a timed-out child. After a hard kill, remove
	// only the logged seedscale-* directory once both processes have exited.
	t.Logf("fixture directory: %s", dir)
	defer func() {
		if err := os.RemoveAll(dir); err != nil {
			t.Error(err)
		}
	}()
	// Reserve 4 KiB per sparse file for metadata, 1 KiB per manifest or
	// journal entry, both base copies, and extra directories and staging space.
	bytes := uint64(count)*(6<<10) + uint64(base)*(2<<10) + (64 << 20)
	groups := (count + seedScaleGroupSize - 1) / seedScaleGroupSize
	if err := seedScaleCapacity(dir, bytes, uint64(count+12*groups+128)); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	tmp := filepath.Join(dir, "result.json")
	cmd := exec.CommandContext(t.Context(), exe, "-test.run=^TestSeedScale$", "-test.timeout="+timeout.String())
	cmd.Env = append(os.Environ(), fmt.Sprintf("BREEZE_BACKUP_ACCEPTANCE_FILES=%d", count), "BREEZE_BACKUP_ACCEPTANCE_CHILD_DIR="+dir, "BREEZE_BACKUP_ACCEPTANCE_OUT="+tmp,
		"TMPDIR="+dir, "TEMP="+dir, "TMP="+dir)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(tmp)
	if err != nil {
		t.Fatal(err)
	}
	var one []seedScaleResult
	if err := json.Unmarshal(data, &one); err != nil || len(one) != 1 {
		t.Fatalf("invalid result for %d files: %s", count, data)
	}
	return one[0]
}

func TestSeedScalePlanning(t *testing.T) {
	for _, percent := range []int{0, 50, 100} {
		t.Run(strconv.Itoa(percent), func(t *testing.T) {
			t.Chdir(t.TempDir())
			r := measureSeedScale(t, 5, 5, percent)
			r.evaluate(t)
		})
	}
}

func measureSeedScale(t *testing.T, count, baseCount, percent int) seedScaleResult {
	root, err := filepath.Abs(seedScaleRoot)
	if err != nil {
		t.Fatal(err)
	}
	// Long OS temporary prefixes set a lower bound. Use a short acceptance
	// directory for a reproducible 40-byte absolute root.
	root += strings.Repeat("x", max(0, 40-len(root)))
	r := seedScaleResult{Files: count, BaseFiles: baseCount, RootLength: len(root), UnchangedPercent: percent}
	att := seedScaleFixture(t, root, count, baseCount, percent)
	seedScaleSnapshot(t, root, att, &r)
	// The writer and snapshot have gone out of scope. Reload is a separate
	// measurement. The OS peak is cumulative, even after a GC.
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
	r.AfterJournalReload = seedScaleMemory()
	runtime.KeepAlive(loaded)
	return r
}

func seedScaleHeap() uint64 {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return m.HeapInuse
}
func seedScaleMemory() seedScalePhase { return seedScalePhase{seedScaleHeap(), seedScaleRSSBytes()} }

func seedScaleSnapshot(t *testing.T, root string, att *BaseAttestation, r *seedScaleResult) {
	p := newSeedScaleProvider(t)
	defer p.Close()
	mgr := NewBackupManager(BackupConfig{Paths: []string{root}, Provider: p})
	runtime.GC()
	stop := make(chan struct{})
	peak := make(chan uint64, 1)
	r.PeakHeapBytes = seedScaleHeap()
	go func() {
		ticker := time.NewTicker(100 * time.Millisecond)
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
		r.PeakHeapBytes = max(r.PeakHeapBytes, <-peak, r.AfterWalk.HeapBytes, r.AfterBaseDecode.HeapBytes, r.AfterSnapshot.HeapBytes)
		r.PeakRSSBytes = r.AfterSnapshot.PeakRSSBytes
	}()
	start := time.Now()
	files, err := mgr.collectBackupFiles()
	r.WalkSeconds = time.Since(start).Seconds()
	if err != nil {
		t.Fatal(err)
	}
	r.AfterWalk = seedScaleMemory()
	base, reason := fetchServerOwnedBase(t.Context(), p, seedScaleBase, seedScaleIdentity, att)
	if base == nil || len(base.Files) != r.BaseFiles {
		t.Fatalf("expected %d base files: %s", r.BaseFiles, reason)
	}
	r.AfterBaseDecode = seedScaleMemory()
	j, _, err := createFreshJournalWithID("seed.journal", seedScaleIdentity, p.SnapshotID())
	if err != nil {
		t.Fatal(err)
	}
	restore := setJournalRemoveFnForTest(func(name string) error { return os.Rename(name, "completed.journal") })
	defer restore()
	snap, err := createSnapshotWithProgress(t.Context(), p, files, nil, j, base, nil, withRunIdentity(seedScaleIdentity))
	if err != nil {
		t.Fatal(err)
	}
	r.AfterSnapshot = seedScaleMemory()
	if p.planned != r.uploads() {
		t.Fatalf("PrepareUploads planned %d files, want %d", p.planned, r.uploads())
	}
	if len(snap.Files) != len(files) || snap.BaseSnapshotID != base.ID {
		t.Fatal("incomplete snapshot or missing base")
	}
	r.ManifestBytes = p.manifestBytes.Load()
	runtime.KeepAlive(base)
	runtime.KeepAlive(snap)
}

// TestSeedScaleWalk isolates the walk from base decoding and result building.
func TestSeedScaleWalk(t *testing.T) {
	if os.Getenv("BREEZE_BACKUP_ACCEPTANCE") != "1" {
		t.Skip("large backup fixture")
	}
	raw, ok := os.LookupEnv("BREEZE_BACKUP_ACCEPTANCE_FILES")
	if !ok {
		raw = "2000000"
	}
	counts, err := seedScaleCounts(raw)
	if err != nil {
		t.Fatal(err)
	}
	parent := os.Getenv("BREEZE_BACKUP_ACCEPTANCE_DIR")
	if parent == "" {
		parent = t.TempDir()
	}
	parent, err = filepath.Abs(parent)
	if err != nil {
		t.Fatal(err)
	}
	for _, count := range counts {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			dir, err := os.MkdirTemp(parent, "walk-")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				if err := os.RemoveAll(dir); err != nil {
					t.Error(err)
				}
			})
			t.Chdir(dir)
			root := filepath.Join(dir, seedScaleRoot)
			seedScaleFixture(t, root, count, 0, 0)
			// The design projects 1.3 GB of walk records at five million files.
			workspace, err := openWalkSpool(filepath.Join(dir, "journal"), uint64(count)*260)
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := workspace.Close(); err != nil {
					t.Error(err)
				}
			}()
			sink := newWalkSink(workspace.Dir, 0)
			after := measureWalkHeap(t, sink, root, count)
			if count >= 2000000 && after > uint64(count)*64 {
				t.Fatalf("AfterWalk %d > 64 B/file", after)
			}
		})
	}
}

func TestWalkHeapGrowth(t *testing.T) {
	measure := func(n int) uint64 {
		root, read := corpusListing(t, n)
		sink := newWalkSink(testSpool(t), 1<<20)
		sink.options.read = read
		return measureWalkHeap(t, sink, root, n)
	}
	small := measure(20000)
	large := measure(40000)
	if large > small+64*20000 {
		t.Fatalf("AfterWalk grew from %d to %d", small, large)
	}
}

func measureWalkHeap(t *testing.T, sink *walkSink, root string, n int) uint64 {
	t.Helper()
	if _, err := new(BackupManager).walkBackupFiles(t.Context(), []string{root}, nil, nil, sink); err != nil {
		t.Fatal(err)
	}
	if err := sink.finish(); err != nil {
		t.Fatal(err)
	}
	if sink.seq < uint64(n) || (n >= 2000000 || sink.options.read != nil) && !sink.sorted.Spilled() {
		t.Fatalf("walked %d, spilled %v", sink.seq, sink.sorted.Spilled())
	}
	runtime.GC()
	after := seedScaleHeap()
	runtime.KeepAlive(sink)
	t.Logf("AfterWalk %d bytes for %d files", after, n)
	return after
}
