package storagesession

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func ceilDiv(a, b int) int { return (a + b - 1) / b }

// A large file is uploaded with few control-plane calls: part URLs are
// resolved in batches, never one call per part.
func TestWriteProviderLargeFileBatchesPartURLs(t *testing.T) {
	if testing.Short() {
		t.Skip("uploads 1.2 GiB")
	}
	b := newFakeWriteBackend(t)
	b.set(func(b *fakeWriteBackend) { b.discardBodies = true })
	p := newTestWriteProvider(t, b, Options{})
	const size = 1200 << 20 // 1.2 GiB
	src := filepath.Join(t.TempDir(), "big.bin")
	f, err := os.Create(src)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(size); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	d, err := p.UploadWithDigest(context.Background(), src, objKey("files/big.bin"))
	if err != nil || d.Size != size {
		t.Fatalf("upload: %+v %v", d, err)
	}
	parts := ceilDiv(size, 64<<20)
	resolves := len(b.callsFor("objects:resolve"))
	total := resolves + len(b.callsFor("multipart:create")) + len(b.callsFor("multipart:complete"))
	t.Logf("1.2 GiB, %d parts: %d resolves, %d control-plane calls", parts, resolves, total)
	if resolves > ceilDiv(parts, 100)+2 {
		t.Fatalf("%d resolves for %d parts", resolves, parts)
	}
}

// Many small files cost about one control-plane call per maxBatch files.
func TestWriteProviderSmallFilesBatchPutURLs(t *testing.T) {
	n := 20000
	if testing.Short() {
		n = 2000
	}
	b := newFakeWriteBackend(t)
	p := newTestWriteProvider(t, b, Options{})
	dir := t.TempDir()
	plan := make([]providers.PlannedUpload, n)
	for i := range plan {
		local := filepath.Join(dir, fmt.Sprintf("f%05d", i))
		if err := os.WriteFile(local, []byte{byte(i)}, 0o600); err != nil {
			t.Fatal(err)
		}
		plan[i] = providers.PlannedUpload{LocalPath: local, Key: objKey(fmt.Sprintf("files/f%05d", i))}
	}
	p.PrepareUploads(plan)
	for _, e := range plan {
		if _, err := p.UploadWithDigest(context.Background(), e.LocalPath, e.Key); err != nil {
			t.Fatalf("upload %s: %v", e.Key, err)
		}
	}
	resolves := len(b.callsFor("objects:resolve"))
	t.Logf("%d small files: %d resolves", n, resolves)
	if resolves > ceilDiv(n, 100)+2 {
		t.Fatalf("%d resolves for %d files", resolves, n)
	}
}

