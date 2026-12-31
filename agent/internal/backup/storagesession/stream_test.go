package storagesession

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// StreamObject is DownloadContext without the file: the same bytes, retries
// and errors.
func TestStreamObjectMatchesDownload(t *testing.T) {
	data := bytes.Repeat([]byte("0123456789abcdef"), 1<<15)
	cases := []struct {
		name string
		// answer handles the n-th request for the object, or returns false.
		answer   func(n int, w http.ResponseWriter) bool
		attempts int // writers a stream asks for
		wantErr  error
		fails    bool
	}{
		{name: "whole", answer: func(int, http.ResponseWriter) bool { return false }, attempts: 1},
		{name: "connection lost halfway, then whole", attempts: 2, answer: func(n int, w http.ResponseWriter) bool {
			if n > 1 {
				return false
			}
			w.Header().Set("Content-Length", "524288")
			_, _ = w.Write(data[:len(data)/2])
			panic(http.ErrAbortHandler)
		}},
		{name: "refused once, then whole", attempts: 1, answer: func(n int, w http.ResponseWriter) bool {
			if n > 1 {
				return false
			}
			w.WriteHeader(http.StatusForbidden)
			return true
		}},
		{name: "always lost halfway", attempts: transientMaxAttempts, fails: true, answer: func(_ int, w http.ResponseWriter) bool {
			w.Header().Set("Content-Length", "524288")
			_, _ = w.Write(data[:len(data)/2])
			panic(http.ErrAbortHandler)
		}},
		{name: "missing", fails: true, wantErr: providers.ErrObjectNotFound, answer: func(_ int, w http.ResponseWriter) bool {
			w.WriteHeader(http.StatusNotFound)
			return true
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			noSleep(t)
			const key = "snapshots/s1/files/a"
			run := func(read func(p *Provider) error) (requests int, err error) {
				storage := newFakeStorage(t)
				storage.put(key, data)
				storage.setHook(func(w http.ResponseWriter, _ *http.Request) bool {
					requests++
					return tc.answer(requests, w)
				})
				cp := newFakeControlPlane(t, storage)
				p := newTestProvider(t, cp, testDescriptor(cp, time.Now()), Options{})
				err = read(p)
				return requests, err
			}

			dst := filepath.Join(t.TempDir(), "a")
			fileRequests, fileErr := run(func(p *Provider) error { return p.DownloadContext(t.Context(), key, dst) })
			var got bytes.Buffer
			attempts := 0
			streamRequests, streamErr := run(func(p *Provider) error {
				return p.StreamObject(t.Context(), key, func() io.Writer { attempts++; got.Reset(); return &got })
			})

			if (fileErr != nil) != tc.fails || (streamErr != nil) != tc.fails || fileRequests != streamRequests {
				t.Fatalf("file: %v (%d requests), stream: %v (%d requests)", fileErr, fileRequests, streamErr, streamRequests)
			}
			if tc.wantErr != nil && (!errors.Is(fileErr, tc.wantErr) || !errors.Is(streamErr, tc.wantErr)) {
				t.Errorf("file: %v, stream: %v, want %v", fileErr, streamErr, tc.wantErr)
			}
			if attempts != tc.attempts {
				t.Errorf("%d attempts, want %d", attempts, tc.attempts)
			}
			if !tc.fails {
				if file, err := os.ReadFile(dst); err != nil || !bytes.Equal(file, got.Bytes()) || !bytes.Equal(file, data) {
					t.Errorf("file %d bytes, stream %d, want %d (%v)", len(file), got.Len(), len(data), err)
				}
			}
		})
	}
}

func TestStreamObjectStopsWithTheSession(t *testing.T) {
	storage := newFakeStorage(t)
	storage.put("snapshots/s1/files/a", []byte("a"))
	cp := newFakeControlPlane(t, storage)
	p := newTestProvider(t, cp, testDescriptor(cp, time.Now()), Options{})
	p.Close()
	err := p.StreamObject(context.Background(), "snapshots/s1/files/a", func() io.Writer { return io.Discard })
	if !errors.Is(err, ErrSessionUnavailable) {
		t.Fatalf("err = %v", err)
	}
}
