package storagesession

import (
	"bytes"
	"context"
	"net/http"
	"path"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type abortTransport struct {
	digestTransport
	cancel    context.CancelFunc
	remaining time.Duration
}

func (a *abortTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	switch path.Base(r.URL.Path) {
	case "part":
		a.cancel()
		return nil, context.Canceled
	case "multipart:abort":
		deadline, _ := r.Context().Deadline()
		a.remaining = time.Until(deadline)
	}
	return a.digestTransport.RoundTrip(r)
}

func TestMultipartAbortReserve(t *testing.T) {
	for _, tc := range []struct {
		name          string
		reserve, want time.Duration
	}{
		{"ordinary", 0, 30 * time.Second},
		{"short reserve", 3 * time.Second, 3 * time.Second},
		{"full reserve", 2 * time.Hour, 30 * time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				_, b := digestStore(t, "valid")
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				if tc.reserve != 0 {
					ctx = providers.WithSeedAbortTimeout(ctx, tc.reserve)
				}
				rt := &abortTransport{digestTransport: digestTransport{b}, cancel: cancel}
				client := &http.Client{Transport: rt}
				p := newTestWriteProvider(t, b, Options{ControlClient: client, StorageClient: client})
				_, err := p.uploadParts(ctx, bytes.NewReader([]byte("x")), objKey("files/data"), 1, 0, partSigning{bound: true})
				if err == nil || ctx.Err() == nil || len(b.callsFor("multipart:abort")) != 1 || rt.remaining != tc.want {
					t.Fatalf("upload err=%v, cancelled=%v, abort remaining=%s, want %s", err, ctx.Err(), rt.remaining, tc.want)
				}
			})
		})
	}
}