// Uploads made concurrently in planned order (the snapshot's upload pool,
// #8381) still cost about one resolve per maxBatch files: a worker whose URL
// is already being resolved by another worker's batch waits for that batch
// instead of resolving an overlapping one of its own.
func TestWriteProviderConcurrentSmallFilesShareBatches(t *testing.T) {
	const n, workers = 2000, 8
	b := newFakeWriteBackend(t)
	p := newTestWriteProvider(t, b, Options{})
	dir := t.TempDir()
	plan := make([]providers.PlannedUpload, n)
	for i := range plan {
		local := filepath.Join(dir, fmt.Sprintf("f%05d", i))
		if err := os.WriteFile(local, []byte{byte(i)}, 0o600); err != nil {
			t.Fatal(err)
		}
		plan[i] = providers.PlannedUpload{LocalPath: local, Key: objKey(fmt.Sprintf("files/f%05d", i))}
	}
	p.PrepareUploads(plan)
	next := make(chan providers.PlannedUpload)
	go func() {
		defer close(next)
		for _, e := range plan {
			next <- e
		}
	}()
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for e := range next {
				if _, err := p.UploadWithDigest(context.Background(), e.LocalPath, e.Key); err != nil {
					errs <- fmt.Errorf("upload %s: %w", e.Key, err)
					return
				}
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	calls := b.callsFor("objects:resolve")
	objects := 0
	for _, c := range calls {
		reqs, _ := c.body["requests"].([]any)
		objects += len(reqs)
	}
	t.Logf("%d small files over %d workers: %d resolves, %d URLs resolved", n, workers, len(calls), objects)
	// The session budget counts objects: each URL is resolved about once,
	// not once per worker that missed the cache at a batch boundary (~4.4x
	// without the shared pending set). The slack covers lookahead that
	// re-resolves a URL a worker running a few files ahead already used.
	if objects > n+n/4 {
		t.Fatalf("%d URLs resolved for %d files", objects, n)
	}
	// Workers that race ahead of a boundary's batch resolve their own URL in
	// a small call, so calls stay at a few per batch, never one per file.
	if len(calls) > ceilDiv(n, 100)*workers {
		t.Fatalf("%d resolves for %d files", len(calls), n)
	}
}

// Stored-object checks read back through batched GET URLs.
func TestWriteProviderPlannedDownloadsAreBatched(t *testing.T) {
	b := newFakeWriteBackend(t)
	p := newTestWriteProvider(t, b, Options{})
	var keys []string
	for i := 0; i < 250; i++ {
		k := objKey(fmt.Sprintf("files/g%03d", i))
		b.put(k, []byte{byte(i)})
		keys = append(keys, k)
	}
	p.PrepareDownloads(keys)
	for _, k := range keys {
		if _, err := p.StoredObjectDigest(context.Background(), k); err != nil {
			t.Fatal(err)
		}
	}
	if resolves := len(b.callsFor("objects:resolve")); resolves > ceilDiv(len(keys), 100)+1 {
		t.Fatalf("%d resolves for %d reads", resolves, len(keys))
	}
}

func rateLimited(times int, retryAfter string) func(op string, _ map[string]any, w http.ResponseWriter) bool {
	var mu sync.Mutex
	n := 0
	return func(op string, _ map[string]any, w http.ResponseWriter) bool {
		if op != "objects:resolve" {
			return false
		}
		mu.Lock()
		defer mu.Unlock()
		if times >= 0 && n >= times {
			return false
		}
		n++
		if retryAfter != "" {
			w.Header().Set("Retry-After", retryAfter)
		}
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "rate limited"})
		return true
	}
}

func TestWriteProviderRateLimitHonoursRetryAfter(t *testing.T) {
	waits := noSleep(t)
	b := newFakeWriteBackend(t)
	b.set(func(b *fakeWriteBackend) { b.controlHook = rateLimited(2, "7") })
	p := newTestWriteProvider(t, b, Options{})
	if _, err := p.UploadWithDigest(context.Background(), writeTempData(t, []byte("x")), objKey("files/a")); err != nil {
		t.Fatal(err)
	}
	if len(*waits) != 2 || (*waits)[0] != 7*time.Second || (*waits)[1] != 7*time.Second {
		t.Fatalf("waits = %v, want two 7 s Retry-After waits", *waits)
	}
}

func TestWriteProviderRateLimitBacksOffExponentially(t *testing.T) {
	for _, retryAfter := range []string{"", "1"} {
		t.Run("Retry-After="+retryAfter, func(t *testing.T) {
			waits := noSleep(t)
			b := newFakeWriteBackend(t)
			b.set(func(b *fakeWriteBackend) { b.controlHook = rateLimited(5, retryAfter) })
			p := newTestWriteProvider(t, b, Options{})
			if _, err := p.UploadWithDigest(context.Background(), writeTempData(t, []byte("x")), objKey("files/a")); err != nil {
				t.Fatal(err)
			}
			w := *waits
			if len(w) != 5 {
				t.Fatalf("waits = %v", w)
			}
			for i := 1; i < len(w); i++ {
				if w[i] <= w[i-1] {
					t.Fatalf("backoff did not grow: %v", w)
				}
			}
			if w[4] < 8*time.Second {
				t.Fatalf("still retrying every few seconds: %v", w)
			}
		})
	}
}

