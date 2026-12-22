package backup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/storagesession"
)

const parallelAbortReserve = 3 * time.Second

type parallelStopTransport struct {
	t                 *testing.T
	stop              func()
	started, canceled atomic.Int32
	aborted           chan string
}

func (s *parallelStopTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method == http.MethodPut {
		defer func() { _ = r.Body.Close() }()
		if s.started.Add(1) == 8 && s.stop != nil {
			s.stop()
		}
		<-r.Context().Done()
		s.canceled.Add(1)
		return nil, r.Context().Err()
	}
	if path.Base(r.URL.Path) == "multipart:abort" {
		deadline, ok := r.Context().Deadline()
		if !ok || time.Until(deadline) != parallelAbortReserve || r.Context().Err() != nil {
			s.t.Errorf("invalid multipart cleanup context: deadline remaining %v, err %v", time.Until(deadline), r.Context().Err())
		}
		var body struct{ Key string }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			return nil, err
		}
		s.aborted <- body.Key
	}
	return (seedScaleTransport{}).RoundTrip(r)
}

type parallelStopSession struct {
	*checkpointSession
	writer *storagesession.WriteProvider
	sparse string
}

func (s *parallelStopSession) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if strings.HasPrefix(path.Base(key), "blocked-") {
		// Exercise the real multipart writer without staging eight 101 MiB files.
		// The transport blocks at the first PUT, before reading any part bytes.
		return s.writer.UploadWithDigest(ctx, s.sparse, path.Join(snapshotRootDir, s.writer.SnapshotID(), snapshotFilesDir, path.Base(key)))
	}
	return s.checkpointSession.UploadWithDigest(ctx, local, key)
}

func TestSeedParallelStop(t *testing.T) {
	defer setUploadConcurrencyForTest(8)()
	for _, reason := range []string{"stop_requested", "hard_stop"} {
		t.Run(reason, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m, p, root := checkpointManager(t)
				want := map[string]bool{"new": true}
				for i := range 7 {
					name := fmt.Sprintf("saved-%d", i)
					createTempFile(t, root, name, "abc")
					want[name] = true
				}
				for i := range 16 {
					createTempFile(t, root, fmt.Sprintf("blocked-%02d", i), "longer")
				}
				f, err := os.CreateTemp(t.TempDir(), "multipart")
				if err != nil {
					t.Fatal(err)
				}
				if err := errors.Join(seedScaleSparse(f, 101<<20), f.Close()); err != nil {
					t.Fatal(err)
				}
				rt := &parallelStopTransport{t: t, aborted: make(chan string, 16)}
				writer := newParallelWriter(t, rt)
				m.config.Provider = &parallelStopSession{p, writer, f.Name()}
				b := m.config.Seed.Block
				b.ReserveSeconds, b.StopPublishSeconds, b.SliceMaxSeconds = 3, 15, 20
				ctx := t.Context()
				var untilStop time.Duration
				if reason == "stop_requested" {
					ctx = WithSeedStop(ctx, func(stop func()) func() { rt.stop = stop; return func() {} })
				} else {
					untilStop = 20 * time.Second
				}
				start := time.Now()
				job, err := m.RunBackupContext(ctx, nil)
				if err != nil || job == nil || job.seedStopReason != reason || job.FilesBackedUp != 8 || !p.published.Load() {
					t.Fatalf("job=%+v err=%v", job, err)
				}
				if elapsed := time.Since(start); elapsed < untilStop || elapsed > untilStop+parallelAbortReserve {
					t.Errorf("checkpoint elapsed %s", elapsed)
				}
				if rt.started.Load() != 8 || rt.canceled.Load() != 8 || len(rt.aborted) != 8 {
					t.Fatalf("started=%d canceled=%d aborted=%d", rt.started.Load(), rt.canceled.Load(), len(rt.aborted))
				}
				seen := map[string]bool{}
				for range 8 {
					key := <-rt.aborted
					if seen[key] || key == "" {
						t.Fatalf("unexpected abort %q", key)
					}
					seen[key] = true
				}
				data := p.backing.files[path.Join(snapshotRootDir, p.id, snapshotManifestKey)]
				var wire struct{ Files []SnapshotFile }
				if err := json.Unmarshal(data, &wire); err != nil {
					t.Fatal(err)
				}
				for _, file := range wire.Files {
					name := filepath.Base(file.SourcePath)
					if !want[name] {
						t.Fatalf("unexpected checkpoint entry %s", name)
					}
					delete(want, name)
				}
				if len(want) != 0 {
					t.Errorf("missing checkpoint entries %v", want)
				}
			})
		})
	}
}
