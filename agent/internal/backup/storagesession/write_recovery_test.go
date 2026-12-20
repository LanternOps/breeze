package storagesession

import (
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http"
	"os"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func TestRecoveryWindow(t *testing.T) {
	for _, tier := range []string{"A", "B", ""} {
		t.Run("tier"+tier, func(t *testing.T) {
			p, b := digestStore(t, "valid")
			if tier == "" {
				allowRecoveryReads(b, tier)
			}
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
					if item.(map[string]any)["method"] == "GET" && tier == "" {
						continue
					}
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
	// Prefetch the second half before the first worker consumes its URL.
	if err := p.PrepareRecovery(t.Context(), keys[:50]); err != nil {
		t.Fatal(err)
	}
	if err := p.PrepareRecovery(t.Context(), keys[50:]); err != nil {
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

func allowRecoveryReads(b *fakeWriteBackend, tier string) {
	original := b.controlHook
	b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
		if op == "objects:resolve" && (tier == "" || body["requests"].([]any)[0].(map[string]any)["method"] == "GET") {
			return false
		}
		return original(op, body, w)
	}
	b.storageHook = nil
}

func TestRecoveryUnprobedChecksum(t *testing.T) {
	p, b := digestStore(t, "valid")
	allowRecoveryReads(b, "")
	key := objKey("files/a")
	src := writeTempData(t, []byte("abc"))
	b.put(key, []byte("abc"))
	if err := p.PrepareRecovery(t.Context(), []string{key}); err != nil {
		t.Fatal(err)
	}
	b.put(key, []byte("old"))
	ctx := p.WithRecoveryEvidence(t.Context(), func(method string) { t.Errorf("unexpected reuse by %s", method) })
	if _, err := p.UploadWithDigest(ctx, src, key); err != nil {
		t.Fatal(err)
	}
	if data, _ := b.object(key); string(data) != "abc" {
		t.Fatalf("stored %q", data)
	}
}

func TestRecoveryTakeover(t *testing.T) {
	noSleep(t)
	for _, tc := range []struct{ name, tier, etag string }{
		{"missing", "A", ""}, {"multipart", "B", `"900150983cd24fb0d6963f7d28e17f72-2"`}, {"opaque", "B", "opaque"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, b := digestStore(t, "valid")
			if err := p.EnableDigests(tc.tier, ""); err != nil {
				t.Fatal(err)
			}
			allowRecoveryReads(b, tc.tier)
			original := b.controlHook
			b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
				if op != "objects:head" {
					return original(op, body, w)
				}
				var objects []any
				for _, key := range body["keys"].([]any) {
					objects = append(objects, map[string]any{"key": key, "size": 3, "etag": tc.etag})
				}
				writeJSON(w, 200, map[string]any{"objects": objects})
				return true
			}
			src := writeTempData(t, []byte("abc"))
			var keys []string
			var plan []providers.PlannedUpload
			for _, name := range []string{"equal", "changed", "unreadable", "late"} {
				key := objKey("files/" + name)
				keys = append(keys, key)
				plan = append(plan, providers.PlannedUpload{Key: key, LocalPath: src})
				b.put(key, []byte("abc"))
			}
			b.put(keys[1], []byte("old"))
			reads := 0
			b.storageHook = func(w http.ResponseWriter, r *http.Request) bool {
				if r.Method == "GET" && r.URL.Query().Get("k") == keys[2] {
					reads++
					w.WriteHeader(403)
					return true
				}
				return false
			}
			if err := p.PrepareRecovery(t.Context(), keys[:3]); err != nil {
				t.Fatal(err)
			}
			p.PrepareUploads(plan)
			if len(p.batch.uploads) != len(plan) {
				t.Error("inconclusive evidence removed an upload from the plan")
			}
			for i, key := range keys {
				method := ""
				ctx := p.WithRecoveryEvidence(t.Context(), func(m string) { method = m })
				d, err := p.UploadWithDigest(ctx, src, key)
				data, _ := b.object(key)
				if err != nil || d.SHA256 != digestHex([]byte("abc")) || string(data) != "abc" {
					t.Errorf("%s: %v %v %q", key, d, err, data)
				}
				if (i == 0 || i == 3) != (method == "SHA-256 read-back") {
					t.Errorf("%s: method %q", key, method)
				}
			}
			if reads != 1+maxReResolves {
				t.Errorf("unreadable object got %d GETs, want one retry sequence", reads)
			}
			if n := len(b.callsFor("objects:delete")); n != 2 {
				t.Errorf("got %d replacements, want 2", n)
			}
		})
	}
}

func TestRecoveryNeedsPositiveEvidence(t *testing.T) {
	noSleep(t)
	for _, mode := range []string{"forbidden", "timeout", "size", "unsupported"} {
		t.Run(mode, func(t *testing.T) {
			p, b := digestStore(t, "valid")
			key := objKey("files/a")
			src := writeTempData(t, []byte("abc"))
			if mode == "unsupported" {
				p.desc.Capabilities = nil
			} else if err := p.EnableDigests("A", ""); err != nil {
				t.Fatal(err)
			}
			if mode == "unsupported" {
				allowRecoveryReads(b, "")
			}
			original := b.controlHook
			b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
				if op != "objects:head" {
					return original(op, body, w)
				}
				raw := sha256.Sum256([]byte("abc"))
				response := map[string]any{"objects": []any{map[string]any{"key": key, "size": 3, "sha256": base64.StdEncoding.EncodeToString(raw[:])}}}
				if mode != "size" {
					response["denied"] = []any{map[string]any{"key": key, "code": mode}}
				}
				writeJSON(w, 200, response)
				return true
			}
			if err := p.PrepareRecovery(t.Context(), []string{key}); err != nil {
				t.Fatal(err)
			}
			if mode == "size" {
				if err := os.WriteFile(src, []byte("abcd"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			ctx := p.WithRecoveryEvidence(t.Context(), func(method string) { t.Errorf("unexpected reuse by %s", method) })
			if _, err := p.UploadWithDigest(ctx, src, key); err != nil {
				t.Fatal(err)
			}
			if req := b.storageRequests(); len(req) != 1 || req[0].Method != "PUT" {
				t.Fatalf("expected one PUT, got %v", req)
			}
			if mode == "unsupported" && len(b.callsFor("objects:head")) != 0 {
				t.Error("unexpected HEAD")
			}
			if mode == "timeout" && p.HeadTimeouts() == 0 {
				t.Error("timeout not observed")
			}
		})
	}
}

func TestRecoveryMultipartTakeover(t *testing.T) {
	noSleep(t)
	p, b := digestStore(t, "valid")
	p.singlePutMax = 1
	if err := p.EnableDigests("A", "A"); err != nil {
		t.Fatal(err)
	}
	allowRecoveryReads(b, "A")
	original := b.controlHook
	b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
		if op != "objects:head" {
			return original(op, body, w)
		}
		writeJSON(w, 200, map[string]any{"objects": []any{map[string]any{"key": body["keys"].([]any)[0], "size": 3}}})
		return true
	}
	src := writeTempData(t, []byte("abc"))
	for _, old := range []string{"abc", "old"} {
		key := objKey("files/" + old)
		b.put(key, []byte(old))
		method, receipt := "", ""
		ctx := p.WithRecoveryEvidence(t.Context(), func(m string) { method = m })
		ctx = p.WithUploadEvidence(ctx, func(_, sum string) { receipt = sum })
		_, err := p.UploadWithDigest(ctx, src, key)
		data, _ := b.object(key)
		if err != nil || string(data) != "abc" || (method == "SHA-256 read-back") != (old == "abc") || (receipt != "") != (old == "old") {
			t.Errorf("stored=%q method=%q receipt=%q err=%v", data, method, receipt, err)
		}
	}
	if n := len(b.callsFor("objects:delete")); n != 1 {
		t.Errorf("got %d deletes", n)
	}
}

func TestRecoveryAfterConditionalPut(t *testing.T) {
	for _, tier := range []string{"A", "B"} {
		p, b := digestStore(t, "valid")
		if err := p.EnableDigests(tier, ""); err != nil {
			t.Fatal(err)
		}
		src := writeTempData(t, []byte("abc"))
		key := objKey("files/a")
		b.put(key, []byte("abc"))
		method := ""
		ctx := p.WithRecoveryEvidence(t.Context(), func(m string) { method = m })
		if _, err := p.UploadWithDigest(ctx, src, key); err != nil || method == "" {
			t.Errorf("%s: method %q, %v", tier, method, err)
		}
	}
}

func TestRecoveryHeadAccounting(t *testing.T) {
	p, _ := digestStore(t, "valid")
	if !p.SeparateHeadBudget() {
		t.Error("ordinary session has no per-object charges")
	}
	if err := p.EnableSeedBudget(0); err != nil {
		t.Fatal(err)
	}
	if p.SeparateHeadBudget() {
		t.Error("seed budget unknown before HEAD")
	}
	p.budget.maxObjects = 399
	keys := make([]string, 400)
	for i := range keys {
		keys[i] = objKey(fmt.Sprintf("files/%d", i))
	}
	if err := p.PrepareRecovery(t.Context(), keys); err != ErrSeedObjectsLimit || p.budget.objects > 399 {
		t.Fatal(err, p.budget.objects)
	}
}
