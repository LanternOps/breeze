package backup

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/wire"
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

// Getrusage/PeakWorkingSetSize expose process high water, so RSS is
// cumulative through each phase. Heap and workspace peaks are sampled
// within each phase, including both endpoints. The private copy can
// disappear between ticks. Measure its exact size inside the provider.
type seedScalePhase struct {
	HeapBytes, PeakHeapBytes, PeakRSSBytes    uint64
	PeakWorkspaceBytes, PeakManifestCopyBytes int64
	Seconds                                   float64
	HeapPassed, RSSPassed                     bool
}

func seedScaleWorkspaceBytes(workspace string) (int64, error) {
	var size int64
	probeErr := filepath.WalkDir(workspace, func(name string, e fs.DirEntry, err error) error {
		if err == nil && !e.IsDir() {
			var info fs.FileInfo
			if info, err = e.Info(); err == nil {
				size += info.Size()
			}
		}
		if seedScaleEntryGone(err, runtime.GOOS) {
			return nil
		} // a just-merged run
		return err
	})
	return size, probeErr
}

// seedScaleEntryGone: the backup removed the entry during the probe, or, on
// Windows, is removing or replacing it at this moment (#14864).
func seedScaleEntryGone(err error, goos string) bool {
	return os.IsNotExist(err) || goos == "windows" && errors.Is(err, syscall.Errno(winErrSharingViolation))
}

func TestSeedScaleEntryGone(t *testing.T) {
	sharing := &fs.PathError{Op: "open", Path: "run", Err: syscall.Errno(winErrSharingViolation)}
	for _, tc := range []struct {
		err  error
		goos string
		want bool
	}{
		{&fs.PathError{Op: "open", Path: "run", Err: fs.ErrNotExist}, "linux", true},
		{sharing, "windows", true},
		{sharing, "linux", false}, // another error has this number there
		{&fs.PathError{Op: "open", Path: "run", Err: fs.ErrPermission}, "windows", false},
		{nil, "windows", false},
	} {
		if got := seedScaleEntryGone(tc.err, tc.goos); got != tc.want {
			t.Errorf("%v on %s: %v, want %v", tc.err, tc.goos, got, tc.want)
		}
	}
}

func measureSeedScalePhase(t *testing.T, workspace string, run func()) seedScalePhase {
	t.Helper()
	var phase seedScalePhase
	var probeErr error
	sample := func() {
		phase.HeapBytes = seedScaleHeap()
		phase.PeakHeapBytes = max(phase.HeapBytes, phase.PeakHeapBytes)
		if workspace == "" || probeErr != nil {
			return
		}
		var size int64
		size, probeErr = seedScaleWorkspaceBytes(workspace)
		phase.PeakWorkspaceBytes = max(phase.PeakWorkspaceBytes, size)
	}
	sample()
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				sample()
			case <-stop:
				return
			}
		}
	}()
	start := seedScaleNow()
	func() {
		defer func() { close(stop); <-done }()
		run()
	}()
	phase.Seconds = seedScaleSeconds(start, seedScaleNow())
	sample()
	if probeErr != nil {
		t.Fatal(probeErr)
	}
	phase.PeakRSSBytes = seedScaleRSSBytes()
	return phase
}

type seedScaleResult struct {
	Slices                                                    []seedScaleSlice `json:",omitempty"`
	Pass, Variant                                             string
	Planned, PlanWindows, Resumed, Descriptors, ResultEntries int
	Spilled, DiskFull, MemoryPassed                           bool
	ResultIndexBytes                                          int64
	AfterResult                                               seedScalePhase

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
	seedScaleManifest
}

func (r seedScaleResult) uploads() int { return r.Files - r.BaseFiles*r.UnchangedPercent/100 }

func (r *seedScaleResult) phases() []*seedScalePhase {
	phases := []*seedScalePhase{&r.AfterWalk, &r.AfterBaseDecode, &r.AfterSnapshot, &r.AfterJournalReload}
	if !r.DiskFull {
		phases = append(phases, &r.AfterResult)
	}
	return phases
}

func (r *seedScaleResult) evaluate(t *testing.T) {
	t.Helper()
	for _, phase := range r.phases() {
		if phase.HeapBytes == 0 || phase.PeakRSSBytes == 0 || phase.Seconds <= 0 {
			t.Fatalf("missing phase measurement: %+v", *r)
		}
		r.PeakHeapBytes = max(r.PeakHeapBytes, phase.PeakHeapBytes)
		r.PeakRSSBytes = max(r.PeakRSSBytes, phase.PeakRSSBytes)
	}
	if r.JournalBytes <= 0 || r.DiskFull && r.JournalEntries != 0 || !r.DiskFull && (r.JournalEntries != r.uploads() || r.ManifestBytes <= 0) {
		t.Fatalf("incomplete measurement: %+v", *r)
	}
	r.withinBudget()
}

