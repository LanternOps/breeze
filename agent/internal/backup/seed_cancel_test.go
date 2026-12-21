package backup

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path"
	"testing"
	"testing/synctest"
	"time"
)

type seedBlockedPUT struct {
	stop    func()
	started bool
}

func (s *seedBlockedPUT) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method != http.MethodPut {
		return (seedScaleTransport{}).RoundTrip(r)
	}
	s.started = true
	if err := r.Body.Close(); err != nil {
		return nil, err
	}
	if s.stop != nil {
		s.stop()
	}
	<-r.Context().Done()
	return nil, r.Context().Err()
}

func TestSeedLargeUploadCancel(t *testing.T) {
	for _, reason := range []string{"stop_requested", "hard_stop"} {
		t.Run(reason, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f, err := os.CreateTemp(t.TempDir(), "large")
				if err != nil {
					t.Fatal(err)
				}
				if err := errors.Join(seedScaleSparse(f, 8<<30), f.Close()); err != nil {
					t.Fatal(err)
				}
				rt := &seedBlockedPUT{}
				writer := newParallelWriter(t, rt)
				// A parent timeout releases the blocked PUT even if dispatch stops cancelling.
				ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
				defer cancel()
				stopAt := time.Now()
				b := &SeedBlock{}
				if reason == "hard_stop" {
					stopAt = stopAt.Add(time.Second)
					b.WindowClosesAt = &stopAt
				} else {
					ctx = WithSeedStop(ctx, func(stop func()) func() { rt.stop = stop; return func() {} })
				}
				d, finish := startSeedDispatch(ctx, b, writer)
				defer finish()
				defer d.watch()()
				_, err = writer.UploadWithDigest(d.work, f.Name(), path.Join(snapshotRootDir, writer.SnapshotID(), snapshotFilesDir, "large"))
				if !rt.started || !errors.Is(err, context.Canceled) || d.interrupted() != reason || time.Since(stopAt) < 0 || time.Since(stopAt) > 5*time.Second {
					t.Fatalf("started=%t elapsed=%s reason=%q err=%v", rt.started, time.Since(stopAt), d.interrupted(), err)
				}
			})
		})
	}
}
