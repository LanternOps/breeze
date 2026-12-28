package storagesession

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"sync"
	"testing"
	"testing/synctest"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func TestConcurrentConditionalConflicts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, b := digestStore(t, "valid")
		p.desc.MaxBatch = 8
		plan := make([]providers.PlannedUpload, 8)
		for i := range plan {
			data := []byte{byte(i)}
			plan[i] = providers.PlannedUpload{Key: objKey(string(rune('a' + i))), LocalPath: writeTempData(t, data)}
			b.put(plan[i].Key, data)
		}
		p.PrepareUploads(plan)
		// Hold the gate until every worker owns its file.
		p.batch.planning = make(chan struct{}, 1)
		p.batch.planning <- struct{}{}
		var workers sync.WaitGroup
		for i, e := range plan {
			workers.Go(func() {
				data := []byte{byte(i)}
				got, err := p.boundPut(t.Context(), bytes.NewReader(data), e.Key, 1, "A", false)
				if err != nil || got.SHA256 != digestHex(data) {
					t.Errorf("%s: %+v %v", e.Key, got, err)
				}
			})
		}
		synctest.Wait()
		<-p.batch.planning
		workers.Wait()
		for _, op := range []string{"objects:resolve", "objects:head"} {
			if n := len(b.callsFor(op)); n != 1 {
				t.Errorf("%s: got %d calls, want 1", op, n)
			}
		}
	})
}

func TestConflictCancellationAndIncompleteAnswer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, b := digestStore(t, "valid")
		p.desc.MaxBatch = 8
		a, c := objKey("a"), objKey("c")
		b.put(a, []byte("a"))
		b.put(c, []byte("c"))
		original := b.controlHook
		b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
			if op == "objects:head" {
				keys := []any{}
				for _, key := range body["keys"].([]any) {
					if key != c {
						keys = append(keys, key)
					}
				}
				body["keys"] = keys
			}
			return original(op, body, w)
		}
		ctx, cancel := context.WithCancel(t.Context())
		var wg sync.WaitGroup
		wg.Go(func() {
			_, err := p.matchesDigest(ctx, objKey("b"), 1, "A", "unused", true)
			if !errors.Is(err, context.Canceled) {
				t.Errorf("canceled request: %v", err)
			}
		})
		synctest.Wait()
		for _, key := range []string{a, c} {
			wg.Go(func() {
				sum := sha256.Sum256([]byte("a"))
				ok, err := p.matchesDigest(t.Context(), key, 1, "A", base64.StdEncoding.EncodeToString(sum[:]), true)
				if key == a && (!ok || err != nil) || key == c && (ok || err == nil) {
					t.Errorf("%s: %v, %v", key, ok, err)
				}
			})
		}
		synctest.Wait()
		cancel()
		wg.Wait()
		if n := len(b.callsFor("objects:head")); n != 2 {
			t.Fatalf("got %d HEAD calls, want shared call plus incomplete retry", n)
		}
	})
}
