package storagesession

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func TestDigestUnprovedKindUsesLegacy(t *testing.T) {
	for _, tc := range []struct {
		name, single, multi string
		size                int
		parts               bool
	}{
		{"large", "B", "", 9, true},
		{"threshold", "", "A", 8, false},
		{"empty", "", "A", 0, false},
		{"expired", "A", "", 8, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, b := digestStore(t, "valid")
			if err := p.EnableDigests(tc.single, tc.multi); err != nil {
				t.Fatal(err)
			}
			p.singlePutMax, p.partSize, p.minPartSize = 8, 3, 1
			original := b.controlHook
			b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
				if tc.name == "expired" && op == "objects:resolve" && body["requests"].([]any)[0].(map[string]any)["method"] == "PUT" {
					return original(op, body, w)
				}
				if body["checksumAlgorithm"] != nil {
					t.Error("bound multipart create")
				}
				for _, field := range []string{"requests", "parts"} {
					entries, _ := body[field].([]any)
					for _, entry := range entries {
						r := entry.(map[string]any)
						if r["sha256"] != nil || r["md5"] != nil {
							t.Errorf("unexpected digest %v", r)
						}
					}
				}
				return false
			}
			b.storageHook = nil
			if tc.name == "expired" {
				shortTransferGrace(t, -2*time.Minute)
				b.storageHook = func(w http.ResponseWriter, r *http.Request) bool {
					if r.URL.Path != "/put" {
						return false
					}
					<-r.Context().Done()
					w.WriteHeader(500)
					return true
				}
			}
			data := patternBytes(tc.size)
			ctx := p.WithUploadEvidence(boundedCtx(t), func(string, string) { t.Error("unexpected evidence") })
			d, err := p.UploadWithDigest(ctx, writeTempData(t, data), objKey("files/a"))
			if err != nil || d.SHA256 != digestHex(data) || (len(b.callsFor("multipart:complete")) == 1) != tc.parts {
				t.Fatalf("digest %v, error %v, want multipart %v", d, err, tc.parts)
			}
		})
	}
}

func TestDigestBatchIdentity(t *testing.T) {
	seen := map[urlCacheKey]bool{}
	for _, r := range []writeRequest{{}, {SHA256: "one"}, {SHA256: "two"}, {MD5: "one"}} {
		k := cacheKeyOf(r)
		if seen[k] {
			t.Fatalf("digest identity collision for %+v", r)
		}
		seen[k] = true
	}
}

func TestDigestBatchFiles(t *testing.T) {
	for _, tier := range []string{"A", "B"} {
		t.Run(tier, func(t *testing.T) {
			p, b := digestStore(t, "valid")
			if err := p.EnableDigests(tier, ""); err != nil {
				t.Fatal(err)
			}
			p.desc.MaxBatch = 5
			plan := make([]providers.PlannedUpload, 23)
			for i := range plan {
				plan[i] = providers.PlannedUpload{Key: objKey(fmt.Sprintf("files/%d", i)), LocalPath: writeTempData(t, []byte{byte(i)})}
			}
			p.PrepareUploads(plan)
			original := b.controlHook
			b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
				if op == "objects:resolve" && len(b.callsFor(op)) == 1 {
					if err := os.WriteFile(plan[1].LocalPath, []byte("x"), 0600); err != nil {
						t.Fatal(err)
					}
				}
				return original(op, body, w)
			}
			for i, e := range plan {
				err := p.Upload(e.LocalPath, e.Key)
				if (err != nil) != (i == 1) {
					t.Fatalf("file %d: %v", i, err)
				}
			}
			if n := len(b.storageRequests()); n != len(plan) {
				t.Fatalf("got %d attempts", n)
			}
			if n := len(b.callsFor("objects:resolve")); n > ceilDiv(len(plan), p.desc.MaxBatch)+1 {
				t.Fatalf("%d resolves", n)
			}
		})
	}
}

func TestDigestBatchParts(t *testing.T) {
	p, b := digestStore(t, "valid")
	if err := p.EnableDigests("", "A"); err != nil {
		t.Fatal(err)
	}
	p.desc.MaxBatch = 3
	p.singlePutMax, p.partSize, p.minPartSize = 4, 3, 1
	if err := p.Upload(writeTempData(t, patternBytes(23)), objKey("files/big")); err != nil {
		t.Fatal(err)
	}
	if n := len(b.callsFor("objects:resolve")); n != 3 {
		t.Fatalf("%d resolves for 8 parts", n)
	}
}

