package backup

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

// #11014 item 3: a selection the storage session cannot carry at the rate the
// run is actually uploading gets one warning, not a failure.
func TestWindowForecast(t *testing.T) {
	const GiB = int64(1) << 30
	start := time.Date(2026, 11, 4, 0, 0, 0, 0, time.UTC)

	cases := []struct {
		name      string
		hasLimit  bool
		left      time.Duration // session time left at the check
		planned   int64
		uploaded  int64 // bytes moved so far
		failed    int64 // planned bytes that failed and will not be sent
		elapsed   time.Duration
		noJournal bool
		wantWarn  bool
		wantNext  string
	}{
		// 2.4 TB at ~30 MB/s needs ~22 h; 20 h left → warn.
		{name: "multi-TB selection outruns the window", hasLimit: true, left: 20 * time.Hour,
			planned: 2400 * GiB, uploaded: 27 * GiB, elapsed: 15 * time.Minute, wantWarn: true, wantNext: "resume from this run's checkpoint"},
		{name: "without a checkpoint journal the next run starts over", hasLimit: true, left: 20 * time.Hour, noJournal: true,
			planned: 2400 * GiB, uploaded: 27 * GiB, elapsed: 15 * time.Minute, wantWarn: true, wantNext: "starts this selection again"},
		// 2.4 TB planned but 2.3 TB of it failed (e.g. locked files): what is
		// left fits, so no warning.
		{name: "failed files shrink what is left", hasLimit: true, left: 20 * time.Hour,
			planned: 2400 * GiB, uploaded: 27 * GiB, failed: 2300 * GiB, elapsed: 15 * time.Minute},
		{name: "fits comfortably", hasLimit: true, left: 20 * time.Hour,
			planned: 100 * GiB, uploaded: 27 * GiB, elapsed: 15 * time.Minute},
		// Too little observed to trust a rate.
		{name: "not enough upload time observed yet", hasLimit: true, left: 20 * time.Hour,
			planned: 2400 * GiB, uploaded: 1 * GiB, elapsed: 2 * time.Minute},
		{name: "nothing uploaded yet", hasLimit: true, left: 20 * time.Hour,
			planned: 2400 * GiB, uploaded: 0, elapsed: time.Hour},
		// An unbrokered destination has no session deadline to measure against.
		{name: "no session window", hasLimit: false,
			planned: 2400 * GiB, uploaded: 27 * GiB, elapsed: 15 * time.Minute},
		{name: "nothing planned for upload", hasLimit: true, left: 20 * time.Hour,
			planned: 0, uploaded: 27 * GiB, elapsed: 15 * time.Minute},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			now := start
			f := &windowForecast{now: func() time.Time { return now }, resumable: !c.noJournal}
			if c.hasLimit {
				f.timeLeft = func() time.Duration { return c.left }
			}
			f.begin(c.planned)
			f.putActivity(true)
			now = start.Add(c.elapsed)
			msg := f.check(c.uploaded, c.failed)
			if c.wantWarn != (msg != "") {
				t.Fatalf("check() = %q, want warning=%v", msg, c.wantWarn)
			}
			if !c.wantWarn {
				return
			}
			if !strings.Contains(msg, "storage session") || !strings.Contains(msg, c.wantNext) {
				t.Fatalf("warning should name the window it will not fit and say %q: %q", c.wantNext, msg)
			}
			// One warning per run.
			now = now.Add(time.Hour)
			if again := f.check(c.uploaded*4, c.failed); again != "" {
				t.Fatalf("second check warned again: %q", again)
			}
		})
	}
}

// windowedIssuer is a brokered writer whose storage session has already run
// out of time, so the first forecast after an upload must warn.
type windowedIssuer struct {
	*plannedIssuer
}

func (p *windowedIssuer) TimeUntilDeadline() time.Duration { return -time.Second }

