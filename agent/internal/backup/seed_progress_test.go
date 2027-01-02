package backup

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func progressCheckpoint(t *testing.T, now *time.Time, session *admissionSession) *seedCheckpoint {
	t.Helper()
	dir, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = dir.Close() })
	crashes, err := openSeedCrashes(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = crashes.close() })
	end := now.Add(4 * time.Hour)
	a := newSeedAdmission(&SeedBlock{WindowClosesAt: &end}, session, func() time.Time { return *now })
	return &seedCheckpoint{dispatch: &seedDispatch{seedAdmission: a, work: t.Context()}, crashes: crashes}
}

func TestSeedFourHourConvergence(t *testing.T) {
	now := time.Unix(0, 0)
	session := &admissionSession{remaining: 8 * time.Hour}
	c := progressCheckpoint(t, &now, session)
	done := map[int]bool{}
	// One ordinary slice, then three full nights per large file.
	for slice := 1; slice <= 7; slice++ {
		if slice > 1 {
			now = now.Add(24 * time.Hour)
			c.dispatch = progressCheckpoint(t, &now, session).dispatch
			c.dispatch.priorRate = c.crashes.rate
			c.dispatch.deferred = c.crashes.deferred
		}
		c.coverage = SeedCoverage{Ordinal: slice}
		run := c.dispatch
		before := len(done)
		for i := range 52 {
			if done[i] {
				continue
			}
			size, duration := int64(50<<10), time.Second
			if i >= 50 {
				size = int64(i-49) << 30
				duration = time.Duration(5+5*(i-50)) * time.Hour
			}
			f := backupFile{sourcePath: fmt.Sprint(i), size: size}
			ok, err := c.selectFile(fileDecision{kind: slotUpload, file: f})
			if err == errSliceEnd {
				break
			}
			if err != nil {
				t.Fatal(err)
			}
			if !ok {
				continue
			}
			run.launch(size)
			remaining := run.deadline().Sub(now)
			now = now.Add(min(duration, remaining))
			if duration >= remaining {
				if !run.dedicated || remaining != 4*time.Hour {
					t.Fatal("partial dedicated allowance", remaining)
				}
				run.complete(size, -1, now)
				if err := c.settle(f, fileUploadOutcome{stopped: true}); err != nil {
					t.Fatal(err)
				}
				break
			}
			run.complete(size, size, now)
			done[i] = true
		}
		if err := c.crashes.saveAdmission(run.seedAdmission); err != nil {
			t.Fatal(err)
		}
		if slice == 1 && c.crashes.deferred != "50" {
			t.Fatal("lost first skipped file")
		}
		if len(done) == before && len(done) < 50 {
			t.Fatal("empty slice with small files left")
		}
		if got, want := len(c.coverage.Outstanding), (slice-1)/3; got != want {
			t.Fatalf("slice %d: %d outstanding, want %d", slice, got, want)
		}
	}
	if len(done) != 50 {
		t.Fatal(len(done))
	}
	for _, key := range []string{"50", "51"} {
		if got, err := c.crashes.reason(key); err != nil || got != "too_large_for_session" {
			t.Fatalf("%s after seven slices: %q %v", key, got, err)
		}
	}
}

// Simulate the logical transfer without allocating a 100 GiB fixture.
type fastSeedUpload struct {
	*checkpointSession
	now *time.Time
}

func (p *fastSeedUpload) UploadWithDigest(context.Context, string, string) (providers.UploadDigest, error) {
	*p.now = p.now.Add(1000 * time.Second)
	return providers.UploadDigest{Size: 100 << 30, SHA256: strings.Repeat("a", 64)}, nil
}

func TestSeedLargeAfterSmall(t *testing.T) {
	now := time.Unix(0, 0)
	c := progressCheckpoint(t, &now, &admissionSession{remaining: 8 * time.Hour})
	a := c.dispatch
	for range 7200 {
		if why := a.admit(50 << 10); why != "" {
			t.Fatal(why)
		}
		a.launch(50 << 10)
		now = now.Add(time.Second)
		a.complete(50<<10, 50<<10, now)
	}
	f := backupFile{sourcePath: "big", size: 100 << 30}
	ok, err := c.selectFile(fileDecision{kind: slotUpload, file: f})
	if err != nil || len(c.coverage.Outstanding) > 0 {
		t.Fatal("small-file bias", err, c.coverage.Outstanding)
	}
	if !ok {
		b := progressCheckpoint(t, &now, &admissionSession{remaining: 8 * time.Hour})
		b.dispatch.priorRate = a.rate()
		c.dispatch = b.dispatch
		ok, err = c.selectFile(fileDecision{kind: slotUpload, file: f})
	}
	if err != nil || !ok {
		t.Fatal("no attempt", err)
	}
	c.dispatch.launch(f.size)
	_, provider, _ := checkpointManager(t)
	uploader := fileUploader{seed: true, provider: &fastSeedUpload{provider, &now}}
	out := uploader.upload(t.Context(), fileUploadTask{file: f, backupPath: "files/big.gz"})
	if !out.committed() || out.stored.Size != f.size {
		t.Fatal("large upload", out)
	}
	c.dispatch.complete(f.size, out.stored.Size, now)
	if err := c.settle(f, out); err != nil {
		t.Fatal(err)
	}
	if c.dispatch.largeRate != float64(f.size)/1000 {
		t.Fatal("missing large transfer sample")
	}
	if why := c.dispatch.admit(1024); why != "" {
		t.Fatal("unused time", why)
	}
}

