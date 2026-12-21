package storagesession

import (
	"context"
	"errors"
	"io"
	"testing"
	"testing/synctest"
	"time"
)

// A synthetic multipart range. A second read stalls beyond the cancellation
// bound, so even a regression reads only one buffer of the 4 GiB part.
type seedHashSource struct {
	stop  context.CancelFunc
	reads int
}

func (r *seedHashSource) Read(p []byte) (int, error) {
	r.reads++
	if r.reads > 1 {
		time.Sleep(6 * time.Second)
		return 0, io.ErrUnexpectedEOF
	}
	if r.stop != nil {
		r.stop()
	} else {
		time.Sleep(time.Second)
		synctest.Wait()
	}
	clear(p)
	return len(p), nil
}

func TestSeedLargeHashCancel(t *testing.T) {
	for _, reason := range []string{"stop_requested", "hard_stop"} {
		t.Run(reason, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				src := &seedHashSource{}
				stopAt := time.Now()
				var ctx context.Context
				var cancel context.CancelFunc
				if reason == "stop_requested" {
					ctx, cancel = context.WithCancel(t.Context())
					src.stop = cancel
				} else {
					stopAt = stopAt.Add(time.Second)
					ctx, cancel = context.WithDeadline(t.Context(), stopAt)
				}
				defer cancel()
				size := int64(4 << 30)
				req := writeRequest{Size: &size}
				_, err := req.bind(ctx, src, "A", false)
				if src.reads != 1 || ctx.Err() == nil || !errors.Is(err, ctx.Err()) || time.Since(stopAt) < 0 || time.Since(stopAt) > 5*time.Second {
					t.Fatalf("reads=%d elapsed=%s err=%v", src.reads, time.Since(stopAt), err)
				}
			})
		})
	}
}
