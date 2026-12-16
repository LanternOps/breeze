package backup

import (
	"context"
	"fmt"
	"os"
	"path"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func TestSeedParallelRate(t *testing.T) {
	now := time.Unix(0, 0)
	a := newSeedAdmission(&SeedBlock{SliceMaxSeconds: 20}, nil, func() time.Time { return now })
	for range 8 {
		a.launch(100)
	}
	now = now.Add(2 * time.Second)
	for range 8 {
		a.complete(100, 100, now)
	}
	if a.rate() != 400 || a.cost(1) != 0.25 {
		t.Fatalf("rate %g cost %g", a.rate(), a.cost(1))
	}
	if reason := a.admit(4000); reason != "" {
		t.Fatal(reason)
	}
	a.launch(4000)
	if reason := a.admit(4000); reason != "slice_time" {
		t.Fatalf("ignored outstanding bytes: %q", reason)
	}
}

type countedSlicePlan struct {
	*timedSliceSession
	planned, largest int
}

func (*countedSlicePlan) SeedPlanLimit() int { return 100 }
func (p *countedSlicePlan) PrepareUploads(plan []providers.PlannedUpload) {
	p.planned += len(plan)
	p.largest = max(p.largest, len(plan))
}

func TestSeedTimePlanBound(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m, p, root := checkpointManager(t)
		s := &countedSlicePlan{timedSliceSession: &timedSliceSession{p}}
		m.config.Provider = s
		m.config.Seed.Block.SliceMaxSeconds = 12
		for i := range 240 {
			createTempFile(t, root, fmt.Sprintf("small-%03d", i), "abc")
		}
		job, err := m.RunBackupContext(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		waste := s.planned - int(p.puts.Load())
		if s.largest > uploadConcurrency*uploadWindowPerWorker || job.seedStopReason != "slice_time" || waste < 0 || waste > uploadConcurrency*uploadWindowPerWorker || p.puts.Load() < 64 {
			t.Fatalf("reason %s planned %d uploaded %d", job.seedStopReason, s.planned, p.puts.Load())
		}
	})
}

type reverseFailures struct {
	*checkpointSession
	release chan struct{}
}

func (p *reverseFailures) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	switch path.Base(key) {
	case "a.gz":
		select {
		case <-p.release:
		case <-ctx.Done():
			return providers.UploadDigest{}, ctx.Err()
		}
	case "b.gz":
		close(p.release)
	default:
		return p.checkpointSession.UploadWithDigest(ctx, local, key)
	}
	return providers.UploadDigest{}, &os.PathError{Op: "open", Path: local, Err: os.ErrPermission}
}

func TestSeedParallelOutstandingOrder(t *testing.T) {
	m, p, root := checkpointManager(t)
	m.config.Provider = &reverseFailures{p, make(chan struct{})}
	a := createTempFile(t, root, "a", "abc")
	b := createTempFile(t, root, "b", "abc")
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	job, err := m.RunBackupContext(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	got := job.Snapshot.Coverage.Outstanding
	if len(got) != 2 || got[0].Path != a || got[1].Path != b || job.FilesBackedUp != 1 {
		t.Fatalf("outstanding %v committed %d", got, job.FilesBackedUp)
	}
}