func (r *seedScaleResult) withinBudget() bool {
	if growth := r.AfterBaseDecode.HeapBytes; growth > r.AfterWalk.HeapBytes {
		r.BaseManifestShare = float64(growth-r.AfterWalk.HeapBytes) / float64(r.PeakHeapBytes)
	}
	// Use the 2M budget until 5M.
	r.HeapLimitBytes, r.RSSLimitBytes = 1<<30, 1536<<20
	if r.Files >= 5_000_000 {
		r.HeapLimitBytes, r.RSSLimitBytes = 2<<30, 3<<30
	}
	r.ManifestLimitBytes = 1536 << 20
	r.HeapPassed = r.PeakHeapBytes <= r.HeapLimitBytes
	r.RSSPassed = r.PeakRSSBytes <= r.RSSLimitBytes
	r.ManifestPassed = r.ManifestBytes <= r.ManifestLimitBytes
	if r.Segmented {
		// No object may be larger than a reader accepts, whatever the total.
		r.ManifestPassed = r.seedScaleManifest.passed()
	}
	for _, phase := range r.phases() {
		phase.HeapPassed = phase.PeakHeapBytes <= r.HeapLimitBytes
		phase.RSSPassed = phase.PeakRSSBytes <= r.RSSLimitBytes
	}
	r.MemoryPassed = r.HeapPassed && r.RSSPassed
	return r.MemoryPassed
}

func (r seedScaleResult) passed() bool { return r.MemoryPassed && r.ManifestPassed }

func TestSeedScaleVerdicts(t *testing.T) {
	for _, n := range []int{20_000, 2_000_000, 4_999_999, 5_000_000} {
		r := seedScaleResult{Files: n, ManifestPassed: true}
		if r.passed() {
			t.Errorf("%d files accepted over memory limit", n)
		}
		r.MemoryPassed, r.ManifestPassed = true, false
		if r.passed() {
			t.Errorf("%d files accepted with an unreadable manifest", n)
		}
		r.ManifestPassed = true
		if !r.passed() {
			t.Errorf("%d files rejected within both budgets", n)
		}
	}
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

// BREEZE_BACKUP_ACCEPTANCE_PASS=streaming (default), legacy or seed.
// Seed uses one fresh process per slice, sharing the size's timeout equally.
// BREEZE_BACKUP_ACCEPTANCE_VARIANT=standard (default), resumed, shadow-paths,
// unique-descriptor, or nearly-full-disk (streaming preflight only).
// BREEZE_BACKUP_ACCEPTANCE_SEGMENTS=off runs without the segmented manifest.
// The gzip ratio of the generated names is far better than that of real ones:
// TestManifestSegmentRatio measures that.
// From agent/, allow more than the sum of all child timeouts (default 2 x 3h):
// BREEZE_BACKUP_ACCEPTANCE=1 go test -count=1 -v -run '^TestSeedScale$' -timeout 7h ./internal/backup
func TestSeedScale(t *testing.T) {
	if os.Getenv("BREEZE_BACKUP_ACCEPTANCE") != "1" {
		t.Skip("seed mode uses BREEZE_BACKUP_ACCEPTANCE_PASS=seed; parent timeout must exceed total child timeouts; run " + seedScaleCommand)
	}
	raw, ok := os.LookupEnv("BREEZE_BACKUP_ACCEPTANCE_FILES")
	if !ok {
		raw = "2000000,5000000"
	}
	counts, err := seedScaleCounts(raw)
	if err != nil {
		t.Fatal(err)
	}
	seed := os.Getenv("BREEZE_BACKUP_ACCEPTANCE_PASS") == "seed"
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
	// A fresh process for each size or slice, even for a single size. RSS cannot be reset.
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
			if seed && (count < 3 || percent != 0 || base != min(count, 2_000_000)) {
				t.Fatal("seed requires >=3 files and generates its own bases")
			}
			if child == "" {
				r = runSeedScaleChild(t, count, base, timeout)
			} else {
				t.Chdir(child)
				if seed {
					r = measureSeedSlice(t, count)
				} else {
					r = measureSeedScale(t, count, base, percent)
				}
			}
			if r.Files != count || r.BaseFiles != base || r.UnchangedPercent != percent {
				t.Fatal("wrong child parameters")
			}
			if child != "" && !seed {
				r.evaluate(t)
			}
		}) {
			return
		}
		if r.Files == 0 {
			t.Fatal("missing scale measurement")
		}
		results = append(results, r)
		if child == "" && !r.passed() {
			t.Errorf("W08 budget exceeded at %d files (memory passed=%t, manifest passed=%t)", r.Files, r.MemoryPassed, r.ManifestPassed)
		}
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
	if os.Getenv("BREEZE_BACKUP_ACCEPTANCE_PASS") == "seed" {
		r := seedScaleResult{Files: count, BaseFiles: base, Pass: "seed"}
		var baseEntries int64
		for ordinal := 1; ordinal <= closingSlice; ordinal++ {
			child := invokeScaleChild(t, dir, count, timeout/closingSlice, ordinal)
			if len(child.Slices) != 1 || child.Slices[0].Ordinal != ordinal {
				t.Fatal("missing slice measurement")
			}
			s := child.Slices[0]
			s.checkEntries(t, baseEntries)
			baseEntries = s.Entries
			r.Slices = append(r.Slices, s)
			r.PeakHeapBytes = max(r.PeakHeapBytes, s.PeakHeapBytes)
			r.PeakRSSBytes = max(r.PeakRSSBytes, s.PeakRSSBytes)
			if s.ManifestBytes >= r.ManifestBytes {
				r.ManifestBytes, r.seedScaleManifest = s.ManifestBytes, s.seedScaleManifest
			}
		}
		r.withinBudget()
		return r
	}
	return invokeScaleChild(t, dir, count, timeout, 0)
}