func TestWriteProviderLongThrottleEndsTheSession(t *testing.T) {
	// The budget is wall-clock time, so each backoff must move the clock.
	clock := &fakeClock{now: time.Now()}
	orig := retrySleep
	retrySleep = func(ctx context.Context, d time.Duration) error { clock.Advance(d); return ctx.Err() }
	t.Cleanup(func() { retrySleep = orig })
	b := newFakeWriteBackend(t)
	b.set(func(b *fakeWriteBackend) { b.controlHook = rateLimited(-1, "60") })
	p := newTestWriteProvider(t, b, Options{Now: clock.Now})
	src := writeTempData(t, []byte("x"))
	var err error
	for i := 0; i < 10 && !errors.Is(err, ErrSessionUnavailable); i++ {
		_, err = p.UploadWithDigest(context.Background(), src, objKey("files/a"))
	}
	if !errors.Is(err, ErrSessionUnavailable) || !strings.Contains(err.Error(), "kept rate limiting this session") {
		t.Fatalf("a throttle that never ends did not end the session: %v", err)
	}
	before := len(b.callsFor("objects:resolve"))
	if _, err := p.UploadWithDigest(context.Background(), src, objKey("files/a")); err == nil {
		t.Fatal("upload after the session ended succeeded")
	}
	if len(b.callsFor("objects:resolve")) != before {
		t.Fatal("kept calling the control plane after the session ended")
	}
}

func TestControlCallsArePaced(t *testing.T) {
	var mu sync.Mutex
	var paced []time.Duration
	orig := paceSleep
	paceSleep = func(_ context.Context, d time.Duration) error {
		mu.Lock()
		paced = append(paced, d)
		mu.Unlock()
		return nil
	}
	t.Cleanup(func() { paceSleep = orig })
	b := newFakeWriteBackend(t)
	p := newTestWriteProvider(t, b, Options{ControlCallsPerMinute: 60})
	for i := 0; i < controlCallBurst+5; i++ {
		if _, err := p.List(objKey("files/")); err != nil {
			t.Fatal(err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(paced) < 5 {
		t.Fatalf("paced %d of %d calls; the calls after the burst must wait", len(paced), controlCallBurst+5)
	}
	for _, d := range paced {
		if d <= 0 || d > 10*time.Second {
			t.Fatalf("pace waits = %v", paced)
		}
	}
}

func TestAutoSliceUsesLastResolve(t *testing.T) {
	p, b := budgetWriter(t, 100, 4)
	// Keep the renewal accounting and use ordinary unsigned PUTs.
	hook := b.controlHook
	b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
		return op == renewOp && hook(op, body, w)
	}
	b.storageHook = nil
	b.sse = map[string]string{}
	if err := p.EnableAutoSliceBudget(0.1); err != nil {
		t.Fatal(err)
	}
	local := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(local, []byte("body"), 0600); err != nil {
		t.Fatal(err)
	}
	var plan []providers.PlannedUpload
	for _, name := range []string{"a", "b", "c"} {
		plan = append(plan, providers.PlannedUpload{LocalPath: local, Key: objKey("files/" + name)})
	}
	p.PrepareUploads(plan)
	for _, e := range plan[:2] {
		if _, err := p.UploadWithDigest(t.Context(), local, e.Key); err != nil {
			t.Fatalf("admitted %s: %v", e.Key, err)
		}
	}
	if _, err := p.UploadWithDigest(t.Context(), local, plan[2].Key); !errors.Is(err, ErrSeedObjectsLimit) {
		t.Fatalf("third upload: %v", err)
	}
	if got := len(b.callsFor("objects:resolve")); got != 1 {
		t.Fatalf("resolves %d", got)
	}
}
