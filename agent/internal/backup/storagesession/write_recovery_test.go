package storagesession

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func TestRecoveryWindow(t *testing.T) {
	for _, tier := range []string{"A", "B", ""} {
		t.Run("tier"+tier, func(t *testing.T) {
			p, b := digestStore(t, "valid")
			p.desc.MaxBatch = 100
			if tier != "" {
				if err := p.EnableDigests(tier, ""); err != nil {
					t.Fatal(err)
				}
			}
			src := writeTempData(t, []byte("abc"))
			var keys []string
			var plan []providers.PlannedUpload
			for i := range 400 {
				k := objKey(fmt.Sprintf("files/%d", i))
				keys = append(keys, k)
				plan = append(plan, providers.PlannedUpload{Key: k, LocalPath: src})
				b.put(k, []byte("abc"))
			}
			if tier != "" {
				delete(b.objects, keys[0])
				b.put(keys[1], []byte("xyz"))
			}
			if err := p.PrepareRecovery(t.Context(), keys); err != nil {
				t.Fatal(err)
			}
			p.PrepareUploads(plan)
			for _, k := range keys {
				d, err := p.UploadWithDigest(t.Context(), src, k)
				if err != nil || d.SHA256 != digestHex([]byte("abc")) {
					t.Fatal(k, d, err)
				}
			}
			heads := len(b.callsFor("objects:head"))
			if heads < 4 || heads > 5 {
				t.Errorf("HEAD calls %d", heads)
			}
			for _, call := range b.callsFor("objects:resolve") {
				for _, item := range call.body["requests"].([]any) {
					k := item.(map[string]any)["key"].(string)
					if tier == "" || k != keys[0] && k != keys[1] {
						t.Fatalf("resolved matching object %s", k)
					}
				}
			}
			for _, k := range keys {
				if data, _ := b.object(k); string(data) != "abc" {
					t.Fatal(k)
				}
			}
		})
	}
}

// An ordinary job has no probe for the ETag. Its fallback must still
// compare SHA-256 and can resolve all the read-back URLs together.
func TestRecoveryOrdinaryReadBack(t *testing.T) {
	p, b := digestStore(t, "md5")
	p.desc.MaxBatch = 100
	original := b.controlHook
	b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
		if op == "objects:resolve" {
			return false
		}
		return original(op, body, w)
	}
	b.storageHook = nil
	src := writeTempData(t, []byte("abc"))
	var keys []string
	for i := range 100 {
		k := objKey(fmt.Sprintf("files/%d", i))
		keys = append(keys, k)
		b.put(k, []byte("abc"))
	}
	if err := p.PrepareRecovery(t.Context(), keys); err != nil {
		t.Fatal(err)
	}
	for _, key := range keys {
		d, err := p.UploadWithDigest(t.Context(), src, key)
		if err != nil || d.SHA256 != digestHex([]byte("abc")) {
			t.Fatal(key, d, err)
		}
	}
	if n := len(b.callsFor("objects:resolve")); n != 1 {
		t.Errorf("got %d resolves", n)
	}
	for _, r := range b.storageRequests() {
		if r.Method != "GET" {
			t.Fatal(r.Method)
		}
	}
}