func invokeScaleChild(t *testing.T, dir string, count int, timeout time.Duration, ordinal int) seedScaleResult {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	tmp := filepath.Join(dir, "result.json")
	cmd := exec.CommandContext(t.Context(), exe, "-test.run=^TestSeedScale$", "-test.timeout="+timeout.String())
	cmd.Env = append(os.Environ(), fmt.Sprintf("BREEZE_BACKUP_ACCEPTANCE_FILES=%d", count), "BREEZE_BACKUP_ACCEPTANCE_CHILD_DIR="+dir, "BREEZE_BACKUP_ACCEPTANCE_OUT="+tmp,
		fmt.Sprintf("BREEZE_BACKUP_ACCEPTANCE_ORDINAL=%d", ordinal), "TMPDIR="+dir, "TEMP="+dir, "TMP="+dir)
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
	length := 40
	if os.Getenv("BREEZE_BACKUP_ACCEPTANCE_VARIANT") == "shadow-paths" {
		length = seedScaleShadowRoot
	}
	root += strings.Repeat("x", max(0, length-len(root)))
	r := seedScaleResult{Files: count, BaseFiles: baseCount, RootLength: len(root), UnchangedPercent: percent,
		Pass: os.Getenv("BREEZE_BACKUP_ACCEPTANCE_PASS"), Variant: os.Getenv("BREEZE_BACKUP_ACCEPTANCE_VARIANT")}
	switch r.Pass {
	case "":
		r.Pass = "streaming"
	case "legacy", "streaming":
	default:
		t.Fatalf("unknown acceptance pass %q", r.Pass)
	}
	switch r.Variant {
	case "":
		r.Variant = "standard"
	case "standard", "resumed", "unique-descriptor", "shadow-paths":
	case "nearly-full-disk":
		if r.Pass != "streaming" {
			t.Fatal("nearly-full-disk needs a streaming workspace")
		}
	default:
		t.Fatalf("unknown acceptance variant %q", r.Variant)
	}
	att := seedScaleFixture(t, root, count, baseCount, percent)
	seedScaleSnapshot(t, root, att, &r)
	// The writer and snapshot have gone out of scope. Reload is a separate
	// measurement. The OS peak is cumulative, even after a GC.
	runtime.GC()
	name := "completed.journal"
	if r.DiskFull {
		name = "seed.journal"
	}
	info, err := os.Stat(name)
	if err != nil {
		t.Fatal(err)
	}
	r.JournalBytes = info.Size()
	var reload streamRun
	workspace := ""
	if r.Pass == "streaming" {
		workspace = seedScaleOpen(t, &reload)
		defer seedScaleClose(t, &reload)
	}
	r.AfterJournalReload = measureSeedScalePhase(t, workspace, func() {
		if r.Pass == "legacy" {
			loaded, err := readJournal(name)
			if err != nil {
				t.Fatal(err)
			}
			r.JournalEntries = len(loaded.entries)
			runtime.KeepAlive(loaded)
			return
		}
		loaded, resumed, err := openSpoolingJournal(testJournalPath(t, name), seedScaleIdentity, 24*time.Hour, reload.workspace, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer loaded.Abandon()
		if !resumed || loaded.replay == nil {
			t.Fatal("journal did not replay")
		}
		if err := loaded.replay.Drain(func(journalEntryLine) error { r.JournalEntries++; return nil }); err != nil {
			t.Fatal(err)
		}
	})
	r.JournalLoadSeconds = r.AfterJournalReload.Seconds
	return r
}

func seedScaleHeap() uint64 {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return m.HeapInuse
}

func seedScaleOpen(t *testing.T, run *streamRun) string {
	dir, err := filepath.Abs("staging")
	if err != nil {
		t.Fatal(err)
	}
	run.workspace, err = openFileSpool(dir, 0, nil, run.spill)
	if err != nil {
		t.Fatal(err)
	}
	return run.workspace.path
}

func seedScaleClose(t *testing.T, run *streamRun) {
	if err := run.close(); err != nil {
		t.Error(err)
	}
}

func seedScaleSnapshot(t *testing.T, root string, att *BaseAttestation, r *seedScaleResult) {
	p := newSeedScaleProvider(t)
	defer p.Close()
	mgr := NewBackupManager(BackupConfig{Paths: []string{root}, Provider: p})
	if r.Variant == "resumed" {
		seedScaleJournal(t, root, p.SnapshotID(), r)
	}
	var stream streamRun
	stream.result.limits = seedScaleLimits(t)
	workspace := ""
	if r.Pass == "streaming" {
		workspace = seedScaleOpen(t, &stream)
		defer seedScaleClose(t, &stream)
	}
	runtime.GC()
	var files []backupFile
	var base *Snapshot
	var snap *Snapshot
	var err error
	r.AfterWalk = measureSeedScalePhase(t, workspace, func() {
		if r.Pass == "legacy" {
			files, err = mgr.collectBackupFiles()
			if err != nil {
				t.Fatal(err)
			}
			if r.Variant == "unique-descriptor" {
				for i := range files {
					files[i].sd = seedScaleDescriptor(i)
				}
			}
			if r.Variant == "shadow-paths" {
				for i := range files {
					files[i].originalPath = seedScaleLivePath(files[i].snapshotPath)
				}
			}
			return
		}
		stream.walk = newWalkSink(stream.workspace.Dir, 0)
		if _, err := mgr.walkBackupFiles(t.Context(), []string{root}, nil, nil, stream.walk); err != nil {
			t.Fatal(err)
		}
		if err := stream.walk.finish(); err != nil {
			t.Fatal(err)
		}
		if r.Variant == "unique-descriptor" || r.Variant == "shadow-paths" {
			// Inject synthetic NTFS metadata or live paths after the real OS walk on
			// every platform. The extra walk sort is charged to these variants only.
			raw := stream.walk
			stream.walk = newWalkSink(stream.workspace.Dir, 0)
			i := 0
			err := raw.drain(func(f backupFile) error {
				if r.Variant == "shadow-paths" {
					f.originalPath = seedScaleLivePath(f.snapshotPath)
				} else {
					f.sd = seedScaleDescriptor(i)
				}
				i++
				return stream.walk.add(f)
			})
			if err = errors.Join(err, raw.sorted.Close(), stream.walk.finish()); err != nil {
				t.Fatal(err)
			}
		}
	})
	r.WalkSeconds = r.AfterWalk.Seconds
	r.AfterBaseDecode = measureSeedScalePhase(t, workspace, func() {
		var reason string
		if r.Pass == "legacy" {
			base, reason = fetchServerOwnedBase(t.Context(), p, seedScaleBase, seedScaleIdentity, att)
			if base == nil || len(base.Files) != r.BaseFiles {
				t.Fatalf("expected %d base files: %s", r.BaseFiles, reason)
			}
			return
		}
		stream.base, reason, err = stream.workspace.baseOptions(0).server(t.Context(), p, seedScaleBase, seedScaleIdentity, att)
		if err != nil || stream.base == nil || stream.base.count != uint64(r.BaseFiles) {
			t.Fatalf("expected %d base files: %s %v", r.BaseFiles, reason, err)
		}
	})
	restore := setJournalRemoveFnForTest(func(name string) error { return os.Rename(name, "completed.journal") })
	defer restore()
	r.AfterSnapshot = measureSeedScalePhase(t, workspace, func() {
		var j *snapshotJournal
		switch {
		case r.Variant != "resumed":
			j, _, err = createFreshJournalWithID(testJournalPath(t, "seed.journal"), seedScaleIdentity, p.SnapshotID())
			if j != nil {
				// A fresh brokered journal is already bound to the issued
				// ID. As in openSpoolingJournal, suppress in-memory indexes.
				j.appendOnly = r.Pass == "streaming"
			}
		case r.Pass == "legacy":
			j, _, err = openSnapshotJournalAt(testJournalPath(t, "seed.journal"), seedScaleIdentity, 24*time.Hour)
		default:
			j, _, err = openSpoolingJournal(testJournalPath(t, "seed.journal"), seedScaleIdentity, 24*time.Hour, stream.workspace, 0)
		}
		if err != nil {
			t.Fatal(err)
		}
		if r.Pass == "legacy" {
			snap, err = createSnapshotWithProgress(t.Context(), p, files, nil, j, base, nil, withRunIdentity(seedScaleIdentity))
		} else {
			if r.Variant == "nearly-full-disk" {
				// Simulate exhaustion at the post-walk preflight without filling a disk.
				stream.workspace.free = func(string) (uint64, uint64, error) { return (10 << 30) / 50, 10 << 30, nil }
			}
			snap, err = createStreamingSnapshot(t.Context(), stream.workspace, streamPass{provider: p, journal: j}, stream.walk, stream.base, nil, nil, &stream.result, withRunIdentity(seedScaleIdentity))
		}
		if r.Variant == "nearly-full-disk" {
			if !errors.Is(err, extsort.ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: ") || p.manifestBytes.Load() != 0 || p.planned != 0 {
				t.Fatalf("expected disk_full before publication, got %v", err)
			}
			r.DiskFull = true
			return
		}
		if err != nil {
			t.Fatal(err)
		}
	})
	r.Planned, r.PlanWindows = p.planned, p.windows
	r.ManifestBytes, r.seedScaleManifest = p.manifestBytes.Load(), p.manifest
	r.AfterSnapshot.PeakManifestCopyBytes = p.copyBytes.Load()
	if r.DiskFull {
		return
	}
	if r.Pass == "legacy" && p.windows != 1 {
		t.Fatalf("PrepareUploads called %d times, want one plan even when empty", p.windows)
	}
	if p.planned != r.uploads()-r.Resumed {
		t.Fatalf("PrepareUploads planned %d files, want %d", p.planned, r.uploads()-r.Resumed)
	}
	if snap.BaseSnapshotID != seedScaleBase {
		t.Fatal("missing base")
	}
	// The walker also emits directories whose ownership, mode or ACL
	// must survive restore. They belong in the index but never in a PUT plan.
	walked := len(files)
	if stream.walk != nil {
		walked = int(stream.walk.seq)
	}
	r.Descriptors = len(snap.SecurityDescriptors)
	if r.Variant == "unique-descriptor" && r.Descriptors != walked {
		t.Fatalf("only %d distinct security descriptors", r.Descriptors)
	}
	r.AfterResult = measureSeedScalePhase(t, workspace, func() {
		if r.Pass == "legacy" {
			r.ResultEntries = len(snap.Files)
			var size seedScaleCounter
			enc := json.NewEncoder(&size)
			for i := range snap.Files {
				if err := enc.Encode(&snap.Files[i]); err != nil {
					t.Fatal(err)
				}
			}
			r.ResultIndexBytes = int64(size) + 1
			return
		}
		// Mirror the command's index decision while the manifest reader is open.
		// The command package owns final envelope serialization and fitting.
		stream.consume = func(_ *BackupJob, _ error, index ResultFileIndex) {
			r.ResultEntries, r.ResultIndexBytes, r.Spilled = index.Len(), index.EncodedLen(), index.Spilled()
			if !r.Spilled && r.ResultIndexBytes <= wire.CommandResultBudget {
				var size seedScaleCounter
				if err := index.WriteJSON(&size); err != nil || int64(size) != r.ResultIndexBytes {
					t.Fatalf("invalid result index size %d: %v", size, err)
				}
			}
		}
		stream.deliver(&BackupJob{Snapshot: snap}, nil)
	})
	if walked < r.Files || r.ResultEntries != walked || r.ResultIndexBytes <= 2 {
		t.Fatalf("incomplete result: %+v", *r)
	}
	runtime.KeepAlive(base)
	runtime.KeepAlive(snap)
}

type seedScaleCounter int64

func (n *seedScaleCounter) Write(p []byte) (int, error) {
	*n += seedScaleCounter(len(p))
	return len(p), nil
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