// The forecast's warning reaches the job's Warning (persisted server-side to
// the job's error_log) and the run still completes: a run that will not fit
// its window is partial work carried forward, not a failure.
func TestRunBackup_WindowForecastWarningReachesJob(t *testing.T) {
	restore := setWindowForecastMinElapsedForTest(0)
	defer restore()

	src := t.TempDir()
	for _, name := range []string{"a.txt", "b.txt", "c.txt"} {
		createTempFile(t, src, name, "content of "+name)
	}
	p := &windowedIssuer{&plannedIssuer{fakeIssuer: newFakeIssuer(brokeredIssuedID)}}
	job, err := brokeredManager(p, src, t.TempDir(), testJobID).RunBackupContext(context.Background(), nil)
	if err != nil {
		t.Fatalf("RunBackupContext: %v", err)
	}
	if job.Status != "completed" {
		t.Fatalf("status = %q, want completed", job.Status)
	}
	if !strings.Contains(job.Warning, "unlikely to finish") {
		t.Fatalf("job warning %q does not carry the window forecast", job.Warning)
	}
	if n := strings.Count(job.Warning, "unlikely to finish"); n != 1 {
		t.Fatalf("forecast warned %d times, want once: %q", n, job.Warning)
	}
}

func TestWindowForecastSeedSlice(t *testing.T) {
	defer setWindowForecastMinElapsedForTest(0)()
	// The seed state, inventory, and manifest all reserve the greater of
	// 1 GiB or 2% of the volume. Give every probe the same test volume.
	oldCheck, oldParent, oldSpool := checkSeedSpace, seedParentFreeSpace, fileSpoolFreeSpace
	t.Cleanup(func() { checkSeedSpace, seedParentFreeSpace, fileSpoolFreeSpace = oldCheck, oldParent, oldSpool })
	free := func(string) (uint64, uint64, error) { return 8 << 30, 100 << 30, nil }
	seedParentFreeSpace, fileSpoolFreeSpace = free, free
	checkSeedSpace = func(dir *os.Root, need uint64) error {
		return extsort.CheckSpace(dir.Name(), need, free)
	}
	s := newSeriesServer(t, 1)
	settledFile(t, s.root, "large", strings.Repeat("x", 4<<20))
	job, err := s.run(t, 1, "paced")
	if err != nil || job.Snapshot == nil || job.FilesBackedUp != 1 {
		t.Fatalf("expected one file checkpointed: %v, %v", job, err)
	}
	if strings.Contains(job.Warning, "unlikely to finish") {
		t.Fatalf("warning for normal slice end: %q", job.Warning)
	}
}

func TestWindowForecastActiveTime(t *testing.T) {
	now := time.Now()
	f := &windowForecast{now: func() time.Time { return now }, timeLeft: func() time.Duration { return time.Hour }}
	f.begin(100 << 20)
	now = now.Add(time.Hour)
	f.putActivity(true)
	now = now.Add(5 * time.Minute)
	f.putActivity(true)
	now = now.Add(5 * time.Minute)
	f.putActivity(false)
	f.putActivity(false)
	now = now.Add(time.Hour)
	if msg := f.check(1<<20, 0); msg != "" {
		t.Fatalf("early warning: %s", msg)
	}
	f.putActivity(true)
	now = now.Add(5 * time.Minute)
	if msg := f.check(25<<20, 0); msg != "" {
		t.Fatalf("should fit: %s", msg)
	}
	f.putActivity(false)
	f.timeLeft = func() time.Duration { return 44 * time.Minute }
	if msg := f.check(25<<20, 0); !strings.Contains(msg, "45m0s") {
		t.Fatalf("want 45 minutes, got %s", msg)
	}
}

func TestWindowForecastConcurrentPuts(t *testing.T) {
	now := time.Now()
	f := &windowForecast{now: func() time.Time { return now }}
	started, done := make(chan struct{}, 64), make(chan struct{}, 64)
	stop := make(chan struct{})
	for range 64 {
		go func() {
			f.putActivity(true)
			started <- struct{}{}
			<-stop
			_ = f.uploadTime()
			f.putActivity(false)
			done <- struct{}{}
		}()
	}
	for range 64 {
		<-started
	}
	now = now.Add(time.Minute)
	close(stop)
	for range 64 {
		<-done
	}
	if f.active != 0 || f.elapsed != time.Minute {
		t.Fatalf("active=%d elapsed=%v", f.active, f.elapsed)
	}
}