// The first worker to reach the planner may be ahead of its siblings.
func TestDigestBatchConcurrentWorkers(t *testing.T) {
	p, b := digestStore(t, "valid")
	if err := p.EnableDigests("A", ""); err != nil {
		t.Fatal(err)
	}
	p.desc.MaxBatch = 8
	plan := make([]providers.PlannedUpload, 64)
	for i := range plan {
		plan[i] = providers.PlannedUpload{Key: objKey(fmt.Sprintf("files/%d", i)), LocalPath: writeTempData(t, []byte{byte(i)})}
	}
	p.PrepareUploads(plan)
	for len(plan) > 0 {
		batch := plan[:p.desc.MaxBatch]
		plan = plan[p.desc.MaxBatch:]
		last := batch[len(batch)-1]
		if err := p.Upload(last.LocalPath, last.Key); err != nil {
			t.Fatal(err)
		}
		var wg sync.WaitGroup
		for _, e := range batch[:len(batch)-1] {
			wg.Go(func() {
				if err := p.Upload(e.LocalPath, e.Key); err != nil {
					t.Error(err)
				}
			})
		}
		wg.Wait()
	}
	if n := len(b.callsFor("objects:resolve")); n > 9 {
		t.Fatalf("%d resolves for 64 files", n)
	}
}

func TestDigestBatchChangedBeforePrecondition(t *testing.T) {
	p, b := digestStore(t, "valid")
	if err := p.EnableDigests("A", ""); err != nil {
		t.Fatal(err)
	}
	a := providers.PlannedUpload{Key: objKey("files/a"), LocalPath: writeTempData(t, []byte("a"))}
	e := providers.PlannedUpload{Key: objKey("files/b"), LocalPath: writeTempData(t, []byte("b"))}
	p.PrepareUploads([]providers.PlannedUpload{a, e})
	if err := p.Upload(a.LocalPath, a.Key); err != nil {
		t.Fatal(err)
	}
	b.objects[e.Key] = []byte("b")
	if err := os.WriteFile(e.LocalPath, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	b.storageHook = func(w http.ResponseWriter, r *http.Request) bool { w.WriteHeader(412); return true }
	if err := p.Upload(e.LocalPath, e.Key); err == nil || len(b.storageRequests()) != 2 {
		t.Fatalf("stale binding accepted or retried: %v", err)
	}
}

func TestDigestBatchRetryOnlyResolvesFailedFile(t *testing.T) {
	p, b := digestStore(t, "valid")
	if err := p.EnableDigests("A", ""); err != nil {
		t.Fatal(err)
	}
	plan := []providers.PlannedUpload{
		{Key: objKey("files/a"), LocalPath: writeTempData(t, []byte("a"))},
		{Key: objKey("files/b"), LocalPath: writeTempData(t, []byte("b"))},
		{Key: objKey("files/c"), LocalPath: writeTempData(t, []byte("c"))},
	}
	p.PrepareUploads(plan)
	for i, e := range plan {
		if i == 1 {
			if err := os.WriteFile(e.LocalPath, []byte("x"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := p.Upload(e.LocalPath, e.Key); err == nil {
				t.Fatal("stale digest accepted")
			}
		}
		if err := p.Upload(e.LocalPath, e.Key); err != nil {
			t.Fatal(err)
		}
	}
	calls := b.callsFor("objects:resolve")
	if len(calls) != 2 || len(calls[1].body["requests"].([]any)) != 1 {
		t.Fatal("expected just the changed file in the second resolve")
	}
}

type blockingHashSource struct {
	entered chan struct{}
	resume  chan struct{}
}

func (s blockingHashSource) ReadAt(b []byte, offset int64) (int, error) {
	close(s.entered)
	<-s.resume
	return strings.NewReader("a").ReadAt(b, offset)
}

func TestDigestUnplannedHashDoesNotHoldResolveGate(t *testing.T) {
	t.Run("no plan", func(t *testing.T) { checkHashOutsideGate(t, nil) })
	t.Run("plan without bindings", func(t *testing.T) {
		checkHashOutsideGate(t, []providers.PlannedUpload{{Key: objKey("files/a")}, {Key: objKey("files/b")}})
	})
}

func checkHashOutsideGate(t *testing.T, plan []providers.PlannedUpload) {
	p, _ := digestStore(t, "valid")
	if err := p.EnableDigests("A", ""); err != nil {
		t.Fatal(err)
	}
	p.PrepareUploads(plan)
	slow := blockingHashSource{make(chan struct{}), make(chan struct{})}
	done := make(chan error, 1)
	ctx := boundedCtx(t)
	size := int64(1)
	go func() {
		req := writeRequest{Method: http.MethodPut, Key: objKey("files/a"), Size: &size}
		_, _, err := p.resolveBound(ctx, &req, slow, 0, size, "A", false)
		done <- err
	}()
	defer func() {
		close(slow.resume)
		if err := <-done; err != nil {
			t.Error(err)
		}
	}()
	select {
	case <-slow.entered:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	fast, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req := writeRequest{Method: http.MethodPut, Key: objKey("files/b"), Size: &size}
	if _, _, err := p.resolveBound(fast, &req, strings.NewReader("b"), 0, size, "A", false); err != nil {
		t.Fatalf("unrelated resolve blocked during hash: %v", err)
	}
}