func TestSeedJumpDuringDedicated(t *testing.T) {
	now := time.Now()
	session := &admissionSession{remaining: 2 * time.Hour}
	c := progressCheckpoint(t, &now, session)
	a := c.dispatch
	a.span = time.Minute
	a.priorRate = 1
	if why := a.admit(100); why != "" || !a.dedicated {
		t.Fatal(why)
	}
	now = now.Add(time.Second)
	session.remaining = 0
	if err := c.settle(backupFile{sourcePath: "big"}, fileUploadOutcome{stopped: true}); err != nil || a.reason != "session_time" || len(c.coverage.Outstanding) > 0 {
		t.Fatal(err, a.reason, c.coverage.Outstanding)
	}
}

func TestSeedSkipPastEstimate(t *testing.T) {
	now := time.Unix(0, 0)
	c := progressCheckpoint(t, &now, &admissionSession{remaining: 8 * time.Hour})
	a := c.dispatch
	a.admit(1)
	a.launch(1)
	now = now.Add(time.Second)
	a.complete(1, 1, now)
	for _, size := range []int64{15000, 2} {
		ok, err := c.selectFile(fileDecision{kind: slotUpload, file: backupFile{size: size, sourcePath: fmt.Sprint(size)}})
		if err != nil || ok != (size == 2) {
			t.Fatal(size, ok, err)
		}
	}
}

func TestSeedRemainingClassStop(t *testing.T) {
	now := time.Unix(0, 0)
	c := progressCheckpoint(t, &now, &admissionSession{remaining: 8 * time.Hour})
	a := c.dispatch
	a.order = &seedOrder{}
	for _, size := range []int64{1, 16384, 32768} {
		a.order.countFile(size)
	}
	if ok, err := c.selectFile(fileDecision{kind: slotUpload, file: backupFile{size: 1, sourcePath: "1"}}); err != nil || !ok {
		t.Fatal(err)
	}
	a.launch(1)
	now = now.Add(time.Second)
	a.complete(1, 1, now)
	if _, err := c.selectFile(fileDecision{kind: slotUpload, file: backupFile{size: 16384, sourcePath: "16384"}}); err != errSliceEnd || a.reason != "slice_time" {
		t.Fatal("continued looking after last fitting class", err, a.reason)
	}
}

func TestSeedWindowAttempts(t *testing.T) {
	for _, tc := range []struct {
		name     string
		hours    []int
		duration time.Duration
	}{
		{"growing", []int{4, 4, 24}, 10 * time.Hour},
		{"reset", []int{4, 4, 7, 7, 7}, 30 * time.Hour},
		{"unpublished", []int{4, 4, 4}, 30 * time.Hour},
		{"boundary", []int{4, 4, 6}, 30 * time.Hour},
		{"session", []int{24}, 30 * time.Hour},
		{"pause", []int{4, -4, 4, 4}, 30 * time.Hour},
		{"opaque", []int{4, 4, 4}, 30 * time.Hour},
	} {
		t.Run(tc.name, func(t *testing.T) {
			now := time.Unix(0, 0)
			root, err := os.OpenRoot(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = root.Close() }()
			f := backupFile{sourcePath: "big", size: 1 << 30}
			for i, h := range tc.hours {
				crashes, err := openSeedCrashes(root)
				if err != nil {
					t.Fatal(err)
				}
				end := now.Add(time.Duration(max(h, -h)) * time.Hour)
				a := newSeedAdmission(&SeedBlock{WindowClosesAt: &end}, nil, func() time.Time { return now })
				a.deferred = crashes.deferred
				if i == 0 {
					a.deferred = "big"
				}
				c := &seedCheckpoint{dispatch: &seedDispatch{seedAdmission: a, work: t.Context()}, crashes: crashes, coverage: SeedCoverage{Ordinal: i + 1}}
				// Without a base or a committed file there is no checkpoint
				// to publish, so distinct attempts can share an ordinal.
				if tc.name == "unpublished" {
					c.coverage.Ordinal = 1
				}
				if ok, err := c.selectFile(fileDecision{file: f, kind: slotUpload}); !ok || err != nil || !a.dedicated {
					t.Fatal(i, ok, err)
				}
				a.launch(f.size)
				remaining := a.deadline().Sub(now)
				out := fileUploadOutcome{stopped: tc.duration >= remaining}
				now = now.Add(min(tc.duration, remaining))
				// A storage client may answer the cut-off with an error of its
				// own instead of the context's. The attempt still counts.
				if tc.name == "opaque" {
					out = fileUploadOutcome{err: errors.New("connection closed")}
					ctx, cancel := context.WithCancel(t.Context())
					cancel()
					c.dispatch.work = ctx
				}
				if h < 0 {
					now = end.Add(-time.Hour)
					ctx, cancel := context.WithCancel(t.Context())
					cancel()
					c.dispatch.work = ctx
				}
				if out.committed() {
					a.complete(f.size, f.size, now)
				} else {
					a.complete(f.size, -1, now)
				}
				if i == len(tc.hours)-1 && tc.duration < 24*time.Hour && a.files != 1 {
					t.Fatal("long window did not upload file")
				}
				if err := c.settle(f, out); err != nil {
					t.Fatal(err)
				}
				if err := crashes.saveAdmission(a); err != nil {
					t.Fatal(err)
				}
				want := ""
				if i == len(tc.hours)-1 && tc.duration > 24*time.Hour {
					want = "too_large_for_session"
				}
				got, err := crashes.reason("big")
				if closeErr := crashes.close(); closeErr != nil {
					t.Fatal(closeErr)
				}
				if got != want || err != nil {
					t.Fatalf("slice %d got %q want %q err %v", i+1, got, want, err)
				}
			}
		})
	}
}
