package backup

import (
	"context"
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
	for slice := 1; slice <= 3; slice++ {
		if slice > 1 {
			now = now.Add(24 * time.Hour)
			c.dispatch = progressCheckpoint(t, &now, session).dispatch
			c.dispatch.priorRate = c.crashes.rate
			c.dispatch.deferred = c.crashes.deferred
		}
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
		if slice == 1 && len(c.coverage.Outstanding) > 0 {
			t.Fatal("retired before dedicated attempt")
		}
	}
	if len(done) != 50 {
		t.Fatal(len(done))
	}
	for _, key := range []string{"50", "51"} {
		if got, err := c.crashes.reason(key); err != nil || got != "too_large_for_session" {
			t.Fatalf("%s after three slices: %q %v", key, got, err)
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
